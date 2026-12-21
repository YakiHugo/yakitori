import { describe, expect, it } from "vitest"
import {
  groupConversationActivity,
  summarizeToolBatch,
} from "../../src/gui/conversation-activity.ts"
import type { ExecutionEntry } from "../../src/gui/execution-view.ts"
import { translators } from "../../src/gui/i18n/messages.ts"
import type { ToolExecutionDescriptor } from "../../src/protocol/events.ts"
import { inputParts } from "../gui/input-fixtures.ts"

type ToolEntry = Extract<ExecutionEntry, { kind: "tool" }>
const at = "2026-11-05T00:00:00Z"

function tool(
  id: string,
  descriptor: ToolExecutionDescriptor = { type: "file_read", path: "same.txt" },
  name = id,
): ToolEntry {
  return {
    kind: "tool",
    toolCallId: id,
    turnId: "turn_1",
    execution: {
      ...descriptor,
      itemId: `item_${id}`,
      toolCallId: id,
      name,
      input: {},
      requiresPermission: false,
    },
    state: "completed",
  }
}

describe("conversation activity", () => {
  it("keeps hosted tools in order within contiguous reasoning and local work", () => {
    const thought: ExecutionEntry = {
      kind: "reasoning",
      itemId: "thought",
      turnId: "turn_1",
      at,
      text: "Look for sources.",
      status: "completed",
    }
    const hosted: ExecutionEntry = {
      kind: "hosted_tool",
      itemId: "hosted",
      turnId: "turn_1",
      provider: "fixture",
      tool: {
        type: "hosted_tool",
        kind: "web_search",
        id: "search",
        status: "completed",
      },
    }
    const entries = [
      thought,
      hosted,
      { ...thought, itemId: "later", text: "Read the matching file." },
      tool("read"),
    ]
    expect(groupConversationActivity(entries)).toMatchObject([
      { kind: "batch", entries },
    ])
  })
  it.each([
    "shared",
    "distinct",
    "absent",
  ] as const)("organizes the same visible sequence with %s model-call identities", (identity) => {
    const callId = (index: number) =>
      identity === "absent"
        ? undefined
        : identity === "shared"
          ? "call_shared"
          : `call_${index}`
    const thoughtCallId = callId(0)
    const thought: ExecutionEntry = {
      kind: "reasoning",
      itemId: "thought",
      turnId: "turn_1",
      text: "Inspecting the files.",
      status: "completed",
      at,
      ...(thoughtCallId === undefined
        ? {}
        : { source: { callId: thoughtCallId, itemId: "thought" } }),
    }
    const reads = ["read_one", "read_two"].map((id, index) => {
      const entry = tool(id)
      const sourceCallId = callId(index + 1)
      return {
        ...entry,
        execution: {
          ...entry.execution,
          ...(sourceCallId === undefined ? {} : { modelCallId: sourceCallId }),
        },
      }
    })
    const narrationCallId = callId(3)
    const narration: ExecutionEntry = {
      kind: "assistant",
      itemId: "narration",
      turnId: "turn_1",
      text: "I will run the checks.",
      status: "completed",
      at,
      ...(narrationCallId === undefined
        ? {}
        : { source: { callId: narrationCallId, itemId: "narration" } }),
    }
    const command = tool("command", {
      type: "command_execution",
      command: "pnpm check",
    })
    expect(
      groupConversationActivity([thought, ...reads, narration, command]),
    ).toEqual([
      { kind: "batch", id: expect.any(String), entries: [thought, ...reads] },
      { kind: "entry", entry: narration },
      { kind: "batch", id: expect.any(String), entries: [command] },
    ])
  })

  const boundaries: { label: string; entry: ExecutionEntry }[] = [
    {
      label: "narration",
      entry: {
        kind: "assistant",
        itemId: "narration",
        turnId: "turn_1",
        text: "Continuing the review.",
        status: "completed",
        at,
      },
    },
    {
      label: "collaboration",
      entry: tool("spawn", {
        type: "collaboration_tool_call",
        action: "spawn",
        description: "Review the result",
        receivers: [],
      }),
    },
    {
      label: "an ACP plan",
      entry: {
        kind: "plan",
        itemId: "acp:plan:1",
        turnId: "turn_1",
        plan: { kind: "plan", plan: [{ step: "Inspect", status: "pending" }] },
      },
    },
    {
      label: "questions",
      entry: tool(
        "questions",
        { type: "dynamic_tool_call" },
        "request_user_input_async",
      ),
    },
    {
      label: "permission",
      entry: {
        kind: "permission",
        permissionRequestId: "permission_1",
        turnId: "turn_1",
        toolCallId: "after",
        action: "Write file",
        state: "requested",
      },
    },
    {
      label: "user input",
      entry: {
        kind: "user_input",
        inputId: "input_followup",
        text: "Follow up",
        content: inputParts("Follow up"),
        at,
      },
    },
  ]
  it.each(boundaries)("ends a tool batch at $label", ({ entry }) => {
    const before = tool("before")
    const after = tool("after")
    expect(groupConversationActivity([before, entry, after])).toEqual([
      { kind: "batch", id: expect.any(String), entries: [before] },
      { kind: "entry", entry },
      { kind: "batch", id: expect.any(String), entries: [after] },
    ])
  })

  it("keeps raw reasoning and tool calls in their original batch order", () => {
    const first: Extract<ExecutionEntry, { kind: "reasoning" }> = {
      kind: "reasoning",
      itemId: "thought_one",
      turnId: "turn_1",
      text: "Compare the files before choosing a change.",
      status: "completed",
      at,
    }
    const second = {
      ...first,
      itemId: "thought_two",
      text: "Check the result.",
    }
    const sequence = [first, tool("first"), second, tool("second")]
    expect(groupConversationActivity(sequence)).toEqual([
      { kind: "batch", id: expect.any(String), entries: sequence },
    ])
    expect(groupConversationActivity([first, second])).toEqual([
      { kind: "batch", id: expect.any(String), entries: [first, second] },
    ])
  })

  it("keeps the first batch identity when more calls arrive and results complete", () => {
    const first = { ...tool("first"), state: "requested" }
    const second = tool("second")
    const initial = groupConversationActivity([first])[0]
    const completed = groupConversationActivity([
      { ...first, state: "completed" },
      second,
    ])[0]
    if (initial?.kind !== "batch" || completed?.kind !== "batch")
      throw new Error("Expected activity batches")
    expect(completed.id).toBe(initial.id)
    expect(completed.entries).toEqual([
      { ...first, state: "completed" },
      second,
    ])
  })

  it("counts repeated calls and keeps action categories in first-seen order", () => {
    const calls = [
      tool("command", { type: "command_execution", command: "pnpm check" }),
      tool("read_one"),
      tool("read_two"),
      tool("grep", {
        type: "file_search",
        operation: "grep",
        pattern: "text",
        lineNumbers: true,
      }),
      tool("glob", {
        type: "file_search",
        operation: "glob",
        pattern: "*.ts",
        lineNumbers: true,
      }),
      tool("edit", {
        type: "file_change",
        request: { operation: "edit", paths: ["same.txt"] },
        changes: [],
      }),
      tool("web_search", { type: "web_search", query: "documentation" }),
      tool("fetch", { type: "web_fetch", url: "https://example.com/" }),
      tool("skill", { type: "dynamic_tool_call" }, "skill"),
      tool("mcp", {
        type: "mcp_tool_call",
        server: "files",
        tool: "read",
        arguments: {},
      }),
      tool("dynamic", { type: "dynamic_tool_call" }),
    ]
    expect(summarizeToolBatch(calls)).toBe(
      "1 command · 2 reads · 2 searches · 1 edit · 1 web search · 1 page fetch · 1 skill · 2 tool calls",
    )
    expect(summarizeToolBatch(calls, translators["zh-CN"])).toBe(
      "1 条命令 · 2 次读取 · 2 次搜索 · 1 次修改 · 1 次网页搜索 · 1 次网页获取 · 1 个技能 · 2 次工具调用",
    )
    expect(groupConversationActivity(calls)).toEqual([
      { kind: "batch", id: expect.any(String), entries: calls },
    ])
  })

  it("summarizes computer MCP calls separately from generic tools and merges hosted calls semantically", () => {
    const calls = [
      tool("computer_observe", {
        type: "mcp_tool_call",
        server: "computer",
        tool: "observe",
        arguments: { action: "list" },
      }),
      tool("computer_click", {
        type: "mcp_tool_call",
        server: "computer",
        tool: "input",
        arguments: { action: "click", element: 3 },
      }),
      tool("other_mcp", {
        type: "mcp_tool_call",
        server: "docs",
        tool: "search",
        arguments: {},
      }),
      {
        kind: "hosted_tool" as const,
        itemId: "hosted_search",
        turnId: "turn_1",
        provider: "anthropic",
        tool: {
          type: "hosted_tool" as const,
          kind: "web_search" as const,
          id: "hs_1",
          status: "completed" as const,
        },
      },
    ]
    expect(summarizeToolBatch(calls)).toBe(
      "2 computer actions · 1 tool call · 1 web search",
    )
  })

  it("isolates contiguous computer calls into their own batch with stable identity", () => {
    const readBefore = tool("read_before")
    const computerList = tool("computer_list", {
      type: "mcp_tool_call",
      server: "computer",
      tool: "observe",
      arguments: { action: "list" },
    })
    const computerClick = tool("computer_click", {
      type: "mcp_tool_call",
      server: "computer",
      tool: "input",
      arguments: { action: "click", element: 3 },
    })
    const readAfter = tool("read_after")

    const initial = groupConversationActivity([
      readBefore,
      { ...computerList, state: "requested" },
    ])
    const grouped = groupConversationActivity([
      readBefore,
      computerList,
      computerClick,
      readAfter,
    ])

    expect(grouped).toEqual([
      { kind: "batch", id: expect.any(String), entries: [readBefore] },
      {
        kind: "batch",
        id: initial[1]?.kind === "batch" ? initial[1].id : "missing",
        entries: [computerList, computerClick],
      },
      { kind: "batch", id: expect.any(String), entries: [readAfter] },
    ])
  })
})
