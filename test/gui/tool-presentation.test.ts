import { describe, expect, it } from "vitest"
import type { ExecutionEntry } from "../../src/gui/execution-view.ts"
import { translators } from "../../src/gui/i18n/messages.ts"
import { presentTool } from "../../src/gui/tool-presentation.ts"
import { projectAcpTool } from "../../src/shared/acp-tool-activity.ts"
import type {
  JsonValue,
  ToolExecutionDescriptor,
} from "../../src/kernel/events.ts"
import {
  collaborationExecution,
  commandExecution,
  completeCollaborationExecution,
  completeFileChangeExecution,
  completeFileReadExecution,
  completeFileSearchExecution,
  completeWebFetchExecution,
  completeWebSearchExecution,
  dynamicToolExecution,
  fileChangeExecution,
  fileReadExecution,
  fileSearchExecution,
  webFetchExecution,
  webSearchExecution,
} from "../../src/runtime/tools/execution-descriptors.ts"

type ToolEntry = Extract<ExecutionEntry, { readonly kind: "tool" }>

describe("tool presentation", () => {
  it("groups structured grep matches into clickable files", () => {
    expect(
      presentTool(
        entry("grep", {
          input: {
            pattern: "createWorkspaceSnapshotStore",
            path: "src",
            output_mode: "content",
          },
          output: {
            path: "src",
            count: 3,
            truncated: false,
            timedOut: false,
            outputMode: "content",
            locations: [
              { path: "src/a.ts", line: 7, text: "first" },
              { path: "src/a.ts", line: 12, text: "second" },
              { path: "src/b.ts", line: 4, text: "third" },
            ],
          },
          resultText:
            "Grep returned 3 results.\nsrc/a.ts:7:first\nsrc/a.ts:12:second\nsrc/b.ts:4:third",
        }),
      ),
    ).toMatchObject({
      verb: "Search",
      subject: "“createWorkspaceSnapshotStore” in src",
      meta: ["3 matches", "2 files"],
      detail: {
        kind: "file_matches",
        groups: [
          {
            path: "src/a.ts",
            matches: [
              { line: 7, text: "first" },
              { line: 12, text: "second" },
            ],
          },
          { path: "src/b.ts", matches: [{ line: 4, text: "third" }] },
        ],
      },
    })
  })

  it("turns structured glob output into a file list", () => {
    expect(
      presentTool(
        entry("glob", {
          input: { pattern: "src/**/*.test.ts" },
          output: {
            path: ".",
            count: 2,
            truncated: false,
            paths: ["src/a.test.ts", "src/b.test.ts"],
          },
          resultText: "Glob returned 2 files.\nsrc/a.test.ts\nsrc/b.test.ts",
        }),
      ),
    ).toMatchObject({
      verb: "Find",
      subject: "“src/**/*.test.ts”",
      meta: ["2 files"],
      detail: {
        kind: "file_list",
        paths: ["src/a.test.ts", "src/b.test.ts"],
      },
    })
  })

  it("shows the failure and the committed part of an incomplete batch", () => {
    const base = entry("edit_file", {
      state: "failed",
      resultError: true,
      resultText: "write_failed: Could not write src/b.ts.",
    })
    expect(
      presentTool({
        ...base,
        execution: {
          ...base.execution,
          type: "file_change",
          request: { operation: "edit", paths: ["src/a.ts", "src/b.ts"] },
          changes: [{ path: "src/a.ts", kind: "update" }],
          exact: false,
        },
      }),
    ).toMatchObject({
      subject: "src/a.ts",
      meta: ["partial"],
      detail: {
        kind: "file_changes",
        changes: [{ path: "src/a.ts" }],
        errorText: "write_failed: Could not write src/b.ts.",
      },
    })
  })

  it("presents a moved file with its destination as the navigation target", () => {
    const base = entry("edit_file", {
      input: { path: "src/old.ts" },
      resultText: "Moved file.",
    })

    expect(
      presentTool({
        ...base,
        execution: {
          ...base.execution,
          type: "file_change",
          request: { operation: "apply_patch", paths: ["src/old.ts"] },
          changes: [
            {
              path: "src/old.ts",
              kind: "update",
              movePath: "src/new.ts",
              diff: {
                format: "unified",
                text: "--- a/src/old.ts\n+++ b/src/new.ts",
                truncated: false,
              },
            },
          ],
        },
      }),
    ).toMatchObject({
      subject: "src/old.ts → src/new.ts",
      target: { kind: "file", path: "src/new.ts" },
      detail: { kind: "diff", path: "src/new.ts" },
    })
  })

  it("extracts web links and typed collaboration navigation", () => {
    expect(
      presentTool(
        entry("web_search", {
          input: { query: "Electron shell" },
          output: {
            links: [
              {
                title: "Electron shell",
                url: "https://electronjs.org/docs/latest/api/shell",
              },
              {
                title: "Security",
                url: "https://electronjs.org/docs/latest/tutorial/security",
              },
            ],
          },
          resultText:
            "1. Electron shell — https://electronjs.org/docs/latest/api/shell\n2. Security — https://electronjs.org/docs/latest/tutorial/security",
        }),
      ),
    ).toMatchObject({
      subject: "“Electron shell”",
      meta: ["2 results"],
      detail: {
        kind: "links",
        links: [
          {
            title: "Electron shell",
            url: "https://electronjs.org/docs/latest/api/shell",
          },
          {
            title: "Security",
            url: "https://electronjs.org/docs/latest/tutorial/security",
          },
        ],
      },
    })

    expect(
      presentTool(
        entry("spawn_agent", {
          input: { task_name: "inspect_auth", message: "Inspect auth" },
          output: { agentId: "session_child", path: "/root/inspect_auth" },
          resultText: "Found the validation path.",
        }),
      ),
    ).toMatchObject({
      verb: "Spawn agent",
      target: { kind: "session", sessionId: "session_child" },
      detail: {
        kind: "collaboration",
        receivers: [{ sessionId: "session_child", path: "/root/inspect_auth" }],
      },
    })
  })

  it("presents native skills, media, scripts, and thread collaboration consistently without MCP plumbing tags", () => {
    expect(
      presentTool(
        entry("skill", {
          input: { name: "frontend-design" },
          output: { name: "frontend-design", path: "/skills/frontend/SKILL.md" },
        }),
        translators["zh-CN"],
      ),
    ).toMatchObject({
      icon: "skill",
      verb: "加载技能",
      subject: "frontend-design",
      target: { kind: "file", path: "/skills/frontend/SKILL.md" },
    })

    expect(
      presentTool(
        entry("run_script", {
          input: { code: "// batch\nreturn await tools.call('grep', {})" },
        }),
        translators["zh-CN"],
      ),
    ).toMatchObject({
      icon: "code",
      verb: "运行脚本",
      subject: "return await tools.call('grep', {})",
    })

    const mcpThread = projectAcpTool(
      {
        name: "mcp__yakitori__create_thread",
        rawInput: {
          engine: "codex",
          model: "gpt-5.4",
          title: "Security audit",
          message: "Audit auth",
        },
        status: "completed",
      },
      "call_1",
      "turn_1",
      false,
    )
    expect(presentTool(mcpThread, translators["zh-CN"])).toMatchObject({
      icon: "thread",
      verb: "创建会话",
      subject: "Security audit",
      meta: ["gpt-5.4"],
    })

    const thirdPartyMcp = projectAcpTool(
      {
        name: "mcp__github__get_issue",
        rawInput: { title: "Fix layout", number: 42 },
        status: "completed",
      },
      "call_2",
      "turn_1",
      false,
    )
    expect(presentTool(thirdPartyMcp)).toMatchObject({
      icon: "tool",
      verb: "Get issue",
      subject: "Fix layout",
      meta: ["github"],
    })
  })

  it("projects ACP file_path, array commands, web/glob search, delete/move, cancelled status, and titles accurately", () => {
    const readWithFilePath = projectAcpTool(
      {
        kind: "read",
        title: "Read",
        rawInput: { file_path: "src/app.ts" },
        status: "completed",
      },
      "acp_read",
      "turn_1",
      false,
    )
    expect(readWithFilePath.execution).toMatchObject({
      type: "file_read",
      path: "src/app.ts",
    })

    const webSearch = projectAcpTool(
      {
        kind: "search",
        name: "WebSearch",
        title: "WebSearch",
        rawInput: { query: "ACP protocol" },
        status: "completed",
      },
      "acp_web",
      "turn_1",
      false,
    )
    expect(webSearch.execution).toMatchObject({
      type: "web_search",
      query: "ACP protocol",
    })

    const deleted = projectAcpTool(
      {
        kind: "delete",
        rawInput: { filePath: "old.ts" },
        status: "completed",
      },
      "acp_del",
      "turn_1",
      false,
    )
    expect(presentTool(deleted, translators["zh-CN"])).toMatchObject({
      icon: "file_delete",
      verb: "删除",
      subject: "old.ts",
    })

    const moved = projectAcpTool(
      {
        kind: "move",
        rawInput: { path: "a.ts", new_path: "b.ts" },
        status: "completed",
      },
      "acp_move",
      "turn_1",
      false,
    )
    expect(presentTool(moved, translators["zh-CN"])).toMatchObject({
      icon: "file_move",
      verb: "移动",
      subject: "a.ts → b.ts",
    })

    const cancelledCmd = projectAcpTool(
      {
        kind: "execute",
        title: "Bash",
        rawInput: { command: ["git", "status"] },
        status: "cancelled",
      },
      "acp_cmd",
      "turn_1",
      false,
    )
    expect(cancelledCmd.state).toBe("interrupted")
    expect(presentTool(cancelledCmd)).toMatchObject({
      verb: "View",
      subject: "Git status",
    })

    const namedWithTitle = projectAcpTool(
      {
        kind: "other",
        name: "subagent",
        title: "Explore auth_flow",
        status: "completed",
      },
      "acp_other",
      "turn_1",
      false,
    )
    expect(presentTool(namedWithTitle)).toMatchObject({
      verb: "Subagent",
      subject: "Explore auth_flow",
    })
  })
})

function entry(
  name: string,
  input: Partial<
    Omit<ToolEntry, "kind" | "toolCallId" | "turnId" | "execution">
  > & {
    readonly input?: JsonValue
    readonly diff?: { readonly text: string; readonly truncated: boolean }
  },
): ToolEntry {
  const { input: rawInput = {}, diff, output: rawOutput, ...rest } = input
  const output =
    diff === undefined
      ? rawOutput
      : {
          ...(recordOf(rawOutput) ?? {}),
          diff: { format: "unified", ...diff },
        }
  const toolCallId = `tool_${name}`
  return {
    kind: "tool",
    toolCallId,
    turnId: "turn_1",
    execution: {
      ...executionDescriptor(name, rawInput, output),
      itemId: `item_${name}`,
      toolCallId,
      name,
      input: rawInput,
      requiresPermission: false,
    },
    state: "completed",
    ...(output === undefined ? {} : { output }),
    ...rest,
  }
}

function executionDescriptor(
  name: string,
  input: JsonValue,
  output: unknown,
): ToolExecutionDescriptor {
  const started = startedExecutionDescriptor(name, input)
  if (output === undefined) return started
  const value = output as JsonValue
  switch (started.type) {
    case "command_execution":
      return started
    case "file_change":
      return completeFileChangeExecution(started, value)
    case "file_read":
      return completeFileReadExecution(started, value)
    case "file_search":
      return completeFileSearchExecution(started, value)
    case "web_fetch":
      return completeWebFetchExecution(started, value)
    case "web_search":
      return completeWebSearchExecution(started, value)
    case "collaboration_tool_call":
      return completeCollaborationExecution(started, value)
    case "mcp_tool_call":
    case "visualization":
    case "dynamic_tool_call":
      return started
  }
}

function startedExecutionDescriptor(
  name: string,
  input: JsonValue,
): ToolExecutionDescriptor {
  switch (name) {
    case "run_command":
      return commandExecution(input)
    case "edit_file":
      return fileChangeExecution("edit")(input)
    case "write_file":
      return fileChangeExecution("write")(input)
    case "read_file":
      return fileReadExecution(input)
    case "grep":
      return fileSearchExecution("grep")(input)
    case "glob":
      return fileSearchExecution("glob")(input)
    case "web_fetch":
      return webFetchExecution(input)
    case "web_search":
      return webSearchExecution(input)
    case "spawn_agent":
      return collaborationExecution("spawn")(input)
    default:
      return dynamicToolExecution()
  }
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
