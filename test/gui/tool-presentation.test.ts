import { describe, expect, it } from "vitest"
import { buildComputerAppContext } from "../../src/gui/computer-activity.ts"
import type { ExecutionEntry } from "../../src/gui/execution-view.ts"
import { translators } from "../../src/gui/i18n/messages.ts"
import {
  presentComputerBatch,
  presentTool,
} from "../../src/gui/tool-presentation.ts"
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
  it.each([
    ["pnpm test:contracts", undefined, "Run", "tests", "text"],
    ["npm run build", undefined, "Build", "project", "text"],
    ["git diff --stat", undefined, "View", "Git changes", "text"],
    ["yarn install", undefined, "Install", "dependencies", "text"],
    [
      "git diff",
      "Review changes to the UI",
      "Run",
      "Review changes to the UI",
      "text",
    ],
    [
      "pnpm test && git diff",
      undefined,
      "Run",
      "pnpm test && git diff",
      "code",
    ],
  ] as const)("presents the intent of %s without dropping the exact command", (command, description, verb, subject, subjectTone) => {
    expect(
      presentTool(
        entry("run_command", {
          input: {
            command,
            ...(description === undefined ? {} : { description }),
          },
        }),
      ),
    ).toMatchObject({
      verb,
      subject,
      subjectTone,
      detail: { kind: "command", command },
    })
  })

  it.each([
    ["spawn", "Spawn agent", "Spawning agent"],
    ["send_message", "Message agent", "Messaging agent"],
    ["follow_up", "Follow up", "Following up"],
    ["wait", "Wait for agents", "Waiting for agents"],
    ["interrupt", "Interrupt agent", "Interrupting agent"],
    ["list", "List agents", "Listing agents"],
  ] as const)("names the %s collaboration action without inferring child status", (action, verb, activeVerb) => {
    const base = entry("spawn_agent", { resultText: "Actual output" })
    expect(
      presentTool({
        ...base,
        execution: {
          ...base.execution,
          type: "collaboration_tool_call",
          action,
          description: "Review the authentication flow",
          receivers: [],
        },
      }),
    ).toMatchObject({
      verb,
      activeVerb,
      subject: "",
      meta: [],
      detail: {
        kind: "collaboration",
        request: "Review the authentication flow",
        text: "Actual output",
        receivers: [],
      },
    })
  })

  it.each([
    ["spawn", { task_name: "renderer" }, "renderer"],
    ["send_message", { target: "/root/renderer" }, "renderer"],
    ["follow_up", { target: "/root/renderer" }, "renderer"],
    ["list", { path_prefix: "/root/renderer" }, "renderer"],
  ] as const)("uses the %s task identity before a receiver is resolved", (action, input, subject) => {
    const base = entry("spawn_agent", {})
    expect(
      presentTool({
        ...base,
        execution: {
          ...base.execution,
          type: "collaboration_tool_call",
          action,
          input: {
            ...input,
            message: "Long internal instructions\nSecond line",
          },
          description: "Long internal instructions\nSecond line",
          receivers: [],
        },
      }),
    ).toMatchObject({
      subject,
      detail: { request: "Long internal instructions\nSecond line" },
    })
  })

  it("presents a failed read as an error instead of a file excerpt", () => {
    const presentation = presentTool(
      entry("read_file", {
        input: { path: "missing.ts", offset: -5 },
        state: "failed",
        resultError: true,
        resultText: "path_not_found: Path does not exist.",
      }),
    )
    expect(presentation.detail).toEqual({
      kind: "text",
      text: "path_not_found: Path does not exist.",
    })
    expect(presentation.target).toEqual({ kind: "file", path: "missing.ts" })
  })

  it("presents read ranges as a file preview target", () => {
    expect(
      presentTool(
        entry("read_file", {
          input: { path: "src/index.ts", offset: -20, limit: 20 },
          output: {
            path: "src/index.ts",
            truncated: true,
            range: { offset: 10, limit: 4 },
          },
          resultText: "10\tfirst\n11\tsecond",
        }),
      ),
    ).toMatchObject({
      verb: "Read",
      subject: "src/index.ts",
      meta: ["lines 10–13", "partial"],
      target: { kind: "file", path: "src/index.ts", line: 10 },
      detail: { kind: "file_excerpt", startLine: 10 },
    })
  })

  it("presents a structured directory read", () => {
    expect(
      presentTool(
        entry("read_file", {
          input: { path: "src" },
          output: {
            path: "src",
            kind: "directory",
            count: 2,
            entries: ["nested/", "b.ts"],
            range: { offset: 3, limit: 2 },
            truncated: false,
          },
          resultText: "Directory src (4 entries)\nnested/\nb.ts",
        }),
      ),
    ).toMatchObject({
      verb: "List",
      subject: "src",
      meta: ["entries 3–4"],
      target: { kind: "file", path: "src" },
      detail: {
        kind: "file_list",
        paths: ["src/nested/", "src/b.ts"],
      },
    })
  })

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

  it("prefers persisted search locations over text parsing", () => {
    expect(
      presentTool(
        entry("grep", {
          input: { pattern: "needle", output_mode: "content" },
          output: {
            count: 1,
            outputMode: "content",
            locations: [{ path: "src/real.ts", line: 42 }],
          },
          resultText: "Grep returned 1 result.\nlegacy-format-without-location",
        }),
      ),
    ).toMatchObject({
      detail: {
        kind: "file_matches",
        groups: [{ path: "src/real.ts", matches: [{ line: 42 }] }],
      },
    })
  })

  it("presents grep matches without line numbers", () => {
    expect(
      presentTool(
        entry("grep", {
          input: {
            pattern: "needle",
            output_mode: "content",
            "-n": false,
          },
          output: {
            path: ".",
            count: 2,
            truncated: false,
            timedOut: false,
            outputMode: "content",
            locations: [
              { path: "src/a.ts", text: "first" },
              { path: "src/a.ts", text: "second:with colon" },
            ],
          },
          resultText:
            "Grep returned 2 results.\nsrc/a.ts:first\nsrc/a.ts:second:with colon",
        }),
      ),
    ).toMatchObject({
      detail: {
        kind: "file_matches",
        groups: [
          {
            path: "src/a.ts",
            matches: [{ text: "first" }, { text: "second:with colon" }],
          },
        ],
      },
    })
  })

  it("pairs no-line grep text with persisted line targets", () => {
    expect(
      presentTool(
        entry("grep", {
          input: {
            pattern: "needle",
            output_mode: "content",
            "-n": false,
          },
          output: {
            count: 1,
            outputMode: "content",
            locations: [{ path: "src/a.ts", line: 7, text: "matched text" }],
          },
          resultText: "Grep returned 1 result.\nsrc/a.ts:matched text",
        }),
      ),
    ).toMatchObject({
      detail: {
        kind: "file_matches",
        groups: [
          {
            path: "src/a.ts",
            matches: [{ line: 7, text: "matched text" }],
          },
        ],
      },
    })
  })

  it("normalizes the model-facing count_matches alias", () => {
    expect(
      presentTool(
        entry("grep", {
          input: { pattern: "needle", output_mode: "count_matches" },
          output: {
            path: ".",
            count: 1,
            outputMode: "count",
            truncated: false,
            timedOut: false,
            locations: [{ path: "src/a.ts", count: 3 }],
          },
          resultText: "Grep returned 1 result.\nsrc/a.ts:3",
        }),
      ),
    ).toMatchObject({
      detail: { kind: "file_list", paths: ["src/a.ts"] },
    })
  })

  it("renders empty and failed searches as text instead of file links", () => {
    expect(
      presentTool(
        entry("glob", {
          input: { pattern: "*.missing" },
          resultText: "No files found.",
        }),
      ),
    ).toMatchObject({ detail: { kind: "text", text: "No files found." } })

    expect(
      presentTool(
        entry("grep", {
          input: { pattern: "needle" },
          state: "failed",
          resultError: true,
          resultText: "search_failed: ripgrep could not start.",
        }),
      ),
    ).toMatchObject({
      detail: {
        kind: "text",
        text: "search_failed: ripgrep could not start.",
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

  it("uses structured glob paths when available", () => {
    expect(
      presentTool(
        entry("glob", {
          input: { pattern: "src/**/*.ts" },
          output: {
            count: 1,
            truncated: false,
            paths: ["src/real.ts"],
          },
          resultText: "Glob returned 1 file.\nlegacy-value",
        }),
      ),
    ).toMatchObject({
      detail: { kind: "file_list", paths: ["src/real.ts"] },
    })
  })

  it("counts hunk lines beginning with pluses and minuses as source changes", () => {
    expect(
      presentTool(
        entry("edit_file", {
          input: { path: "src/counter.ts" },
          output: { path: "src/counter.ts", created: false },
          diff: {
            text: "--- a/src/counter.ts\n+++ b/src/counter.ts\n@@ -1,2 +1,2 @@\n---counter\n--- otherCounter\n+++counter\n+++ otherCounter\n",
            truncated: false,
          },
        }),
      ),
    ).toMatchObject({ meta: ["+2 −2"] })
  })

  it("counts visible truncated hunk rows and excludes later file headers", () => {
    for (const [text, truncated, expected] of [
      ["@@ -1,3 +1,3 @@\n---counter\n+++counter", true, "+1 −1"],
      [
        "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n---counter\n+++counter\n--- a/b.ts\n+++ b/b.ts\n@@ -1 +1 @@\n-old\n+new",
        false,
        "+2 −2",
      ],
    ] as const) {
      expect(
        presentTool(
          entry("edit_file", {
            input: { path: "a.ts" },
            output: { path: "a.ts", created: false },
            diff: { text, truncated },
          }),
        ).meta,
      ).toEqual(truncated ? [expected, "partial"] : [expected])
    }
  })

  it("summarizes file diffs", () => {
    expect(
      presentTool(
        entry("edit_file", {
          input: { path: "src/index.ts" },
          output: { path: "src/index.ts", created: false },
          diff: {
            text: "--- a/src/index.ts\n+++ b/src/index.ts\n-old\n+new\n+more",
            truncated: false,
          },
        }),
      ),
    ).toMatchObject({ meta: ["+2 −1"], detail: { kind: "diff" } })
  })

  it("keeps every file in a multi-file change", () => {
    const base = entry("edit_file", {
      input: { path: "src/a.ts" },
      resultText: "Changed two files.",
    })

    expect(
      presentTool({
        ...base,
        execution: {
          ...base.execution,
          type: "file_change",
          request: {
            operation: "apply_patch",
            paths: ["src/a.ts", "src/b.ts"],
          },
          changes: [
            {
              path: "src/a.ts",
              kind: "update",
              diff: {
                format: "unified",
                text: "--- a/src/a.ts\n+++ b/src/a.ts\n-old\n+new",
                truncated: false,
              },
            },
            {
              path: "src/b.ts",
              kind: "add",
              diff: {
                format: "unified",
                text: "--- /dev/null\n+++ b/src/b.ts\n+new",
                truncated: false,
              },
            },
          ],
        },
      }),
    ).toMatchObject({
      verb: "Change",
      subject: "2 files",
      meta: ["+2 −1"],
      detail: {
        kind: "file_changes",
        changes: [
          { path: "src/a.ts", kind: "update" },
          { path: "src/b.ts", kind: "add" },
        ],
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

  it("keeps every receiver in a multi-agent collaboration", () => {
    const base = entry("spawn_agent", {
      input: { task_name: "review", message: "Review changes" },
      resultText: "Reviewers started.",
    })

    expect(
      presentTool({
        ...base,
        execution: {
          ...base.execution,
          type: "collaboration_tool_call",
          action: "spawn",
          description: "Review changes",
          receivers: [
            { sessionId: "session_a", path: "/root/review_a" },
            { sessionId: "session_b", path: "/root/review_b" },
          ],
        },
      }),
    ).toMatchObject({
      subject: "2 agents",
      meta: ["2 agents"],
      detail: {
        kind: "collaboration",
        receivers: [
          { sessionId: "session_a", path: "/root/review_a" },
          { sessionId: "session_b", path: "/root/review_b" },
        ],
      },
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

  it("presents Yakitori computer MCP actions clearly without leaking typed or clipboard secrets", () => {
    const computerEntry = (
      id: string,
      tool: string,
      args: JsonValue,
      options?: {
        readonly state?: ToolEntry["state"]
        readonly resultText?: string
      },
    ): ToolEntry => ({
      kind: "tool",
      toolCallId: `tool_${id}`,
      turnId: "turn_1",
      state: options?.state ?? "completed",
      ...(options?.resultText === undefined
        ? {}
        : { resultText: options.resultText }),
      execution: {
        itemId: `item_${id}`,
        toolCallId: `tool_${id}`,
        name: `computer__${tool}`,
        input: args,
        requiresPermission: false,
        type: "mcp_tool_call",
        server: "computer",
        tool,
        arguments: args,
      },
    })

    const listed = computerEntry(
      "list",
      "observe",
      { action: "list" },
      {
        resultText: JSON.stringify({
          apps: [{ pid: 77, name: "Notes", bundle_id: "com.apple.Notes" }],
          windows: [{ pid: 77, window_id: 9, title: "Quick Note" }],
        }),
      },
    )
    const observed = computerEntry(
      "observe",
      "observe",
      { action: "observe", mode: "both", window_id: 9, diff_only: true },
      {
        resultText: "snapshot_id: snap_notes_1\npid: 77\nwindow_id: 9\n<ax-tree>",
      },
    )
    const clicked = computerEntry("click", "input", {
      action: "click",
      snapshot_id: "snap_notes_1",
      element: 12,
      button: "right",
      click_count: 2,
      delivery: "foreground",
      after: "ax",
    })
    const context = buildComputerAppContext([listed, observed, clicked])

    expect(presentTool(listed, translators.en, context)).toMatchObject({
      verb: "Listed Mac apps",
      activeVerb: "Listing Mac apps",
      subject: "",
      meta: [],
    })

    expect(presentTool(observed, translators.en, context)).toMatchObject({
      verb: "Looked at Notes",
      activeVerb: "Looking at Notes",
      subject: "",
      meta: [],
    })

    expect(presentTool(clicked, translators.en, context)).toMatchObject({
      verb: "Clicked in Notes",
      activeVerb: "Clicking in Notes",
      subject: "",
      meta: [],
    })

    const secret = "super-secret-password-99"
    const typed = presentTool(
      computerEntry("type", "input", {
        action: "type",
        snapshot_id: "snap_notes_1",
        element: 4,
        text: secret,
      }),
      translators.en,
      context,
    )
    expect(typed).toMatchObject({
      verb: "Typed text in Notes",
      activeVerb: "Typing text in Notes",
      subject: "",
      meta: [],
    })
    expect(
      JSON.stringify({
        verb: typed.verb,
        activeVerb: typed.activeVerb,
        subject: typed.subject,
        meta: typed.meta,
      }),
    ).not.toContain(secret)

    const clipboard = presentTool(
      computerEntry("clipboard", "app", {
        action: "clipboard",
        clipboard_action: "write",
        text: secret,
      }),
    )
    expect(clipboard).toMatchObject({
      verb: "Accessed clipboard",
      activeVerb: "Accessing clipboard",
      subject: "",
      meta: [],
    })
    expect(clipboard.verb).not.toContain(secret)

    expect(
      presentTool(
        computerEntry("launch", "app", {
          action: "launch",
          app_path: "/Applications/Notes.app",
        }),
        translators["zh-CN"],
      ),
    ).toMatchObject({
      verb: "打开了 Notes",
      activeVerb: "正在打开 Notes",
      subject: "",
      meta: [],
    })

    expect(
      presentComputerBatch([listed, observed, clicked], translators.en, context),
    ).toEqual({
      headline: "Used Notes",
      subtitle: "Computer · 3 actions",
      active: false,
      failed: false,
      interrupted: false,
    })

    expect(
      presentComputerBatch(
        [listed, { ...observed, state: "requested" }],
        translators["zh-CN"],
        context,
      ),
    ).toEqual({
      headline: "正在查看 Notes",
      subtitle: "正在使用本机电脑",
      active: true,
      failed: false,
      interrupted: false,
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
