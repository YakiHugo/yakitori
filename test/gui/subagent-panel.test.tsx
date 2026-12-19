// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { SubagentPanel } from "../../src/gui/components/subagent-panel.tsx"
import {
  type AppRpcClient,
  createAppRpcClient,
} from "../../src/gui/lib/rpc-client.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import {
  createEventEnvelope,
  type KernelEvent,
} from "../../src/kernel/events.ts"
import type { ApiSessionDetail } from "../../src/server/protocol.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"
import { FakeRpcClient, type FakeSessionStream } from "./fake-rpc-client.ts"
import { inputParts } from "./input-fixtures.ts"

vi.mock("../../src/gui/lib/rpc-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/gui/lib/rpc-client.ts")>()),
  createAppRpcClient: vi.fn(),
}))

const at = "2026-09-20T00:00:00.000Z"
const snapshot: ApiSessionDetail = {
  id: "child",
  rolloutId: "rollout_child",
  conversationId: "child",
  title: "Inspect renderer",
  seq: 0,
  createdAt: at,
  updatedAt: at,
  pendingInputs: [],
  pendingPermissions: [],
  counts: {
    inputs: 0,
    pendingInputs: 0,
    turns: 0,
    items: 0,
    permissions: 0,
    tools: 0,
  },
}
const props = {
  sessionId: "child",
  apiBase: "http://localhost:3001",
  active: true,
  onBack: vi.fn(),
  onOpenAgent: vi.fn(),
}
let rpc: FakeRpcClient
let stream: FakeSessionStream
let seq: number

function emit(event: KernelEvent) {
  stream.emitEvent(
    createEventEnvelope({
      sessionId: "child",
      seq: ++seq,
      createdAt: at,
      event,
    }),
  )
}
function mount() {
  const result = render(<SubagentPanel {...props} />)
  const opened = rpc.streams[0]
  if (!opened) throw new Error("Panel did not subscribe")
  stream = opened
  return result
}
const activeRecord = (seq: number, event: KernelEvent) =>
  createEventEnvelope({ sessionId: "child", seq, createdAt: at, event })

const activeRecords = () => [
  activeRecord(1, {
    type: "input.admitted",
    data: {
      requestId: "request",
      inputId: "input",
      role: "user",
      content: inputFixture(inputParts("Review the renderer")),
    },
  }),
  activeRecord(2, {
    type: "turn.started",
    data: { turnId: "turn", inputId: "input" },
  }),
]

function start() {
  stream.emitSnapshot({ session: { ...snapshot, activeTurnId: "turn" } })
  for (const record of activeRecords()) {
    seq = record.seq
    stream.emitEvent(record)
  }
  stream.emitReady()
}
function answer(itemId: string, text: string, turnId = "turn") {
  emit({
    type: "item.completed",
    data: {
      turnId,
      item: {
        type: "agent_message",
        itemId,
        content: [{ type: "text", text }],
      },
    },
  })
}

beforeEach(() => {
  rpc = new FakeRpcClient()
  seq = 0
  vi.mocked(createAppRpcClient).mockReturnValue(rpc as unknown as AppRpcClient)
  setTestRendererState({
    ...createInitialSessionState(),
    selection: { sessionId: "parent" },
    promptDraft: inputParts("Parent draft"),
  })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it("reconciles live output against an idle reconnect snapshot", () => {
  mount()
  act(() => {
    start()
    stream.emitTransient({
      type: "item.started",
      sessionId: "child",
      turnId: "turn",
      item: { type: "agent_message", itemId: "answer" },
      createdAt: at,
    })
    stream.emitTransient({
      type: "assistant.delta",
      streamId: "stream_1",
      offset: 0,
      sessionId: "child",
      turnId: "turn",
      itemId: "answer",
      delta: "Partial result",
      createdAt: at,
    })
  })
  expect(screen.getByText("Partial result")).toBeDefined()
  expect(screen.getByText("Working")).toBeDefined()
  act(() => {
    stream.emitSnapshot({
      session: { ...snapshot, seq: 3 },
      events: [
        ...activeRecords(),
        activeRecord(3, {
          type: "item.completed",
          data: {
            turnId: "turn",
            item: {
              type: "agent_message",
              itemId: "answer",
              content: [{ type: "text", text: "Partial result" }],
            },
          },
        }),
      ],
    })
    stream.emitReady()
  })
  expect(screen.getByText("Interrupted")).toBeDefined()
  expect(screen.getByText(/Turn interrupted/)).toBeDefined()
  expect(screen.getByText("Partial result")).toBeDefined()
})

it("keeps answer fragments separate when the turn fails", () => {
  const { container } = mount()
  act(() => {
    start()
    answer("first", "**Con")
    answer("last", "tinuation**")
    emit({
      type: "turn.completed",
      data: {
        turnId: "turn",
        outcome: {
          status: "failed",
          error: { message: "Provider unavailable" },
        },
      },
    })
  })
  expect(screen.queryByText("Continuation")).toBeNull()
  expect(
    container.querySelector('[data-context-message-id="first"]'),
  ).not.toBeNull()
  expect(
    container.querySelector('[data-context-message-id="last"]'),
  ).not.toBeNull()
  expect(screen.getByText("Failed")).toBeDefined()
})

it("answers child permissions on its own connection and reports an unavailable answer channel", () => {
  mount()
  act(() => {
    start()
    stream.emitTransient({
      type: "permission.requested",
      sessionId: "child",
      turnId: "turn",
      toolCallId: "tool",
      permissionRequestId: "permission",
      action: "exec_command",
      createdAt: at,
    })
  })
  expect(screen.getByText("Awaiting approval")).toBeDefined()
  expect(screen.getByText("Subagent · Inspect renderer")).toBeDefined()
  rpc.answerError = new Error("Permission channel unavailable")
  fireEvent.click(screen.getByRole("button", { name: "Allow" }))
  expect(screen.getByRole("alert").textContent).toBe(
    "Permission channel unavailable",
  )
  rpc.answerError = undefined
  fireEvent.click(screen.getByRole("button", { name: "Deny" }))
  expect(rpc.answeredPermissions).toEqual([
    {
      permissionRequestId: "permission",
      result: { behavior: "deny", reason: { kind: "user_denied" } },
    },
  ])
  expect(
    (screen.getByRole("button", { name: "Allow" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true)
})

it("closes its own connection on child changes and ignores late deliveries", () => {
  const close = vi.spyOn(rpc, "close")
  const { rerender, unmount } = mount()
  act(start)
  const oldStream = stream
  rerender(<SubagentPanel {...props} sessionId="another-child" />)
  expect(oldStream.closed).toBe(true)
  expect(close).toHaveBeenCalledOnce()
  act(() =>
    oldStream.emitTransient({
      type: "assistant.delta",
      streamId: "stream_1",
      offset: 0,
      sessionId: "child",
      turnId: "turn",
      itemId: "late",
      delta: "Stale output",
      createdAt: at,
    }),
  )
  expect(screen.queryByText("Stale output")).toBeNull()
  expect(screen.queryByText("Review the renderer")).toBeNull()
  unmount()
  expect(close).toHaveBeenCalledTimes(2)
})

it("retries a terminal subscription failure from the last durable cursor", () => {
  mount()
  act(start)
  act(() => stream.failSubscription(new Error("Child session unavailable")))
  expect(screen.getByRole("alert").textContent).toContain(
    "Child session unavailable",
  )
  fireEvent.click(screen.getByRole("button", { name: "Retry" }))
  expect(stream.closed).toBe(true)
  const retry = rpc.streams[1]
  expect(retry?.after).toBe(2)
  act(() => {
    retry?.emitSnapshot({
      session: { ...snapshot, seq: 2 },
      events: activeRecords(),
    })
    retry?.emitReady()
  })
  expect(screen.queryByRole("alert")).toBeNull()
  expect(screen.getByText("Review the renderer")).toBeDefined()
})

it("suspends a disconnected child trace and resumes from the new snapshot", () => {
  mount()
  act(start)
  act(() =>
    stream.disconnect(new Error("The connection to the server was lost.")),
  )
  expect(screen.getByRole("alert").textContent).toContain(
    "The connection to the server was lost.",
  )
  expect(screen.queryByText("Working")).toBeNull()
  expect(stream.closed).toBe(false)
  act(() => {
    stream.emitSnapshot({
      session: { ...snapshot, seq: 2, activeTurnId: "turn" },
      events: activeRecords(),
    })
    stream.emitReady()
  })
  expect(screen.queryByRole("alert")).toBeNull()
  expect(screen.getByText("Working")).toBeDefined()
  expect(screen.getByText("Review the renderer")).toBeDefined()
})
