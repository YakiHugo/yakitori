// @vitest-environment happy-dom
import { act, cleanup, render, screen, within } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PermissionCell } from "../../src/gui/components/cells/permission-cell.tsx"
import { usePreferencesStore } from "../../src/gui/store/preferences-store.ts"
import { ApprovalRequests } from "../../src/gui/components/approval-bar.tsx"
import { Transcript } from "../../src/gui/components/transcript.tsx"
import {
  createExecutionViewState,
  reduceExecutionView,
} from "../../src/gui/execution-view.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import type { LiveSessionEvent } from "../../src/runtime/live-events.ts"

const sessionId = "session_1"

beforeEach(() => {
  useSessionStore.setState(createInitialSessionState())
})

afterEach(() => {
  cleanup()
})

describe("approval bar", () => {
  it("keeps full commands and directories separately readable and copyable in the requesting chat", async () => {
    const user = userEvent.setup()
    const directory = `/Users/test/项目/${"workspace/".repeat(24)}`
    const command = `printf '%s' ${"a".repeat(512)}-end`
    const event = {
      type: "permission.requested",
      sessionId,
      permissionRequestId: "permission_1",
      turnId: "turn_1",
      toolCallId: "tool_1",
      action: "command_execution",
      subject: command,
      workingDirectory: directory,
      createdAt: "2026-08-25T00:00:00.000Z",
    } as const
    useSessionStore.setState({ execution: seedExecution([event]) })
    render(<Transcript>Composer content</Transcript>)
    const group = within(
      screen.getByRole("group", { name: /Permission · Command execution/ }),
    )
    expect(group.getByText("Main chat")).toBeTruthy()
    expect(group.getByText(command)).toBeTruthy()
    expect(group.getByText(directory)).toBeTruthy()
    await user.click(group.getByRole("button", { name: "Copy command" }))
    expect(await navigator.clipboard.readText()).toBe(command)
    await user.click(
      group.getByRole("button", { name: "Copy working directory" }),
    )
    expect(await navigator.clipboard.readText()).toBe(directory)
  })

  it("preserves all file targets and localized titles in pending requests and history", async () => {
    const user = userEvent.setup()
    const language = usePreferencesStore.getState().language
    usePreferencesStore.setState({ language: "zh-CN" })
    try {
      const entry = {
        toolCallId: "tool_1",
        kind: "permission",
        state: "resolved",
        behavior: "allow",
        turnId: "turn_1",
        permissionRequestId: "permission_1",
        action: "browser_file_upload",
        subject: "docs/notes-baseline.txt\ndocs/notes-revised.txt",
      } as const
      render(
        <ApprovalRequests
          owner="主聊"
          pending={[entry]}
          isResolving={() => false}
          onResolve={() => {}}
        />,
      )
      const group = screen.getByRole("group", {
        name: `权限请求 · 浏览器文件上传：${entry.subject}`,
      })
      expect(
        within(group).getByText("允许网页读取所选的本机文件。"),
      ).toBeTruthy()
      const history = within(render(<PermissionCell entry={entry} />).container)
      await user.click(history.getByText("权限请求 · 浏览器文件上传"))
      await user.click(history.getByRole("button", { name: "复制请求目标" }))
      expect(await navigator.clipboard.readText()).toBe(entry.subject)
    } finally {
      cleanup()
      usePreferencesStore.setState({ language })
    }
  })

  it("localizes the built-in MCP warning and preserves custom reasons", () => {
    const language = usePreferencesStore.getState().language
    usePreferencesStore.setState({ language: "zh-CN" })
    try {
      const customReason = "This tool will remove the selected deployment."
      render(
        <ApprovalRequests
          owner="主聊"
          pending={[
            {
              turnId: "turn_1",
              permissionRequestId: "permission_1",
              action: "mcp_tool",
              subject: "demo/remove",
              reason:
                "The MCP server marks this tool as potentially destructive.",
            },
            {
              turnId: "turn_1",
              permissionRequestId: "permission_2",
              action: "mcp_tool",
              subject: "demo/cleanup",
              reason: customReason,
            },
          ]}
          isResolving={() => false}
          onResolve={() => {}}
        />,
      )
      const builtin = screen.getByRole("group", {
        name: "权限请求 · MCP 工具：demo/remove",
      })
      expect(
        within(builtin).getByText(
          "该 MCP 服务已将此工具标记为可能具有破坏性。",
        ),
      ).toBeTruthy()
      const custom = screen.getByRole("group", {
        name: "权限请求 · MCP 工具：demo/cleanup",
      })
      expect(within(custom).getByText(customReason)).toBeTruthy()
    } finally {
      cleanup()
      usePreferencesStore.setState({ language })
    }
  })

  it("routes allow and deny clicks through the store action", async () => {
    const user = userEvent.setup()
    const resolvePermission = vi.fn(
      (
        _turnId: string,
        _permissionRequestId: string,
        _behavior: "allow" | "deny",
      ) => Promise.resolve(),
    )
    useSessionStore.setState({
      execution: seedExecution([
        {
          type: "permission.requested",
          sessionId,
          permissionRequestId: "permission_1",
          turnId: "turn_1",
          toolCallId: "tool_1",
          action: "read_file",
          subject: "/tmp/result.log",
          reason: "This tool will read a path outside the selected workspace.",
          createdAt: "2026-08-25T00:00:00.000Z",
        },
      ]),
      resolvePermission,
    })
    render(<Transcript>Composer content</Transcript>)

    expect(
      screen.getByText(
        "This tool will read a path outside the selected workspace.",
      ),
    ).not.toBeNull()

    await user.click(screen.getByRole("button", { name: "Allow" }))
    expect(resolvePermission).toHaveBeenCalledWith(
      "turn_1",
      "permission_1",
      "allow",
    )

    await user.click(screen.getByRole("button", { name: "Deny" }))
    expect(resolvePermission).toHaveBeenCalledWith(
      "turn_1",
      "permission_1",
      "deny",
    )
  })

  it("disappears once the permission is resolved", () => {
    const requested: LiveSessionEvent = {
      type: "permission.requested",
      sessionId,
      permissionRequestId: "permission_1",
      turnId: "turn_1",
      toolCallId: "tool_1",
      action: "run_command",
      createdAt: "2026-08-25T00:00:00.000Z",
    }
    useSessionStore.setState({ execution: seedExecution([requested]) })
    render(<Transcript>Composer content</Transcript>)

    expect(screen.getByRole("button", { name: "Allow" })).not.toBeNull()

    act(() => {
      useSessionStore.setState({
        execution: seedExecution([
          requested,
          {
            type: "permission.resolved",
            sessionId,
            permissionRequestId: "permission_1",
            turnId: "turn_1",
            outcome: "allow",
            createdAt: "2026-08-25T00:00:01.000Z",
          },
        ]),
      })
    })

    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull()
  })

  it("disables actions while the permission resolution is in flight", () => {
    useSessionStore.setState({
      execution: seedExecution([
        {
          type: "permission.requested",
          sessionId,
          permissionRequestId: "permission_1",
          turnId: "turn_1",
          toolCallId: "tool_1",
          action: "run_command",
          createdAt: "2026-08-25T00:00:00.000Z",
        },
      ]),
      inFlightActions: new Set(["permission:permission_1"]),
    })
    render(<Transcript>Composer content</Transcript>)

    expect(screen.getByRole("button", { name: "Allow" })).toHaveProperty(
      "disabled",
      true,
    )
    expect(screen.getByRole("button", { name: "Deny" })).toHaveProperty(
      "disabled",
      true,
    )
  })

  it("resolves only the clicked request when multiple permissions are pending", async () => {
    const user = userEvent.setup()
    const resolvePermission = vi.fn(
      (
        _turnId: string,
        _permissionRequestId: string,
        _behavior: "allow" | "deny",
      ) => Promise.resolve(),
    )
    useSessionStore.setState({
      execution: seedExecution([
        {
          type: "permission.requested",
          sessionId,
          permissionRequestId: "permission_1",
          turnId: "turn_1",
          toolCallId: "tool_1",
          action: "read_file",
          subject: "/tmp/first.log",
          createdAt: "2026-08-25T00:00:00.000Z",
        },
        {
          type: "permission.requested",
          sessionId,
          permissionRequestId: "permission_2",
          turnId: "turn_2",
          toolCallId: "tool_2",
          action: "read_file",
          subject: "/tmp/second.log",
          createdAt: "2026-08-25T00:00:01.000Z",
        },
      ]),
      resolvePermission,
    })
    render(<Transcript>Composer content</Transcript>)

    const secondRow = screen.getByRole("group", {
      name: "Permission · read_file: /tmp/second.log",
    })

    await user.click(within(secondRow).getByRole("button", { name: "Allow" }))
    expect(resolvePermission).toHaveBeenCalledTimes(1)
    expect(resolvePermission).toHaveBeenCalledWith(
      "turn_2",
      "permission_2",
      "allow",
    )
  })
})

function seedExecution(events: LiveSessionEvent[]) {
  return events.reduce(
    (current, event) =>
      reduceExecutionView(current, {
        type: "transient",
        event,
      }),
    createExecutionViewState(),
  )
}
