// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ToolCell } from "../../src/gui/components/cells/tool-cell.tsx"
import type { ExecutionEntry, ToolDiff } from "../../src/gui/execution-view.ts"
import { useWorkspaceStore } from "../../src/gui/store/workspace-store.ts"
import type {
  JsonValue,
  ToolExecutionDescriptor,
} from "../../src/kernel/events.ts"
import {
  commandExecution,
  completeFileChangeExecution,
  completeFileReadExecution,
  completeFileSearchExecution,
  fileChangeExecution,
  fileReadExecution,
  fileSearchExecution,
} from "../../src/runtime/tools/execution-descriptors.ts"

type ToolEntry = Extract<ExecutionEntry, { readonly kind: "tool" }>
type ToolInput = Omit<ToolEntry, "execution"> &
  Readonly<{
    name: string
    input: JsonValue
    diff?: ToolDiff
  }>

afterEach(() => {
  cleanup()
})

describe("tool cell", () => {
  it("previews the requested line without launching a desktop application", () => {
    const openFile = vi.fn()
    const original = useWorkspaceStore.getState()
    Object.defineProperty(window, "yakitoriDesktop", {
      value: { openFile },
      configurable: true,
    })
    try {
      render(
        <ToolCell
          workspaceRoot="/project"
          entry={toolEntry({
            kind: "tool",
            toolCallId: "read",
            turnId: "turn_1",
            name: "read_file",
            input: { path: "src/page.ts", offset: 31 },
            state: "completed",
            resultText: "const page = {}",
          })}
        />,
      )
      fireEvent.click(screen.getByRole("button", { name: "Open file" }))
      expect(openFile).not.toHaveBeenCalled()
      expect(useWorkspaceStore.getState().tabs.at(-1)).toMatchObject({
        kind: "file",
        cwd: "/project",
        path: "src/page.ts",
        lineTarget: { startLine: 31 },
      })
    } finally {
      useWorkspaceStore.setState(original, true)
      Reflect.deleteProperty(window, "yakitoriDesktop")
    }
  })

  it.each([
    "read_file",
    "run_command",
  ])("keeps the full failure reason when %s returns no result", (name) => {
    const message =
      "The operation could not start because the requested workspace no longer exists. Choose an existing workspace before trying again."
    render(
      <ToolCell
        entry={toolEntry({
          kind: "tool",
          toolCallId: "failed_without_result",
          turnId: "turn_1",
          name,
          input:
            name === "read_file"
              ? { path: "missing.ts" }
              : { command: "example" },
          state: "failed",
          resultError: true,
          resultErrorMessage: message,
        })}
      />,
    )
    expect(screen.getByText("Failed")).toBeDefined()
    expect(screen.getByText(message)).toBeDefined()
    expect(screen.queryByText("Waiting for a result…")).toBeNull()
  })

  it("renders blocked commands as failed without implying a process started", async () => {
    render(
      <ToolCell
        entry={toolEntry({
          kind: "tool",
          toolCallId: "tool_blocked",
          turnId: "turn_1",
          name: "run_command",
          input: { command: "rm -rf /", description: "Remove root" },
          state: "failed",
          resultError: true,
          resultErrorMessage:
            "Command blocked by catastrophic-command fuse (rm_root). No process was started.",
          resultText:
            "Command blocked by catastrophic-command fuse (rm_root). No process was started.",
        })}
      />,
    )

    // Failed tools open themselves so the reason is not hidden.
    expect(await screen.findByText(/No process was started/)).toBeTruthy()
    expect(screen.queryByText(/exit \d/)).toBeNull()
  })
})

function toolEntry(input: ToolInput): ToolEntry {
  const { name, input: rawInput, diff, output: rawOutput, ...entry } = input
  const output =
    diff === undefined
      ? rawOutput
      : {
          ...(recordOf(rawOutput) ?? {}),
          diff: { format: "unified", ...diff },
        }
  const startedExecution = (() => {
    if (name === "run_command") return commandExecution(rawInput)
    if (name === "edit_file") {
      return fileChangeExecution("edit")(rawInput)
    }
    if (name === "grep") return fileSearchExecution("grep")(rawInput)
    return fileReadExecution(rawInput)
  })()
  const execution =
    output === undefined
      ? startedExecution
      : completeTestExecution(startedExecution, output as JsonValue)
  return {
    ...entry,
    execution: {
      ...execution,
      itemId: `item_${input.toolCallId}`,
      toolCallId: input.toolCallId,
      name,
      input: rawInput,
      requiresPermission: false,
    },
    ...(output === undefined ? {} : { output }),
  }
}

function completeTestExecution(
  started: ToolExecutionDescriptor,
  output: JsonValue,
): ToolExecutionDescriptor {
  switch (started.type) {
    case "command_execution":
      return started
    case "file_change":
      return completeFileChangeExecution(started, output)
    case "file_search":
      return completeFileSearchExecution(started, output)
    case "file_read":
      return completeFileReadExecution(started, output)
    case "web_fetch":
    case "web_search":
    case "collaboration_tool_call":
    case "mcp_tool_call":
    case "visualization":
    case "dynamic_tool_call":
      return started
  }
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
