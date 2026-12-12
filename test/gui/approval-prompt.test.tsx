// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, expect, it, vi } from "vitest"
import { ApprovalPrompt } from "../../src/gui/components/approval-prompt.tsx"
import { PermissionCell } from "../../src/gui/components/cells/permission-cell.tsx"
import type { EngineEvent } from "../../src/protocol/engine.ts"
import {
  createEngineSessionProjection,
  projectEngineSession,
} from "../../src/shared/acp-execution-view.ts"

afterEach(cleanup)

const request = {
  label: "Permission · Run tests",
  title: "Run this command?",
  owner: "Side chat",
  options: [
    { id: "opaque:1", kind: "allow_always", label: "Allow forever" },
    { id: "opaque:2", kind: "allow_once", label: "Allow this" },
    { id: "opaque:3", kind: "reject_always", label: "Always reject" },
    { id: "opaque:4", kind: "reject_once", label: "Reject" },
  ],
}

it("keeps persistent decisions behind explicit confirmation and restores focus on Escape", async () => {
  const user = userEvent.setup()
  const choose = vi.fn()
  const interrupt = vi.fn()
  render(
    <fieldset onKeyDown={interrupt}>
      <ApprovalPrompt {...request} onChoose={choose} />
    </fieldset>,
  )
  const more = () =>
    screen.getByRole("button", { name: "More permission options" })
  expect(screen.getAllByRole("button")).toEqual([
    screen.getByRole("button", { name: "Reject" }),
    screen.getByRole("button", { name: "Allow this" }),
    more(),
  ])
  await user.click(more())
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Back to options" }),
  )
  expect(screen.getByRole("status").textContent).toContain("similar requests")
  expect(screen.getByRole("button", { name: "Always reject" })).toBeTruthy()
  await user.keyboard("{Escape}")
  expect(interrupt).not.toHaveBeenCalled()
  expect(document.activeElement).toBe(more())
  expect(choose).not.toHaveBeenCalled()
  await user.click(more())
  await user.click(screen.getByRole("button", { name: "Allow forever" }))
  expect(choose).toHaveBeenCalledExactlyOnceWith("opaque:1")
})

it("retains the engine's custom scope and opaque ID without guessing a kind", async () => {
  const user = userEvent.setup()
  const choose = vi.fn()
  render(
    <ApprovalPrompt
      {...request}
      options={[
        { id: "allow_always", label: "Ask the owner", kind: "delegate" },
        { id: " 2 ", label: "Only for this file" },
      ]}
      onChoose={choose}
    />,
  )
  expect(
    screen.queryByRole("button", { name: "More permission options" }),
  ).toBeNull()
  await user.click(screen.getByRole("button", { name: "Only for this file" }))
  expect(choose).toHaveBeenCalledExactlyOnceWith(" 2 ")
})

it("fills in a pending approval with the first actual command, never the tool title", () => {
  const projection = createEngineSessionProjection()
  let seq = 0
  function observe(event: EngineEvent) {
    projection.append([{ seq: ++seq, createdAt: seq, event }])
    return projection.view({
      session: {
        id: "s",
        engineId: "fixture",
        cwd: "/project",
        createdAt: 1,
        updatedAt: 1,
      },
      requests: [],
    })
  }
  const pending = observe({
    type: "permission.requested",
    turnId: "turn",
    requestId: "approval",
    description: "Run tests",
    options: request.options,
    toolCall: {
      toolCallId: "tool",
      kind: "execute",
      title: "Run tests",
      locations: [{ path: "/project" }],
    },
  })
  expect(pending.permissions[0]?.tool?.execution.type).not.toBe(
    "command_execution",
  )
  expect(
    pending.executionView.entries.find((e) => e.kind === "permission")?.subject,
  ).toBeUndefined()
  for (const command of ["pnpm test", "changed"]) {
    const updated = observe({
      type: "session.update",
      turnId: "turn",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool",
        rawInput: { command, cwd: "/project/subfolder" },
      },
    })
    expect(
      updated.executionView.entries.find((e) => e.kind === "permission"),
    ).toMatchObject({
      state: "requested",
      subject: "pnpm test",
      workingDirectory: "/project/subfolder",
    })
  }
})

it("shows the chosen scope in history and keeps the original command after a tool update", async () => {
  const user = userEvent.setup()
  const { executionView } = projectEngineSession({
    session: {
      id: "session",
      engineId: "fixture",
      cwd: "/project",
      createdAt: 1,
      updatedAt: 1,
    },
    history: "observed",
    requests: [],
    events: [
      {
        seq: 1,
        createdAt: 1,
        event: {
          type: "permission.requested",
          turnId: "turn",
          requestId: "permission",
          options: request.options,
          description: "Run tests",
          toolCall: {
            toolCallId: "tool",
            rawInput: {
              CommandLine: "pnpm test",
              Cwd: "/project/subdirectory",
            },
          },
        },
      },
      {
        seq: 2,
        createdAt: 2,
        event: { type: "turn.status", turnId: "turn", status: "completed" },
      },
      {
        seq: 3,
        createdAt: 3,
        event: {
          type: "permission.resolved",
          requestId: "permission",
          optionId: "opaque:1",
        },
      },
      {
        seq: 4,
        createdAt: 4,
        event: {
          type: "session.update",
          turnId: "turn",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool",
            rawInput: { CommandLine: "updated command", Cwd: "/other" },
          },
        },
      },
    ],
  })
  const entry = executionView.entries.find(
    (entry) => entry.kind === "permission",
  )
  if (!entry) throw new Error("Missing permission history")
  expect(entry.behavior).toBe("opaque:1")
  render(<PermissionCell entry={entry} />)
  expect(screen.queryByText("opaque:1")).toBeNull()
  const choice = screen.getByText("Selected “Allow forever”")
  expect(choice.closest("details")?.open).toBe(false)
  await user.click(choice)
  expect(choice.closest("details")?.open).toBe(true)
  expect(screen.getByText("/project/subdirectory")).toBeTruthy()
  await user.click(screen.getByRole("button", { name: "Copy request target" }))
  expect(await navigator.clipboard.readText()).toBe("pnpm test")
})
