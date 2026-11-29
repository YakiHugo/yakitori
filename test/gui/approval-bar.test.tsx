// @vitest-environment happy-dom
import { act, cleanup, render, screen, within } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ApprovalBar } from "../../src/gui/components/approval-bar.tsx"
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
    render(<ApprovalBar />)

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
    const { container } = render(<ApprovalBar />)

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
    expect(container.firstChild).toBeNull()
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
    render(<ApprovalBar />)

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
    render(<ApprovalBar />)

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
