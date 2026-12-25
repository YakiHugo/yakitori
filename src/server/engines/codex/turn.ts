import { randomUUID } from "node:crypto"
import { createTwoFilesPatch } from "diff"
import type { FileChange } from "../../../protocol/events.ts"
import type { EngineEvent, EnginePermissionResponse } from "../engine.ts"
import { EngineRpcError } from "../stdio.ts"
import {
  toolActivityEvent,
  toolCall,
  type EngineToolActivity,
} from "../tool-activity.ts"
import {
  identifier,
  record,
  rows,
  turnHandle,
  type CodexHistory,
} from "./protocol.ts"

type Emit = (event: EngineEvent) => void
type Item = Record<string, unknown>

function fileChange(change: Item): FileChange {
  const path = identifier(change.path)
  const kind = record(change.kind)
  const value = typeof change.diff === "string" ? change.diff : undefined
  // Codex sends file contents for adds/deletes and unified hunks for updates.
  if (kind.type === "add" || kind.type === "delete") {
    const add = kind.type === "add"
    return {
      path,
      kind: kind.type,
      ...(value !== undefined && {
        diff: {
          format: "unified",
          truncated: false,
          text: createTwoFilesPatch(
            add ? "/dev/null" : path,
            add ? path : "/dev/null",
            add ? "" : value,
            add ? value : "",
          ),
        },
      }),
    }
  }
  const movePath =
    typeof kind.move_path === "string" ? kind.move_path : undefined
  const suffix = `\n\nMoved to: ${movePath}`
  return {
    kind: "update",
    path,
    ...(movePath && { movePath }),
    ...(value !== undefined && {
      diff: {
        format: "unified",
        truncated: false,
        text:
          movePath && value.endsWith(suffix)
            ? value.slice(0, -suffix.length)
            : value,
      },
    }),
  }
}

function tool(
  item: Item,
): (EngineToolActivity & { title: string }) | undefined {
  switch (item.type) {
    case "commandExecution":
      return {
        kind: "execute",
        title: String(item.command),
        input: {
          command: item.command,
          ...(typeof item.cwd === "string" && { cwd: item.cwd }),
        },
        output: item.aggregatedOutput,
      }
    case "fileChange": {
      const changes = rows(item.changes).map(fileChange)
      return {
        kind: "edit",
        title: changes.map((change) => change.path).join(", "),
        changes,
      }
    }
    case "mcpToolCall":
      return {
        name: "call_mcp_tool",
        title: `${item.server}: ${item.tool}`,
        input: {
          serverName: item.server,
          toolName: item.tool,
          arguments: item.arguments ?? {},
        },
      }
    case "dynamicToolCall":
    case "collabAgentToolCall":
      return { kind: "other", title: String(item.tool), input: item.arguments }
    case "webSearch":
      return {
        kind: "search",
        name: "web_search",
        title: String(item.query),
        input: { query: item.query },
      }
  }
}

function terminal(turnId: string, turn: Item, interruptionReason?: string): EngineEvent {
  if (
    interruptionReason &&
    (turn.status === "interrupted" || turn.status === "completed")
  )
    return { type: "turn.status", turnId, status: "cancelled", message: interruptionReason }
  if (turn.status === "completed")
    return { type: "turn.status", turnId, status: "completed" }
  if (turn.status === "interrupted")
    return { type: "turn.status", turnId, status: "cancelled" }
  const message = turn.error && record(turn.error).message
  return {
    type: "turn.status",
    turnId,
    status: "failed",
    ...(typeof message === "string" && { message }),
  }
}

// Emit the same application events for observed and imported turns. In
// particular, item/completed may repeat text already received in deltas.
export class CodexTurn {
  readonly turnId: string
  readonly nativeId: string
  interruptionReason?: string
  readonly #emit: Emit
  readonly #streamed = new Set<string>()
  readonly #tools = new Map<string, string>()
  readonly #permissions = new Map<
    string,
    {
      wireId: string | number
      resolve: (decision: "accept" | "decline") => void
    }
  >()

  constructor(appSessionId: string, nativeId: string, emit: Emit) {
    this.nativeId = nativeId
    this.turnId = turnHandle(appSessionId, nativeId)
    this.#emit = emit
  }

  static replay(appSessionId: string, history: CodexHistory, emit: Emit) {
    for (const row of history) {
      const turn = new CodexTurn(appSessionId, row.id, emit)
      let steered = false
      for (const item of row.items) {
        if (item.type === "userMessage") {
          const text = rows(item.content)
            .map((part) =>
              typeof part.text === "string" ? part.text : `[${part.type}]`,
            )
            .join("\n")
          emit({
            type: "input.submitted",
            requestId: `input_${randomUUID()}`,
            turnId: turn.turnId,
            text,
            ...(steered && { steered: true }),
          })
          steered = true
        } else turn.item(item, true)
      }
      turn.complete(row)
    }
  }

  notify(method: string, params: Item) {
    if (method === "serverRequest/resolved") {
      for (const [requestId, pending] of this.#permissions) {
        if (pending.wireId !== params.requestId) continue
        this.#permissions.delete(requestId)
        pending.resolve("decline")
        this.#emit({
          type: "permission.resolved",
          turnId: this.turnId,
          requestId,
          optionId: "expired",
        })
      }
      return
    }
    if (params.turnId !== this.nativeId) return
    if (method === "item/started" || method === "item/completed") {
      this.item(record(params.item), method === "item/completed")
      return
    }
    if (
      method !== "item/agentMessage/delta" &&
      method !== "item/reasoning/summaryTextDelta" &&
      method !== "item/plan/delta"
    )
      return
    if (typeof params.delta !== "string" || !params.delta) return
    this.#streamed.add(identifier(params.itemId))
    this.#emit({
      type: "message.delta",
      turnId: this.turnId,
      text: params.delta,
      channel:
        method === "item/reasoning/summaryTextDelta"
          ? "reasoning"
          : "assistant",
    })
  }

  private item(item: Item, done: boolean) {
    const turnId = this.turnId
    if (
      item.type === "agentMessage" ||
      item.type === "plan" ||
      item.type === "reasoning"
    ) {
      if (!done || this.#streamed.has(identifier(item.id))) return
      const text = Array.isArray(item.summary)
        ? item.summary.join("\n")
        : item.text
      if (typeof text === "string" && text)
        this.#emit({
          type: "message.delta",
          turnId,
          text,
          channel: item.type === "reasoning" ? "reasoning" : "assistant",
        })
      return
    }
    const call = tool(item)
    if (!call) return
    const id = identifier(item.id)
    const started = this.#tools.has(id)
    this.#tools.set(id, call.title)
    const failed =
      ["failed", "declined", "cancelled"].includes(String(item.status)) ||
      (typeof item.exitCode === "number" && item.exitCode !== 0)
    this.#emit(
      toolActivityEvent(
        turnId,
        id,
        started,
        !done ? "in_progress" : failed ? "failed" : "completed",
        call,
      ),
    )
  }

  get waiting() {
    return this.#permissions.size > 0
  }

  async approval(method: string, params: Item, wireId: string | number) {
    // Extra permissions are a separate protocol. Never turn these into
    // an unrestricted grant via the command/file approval surface.
    if (method === "item/permissions/requestApproval")
      return { permissions: {}, scope: "turn" }
    const command = method === "item/commandExecution/requestApproval"
    if (!command && method !== "item/fileChange/requestApproval")
      throw new EngineRpcError(-32601, `Unsupported Codex request: ${method}`)
    const itemId = identifier(params.itemId)
    const target = command
      ? params.command
      : (this.#tools.get(itemId) ?? params.grantRoot)
    if (
      params.turnId !== this.nativeId ||
      typeof target !== "string" ||
      !target ||
      (Array.isArray(params.availableDecisions) &&
        !params.availableDecisions.includes("accept"))
    )
      return { decision: "decline" }
    const requestId = `permission_${randomUUID()}`
    const answer = Promise.withResolvers<"accept" | "decline">()
    this.#permissions.set(requestId, { wireId, resolve: answer.resolve })
    this.#emit({
      type: "permission.requested",
      requestId,
      turnId: this.turnId,
      toolCall: toolCall(
        this.turnId,
        itemId,
        command
          ? {
              kind: "execute",
              input: {
                command: target,
                ...(typeof params.cwd === "string" && { cwd: params.cwd }),
              },
            }
          : { kind: "edit" },
      ),
      description: [
        `${command ? (params.kind === "writeStdin" ? "Terminal input" : "Command") : "File changes"}: ${target}`,
        params.cwd,
        params.grantRoot,
        params.reason,
        params.networkApprovalContext &&
          JSON.stringify(params.networkApprovalContext),
      ]
        .filter(Boolean)
        .join("\n"),
      options: [
        { id: "accept", kind: "allow_once", label: "Allow once" },
        { id: "decline", kind: "reject_once", label: "Decline" },
      ],
    })
    return { decision: await answer.promise }
  }

  respond({ requestId, turnId, optionId }: EnginePermissionResponse) {
    const pending = this.#permissions.get(requestId)
    if (
      !pending ||
      (turnId !== undefined && turnId !== this.turnId) ||
      (optionId !== "accept" && optionId !== "decline")
    )
      return false
    this.#permissions.delete(requestId)
    pending.resolve(optionId)
    return true
  }

  complete(turn?: Item) {
    for (const pending of this.#permissions.values()) pending.resolve("decline")
    this.#permissions.clear()
    this.#emit(
      turn
        ? terminal(this.turnId, turn, this.interruptionReason)
        : {
            type: "turn.status",
            turnId: this.turnId,
            status: "disconnected",
          },
    )
  }
}
