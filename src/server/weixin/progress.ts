import { isKernelEvent } from "../../kernel/events.ts"
import { computerUseServerName } from "../../protocol/connections.ts"
import type {
  CompletedExecutionItem,
  HostedToolExecutionItem,
  ToolExecutionItem,
} from "../../protocol/events.ts"
import type { LiveDisplayItemStarted } from "../../protocol/live-events.ts"
import type { SessionDelivery } from "../event-hub.ts"
import {
  type WeixinMessageItem,
  WeixinMessageItemType,
} from "./ilink-client.ts"

type Tool = ToolExecutionItem | HostedToolExecutionItem
type Call = Readonly<{ tool_name: string; tool_call_id: string }>
type ResultStatus = "completed" | "failed" | "blocked" | "unknown"

function callIdentity(item: Tool): Call {
  const hosted = item.type === "hosted_tool"
  const name = hosted ? item.tool.kind : item.name
  const id = hosted ? item.itemId : item.toolCallId
  // Provider identifiers may be malformed. Never fall back to titles or previews.
  return {
    tool_name: /^[\w-]+$/.test(name) ? name : "tool",
    tool_call_id: /^[\w.:-]+$/.test(id) ? id : crypto.randomUUID(),
  }
}

// Native starts can precede approval. Describe the requested activity only.
function stageText(item: Tool): string | undefined {
  if (item.type === "mcp_tool_call" && item.server === computerUseServerName)
    return "准备操作电脑…"
  const kind =
    item.type === "hosted_tool"
      ? item.tool.kind
      : item.type === "dynamic_tool_call"
        ? item.name
        : item.type
  switch (kind) {
    case "web_search":
    case "web_fetch":
    case "file_search":
      return "正在查找资料…"
    case "browser_inspect":
    case "browser_act":
    case "browser_wait":
      return "准备使用浏览器…"
    case "file_change":
      return "准备修改文件…"
    case "command_execution":
    case "code_execution":
    case "run_script":
      return "准备运行命令或脚本…"
  }
}

function resultStatus(
  item: Extract<CompletedExecutionItem, Tool>,
): ResultStatus {
  if (item.type === "hosted_tool") {
    const { status } = item.tool
    if (status === "running") return "unknown"
    return status === "interrupted" ? "failed" : status
  }
  if (!item.error) return "completed"
  const { code } = item.error
  if (code?.startsWith("permission_") || code === "hook_blocked")
    return "blocked"
  return "failed"
}

export function createWeixinProgress(
  turnId: string,
  emit: (payload: { item: WeixinMessageItem } | { text: string }) => void,
): {
  readonly currentTool: string | undefined
  accept(delivery: SessionDelivery): void
  finish(interrupted: boolean): void
} {
  const active = new Map<string, Call>()
  const completed = new Set<string>()
  const announced = new Set<string>()
  let currentTool: string | undefined
  let finished = false

  function start(item: LiveDisplayItemStarted["item"]) {
    if (!("toolCallId" in item) && item.type !== "hosted_tool") return
    if (active.has(item.itemId) || completed.has(item.itemId)) return
    const call = callIdentity(item)
    active.set(item.itemId, call)
    currentTool = call.tool_name
    emit({
      item: {
        type: WeixinMessageItemType.TOOL_CALL_START,
        create_time_ms: Date.now(),
        is_completed: false,
        tool_call_start_item: call,
      },
    })
    const text = stageText(item)
    if (text && !announced.has(text)) {
      announced.add(text)
      emit({ text })
    }
  }

  function result(itemId: string, call: Call, status: ResultStatus) {
    if (completed.has(itemId)) return
    completed.add(itemId)
    active.delete(itemId)
    emit({
      item: {
        type: WeixinMessageItemType.TOOL_CALL_RESULT,
        create_time_ms: Date.now(),
        is_completed: true,
        tool_call_result_item: { ...call, status },
      },
    })
  }

  function finish(interrupted: boolean) {
    if (finished) return
    finished = true
    currentTool = undefined
    for (const [id, call] of active)
      result(id, call, interrupted ? "failed" : "unknown")
  }

  return {
    get currentTool() {
      return currentTool
    },
    accept(delivery) {
      if (finished) return
      if (delivery.kind === "reset") return finish(true)
      // Provider tools stream transient starts. Native starts are journaled.
      if (delivery.kind === "transient") {
        const event = delivery.event
        if (event.type === "item.started" && event.turnId === turnId)
          start(event.item)
        if (event.type === "item.discarded" && event.turnId === turnId) {
          const call = active.get(event.itemId)
          if (call) result(event.itemId, call, "unknown")
        }
        return
      }
      for (const event of delivery.events) {
        if (
          (event.type !== "item.started" && event.type !== "item.completed") ||
          event.data.turnId !== turnId ||
          !isKernelEvent(event)
        )
          continue
        if (event.type === "item.started") {
          start(event.data.item)
          continue
        }
        const { item } = event.data
        if ("toolCallId" in item || item.type === "hosted_tool") {
          result(
            item.itemId,
            active.get(item.itemId) ?? callIdentity(item),
            resultStatus(item),
          )
        }
      }
    },
    finish,
  }
}
