// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { SubagentPanel } from "../../src/gui/components/subagent-panel.tsx"
import {
  type AppRpcClient,
  createAppRpcClient,
} from "../../src/gui/lib/rpc-client.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import {
  createEventEnvelope,
  type KernelEvent,
  type TurnOutcome,
} from "../../src/kernel/events.ts"
import type { ApiSessionDetail } from "../../src/server/protocol.ts"
import { turnHistoryFixture } from "../fixtures/turn-history.ts"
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

it("shows the child agent's initial task without treating it as the user's message", () => {
  mount()
  act(() => {
    stream.emitSnapshot({ session: snapshot })
    emit({
      type: "input.admitted",
      data: {
        requestId: "request_child",
        inputId: "input_child",
        role: "user",
        source: "agent",
        content: inputFixture(inputParts("Inspect the child task boundary")),
      },
    })
    stream.emitReady()
  })
  const task = screen.getByRole("article", { name: "Agent task" })
  expect(task.textContent).toContain("Inspect the child task boundary")
  expect(screen.queryByRole("button", { name: "Edit & resubmit" })).toBeNull()
  expect(useSessionStore.getState().promptDraft).toEqual(
    inputParts("Parent draft"),
  )
})

it("renders the recent child trace immediately and fetches older history on demand", async () => {
  const input = (number: number, text: string) =>
    createEventEnvelope({
      sessionId: "child",
      seq: number,
      event: {
        type: "input.admitted",
        data: {
          requestId: `request_${number}`,
          inputId: `input_${number}`,
          role: "user",
          content: inputFixture(inputParts(text)),
        },
      },
    })
  rpc.respond = (method) => {
    if (method === "session/turns/list")
      return turnHistoryFixture([input(2, "Older task")])
    throw new Error(`Unexpected request ${method}`)
  }
  mount()
  act(() =>
    stream.emitSnapshot({
      session: { ...snapshot, seq: 6 },
      events: [input(5, "Latest task")],
      historyBefore: 4,
    }),
  )
  expect(screen.getByText("Latest task")).toBeDefined()
  expect(screen.queryByText("Older task")).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: /^Earlier$/ }))
  await screen.findByText("Older task")
  expect(rpc.requestsFor("session/turns/list")[0]?.params).toEqual({
    sessionId: "child",
    rolloutId: snapshot.rolloutId,
    view: "summary",
    before: 4,
  })
  expect(screen.queryByRole("button", { name: /^Earlier$/ })).toBeNull()
})

it("loads a completed child Turn's activity only when its disclosure opens", async () => {
  rpc.respond = (method) => {
    if (method !== "session/turn/activity")
      throw new Error(`Unexpected request ${method}`)
    return {
      events: [
        activeRecord(4, {
          type: "item.completed",
          data: {
            turnId: "turn",
            item: {
              type: "reasoning",
              itemId: "deferred",
              text: "Loaded child tool trace",
            },
          },
        }),
      ],
    }
  }
  mount()
  act(() => {
    stream.emitSnapshot({
      session: { ...snapshot, seq: 5 },
      activityTurnIds: ["turn"],
      events: [
        ...activeRecords(),
        activeRecord(3, {
          type: "item.completed",
          data: {
            turnId: "turn",
            item: {
              type: "reasoning",
              itemId: "encrypted",
              format: "redacted",
              text: "",
            },
          },
        }),
        activeRecord(5, {
          type: "turn.completed",
          data: { turnId: "turn", outcome: { status: "completed" } },
        }),
      ],
    })
    stream.emitReady()
  })
  expect(rpc.requestsFor("session/turn/activity")).toEqual([])
  fireEvent.click(screen.getByRole("button", { name: "Activity" }))
  fireEvent.click(await screen.findByRole("button", { name: "Reasoning" }))
  expect(await screen.findByText("Loaded child tool trace")).toBeDefined()
  expect(screen.getByRole("button", { name: /Activity 1 step$/ })).toBeDefined()
  expect(rpc.requestsFor("session/turn/activity")).toEqual([
    {
      method: "session/turn/activity",
      params: {
        sessionId: "child",
        rolloutId: "rollout_child",
        turnId: "turn",
      },
    },
  ])
})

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

it("keeps a streaming child Mermaid answer as source until the answer completes", () => {
  const { container } = mount()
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
      delta: "```mermaid\nflowchart LR\nA[",
      createdAt: at,
    })
  })
  expect(container.querySelector("pre")?.textContent).toContain("A[")
  expect(screen.queryByText(/Rendering Mermaid diagram/)).toBeNull()
  expect(screen.queryByText(/Could not render Mermaid diagram/)).toBeNull()
  expect(screen.queryByRole("img", { name: "Mermaid diagram" })).toBeNull()
})

it("replays a child with readable markdown answers and disclosed activity without changing the parent", () => {
  const before = useSessionStore.getState()
  mount()
  act(() => {
    start()
    emit({
      type: "item.completed",
      data: {
        turnId: "turn",
        item: {
          type: "reasoning",
          itemId: "reasoning",
          text: "Inspecting the layout",
        },
      },
    })
    emit({
      type: "item.completed",
      data: {
        turnId: "turn",
        item: {
          type: "agent_message",
          itemId: "answer",
          content: [{ type: "text", text: "**Renderer verified**" }],
        },
      },
    })
    emit({
      type: "turn.completed",
      data: { turnId: "turn", outcome: { status: "completed" } },
    })
  })
  expect(screen.getByText("Review the renderer")).toBeDefined()
  expect(screen.getByText("Renderer verified").tagName).toBe("STRONG")
  expect(screen.getByText("Completed")).toBeDefined()
  expect(screen.queryByText("Inspecting the layout")).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: /Activity/ }))
  fireEvent.click(screen.getByRole("button", { name: "Reasoning" }))
  expect(screen.getByText("Inspecting the layout")).toBeDefined()
  expect(screen.queryByRole("textbox")).toBeNull()
  expect(useSessionStore.getState().selection).toBe(before.selection)
  expect(useSessionStore.getState().execution).toBe(before.execution)
  expect(useSessionStore.getState().promptDraft).toEqual(
    inputParts("Parent draft"),
  )
  fireEvent.click(screen.getByRole("button", { name: "Back to agents" }))
  expect(props.onBack).toHaveBeenCalledOnce()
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

it("joins completed live answer fragments at the last message while preserving progress", () => {
  const { container } = mount()
  act(() => {
    start()
    answer("progress", "Planning the review")
    answer("first", "**Ren")
    answer("last", "derer verified**")
  })
  expect(screen.queryByText("Renderer verified")).toBeNull()
  expect(
    container.querySelector('[data-context-message-id="first"]'),
  ).not.toBeNull()
  const outcome: TurnOutcome = {
    status: "completed",
    reason: "truncated",
    answerItemIds: ["first", "last"],
  }
  act(() =>
    stream.emitTransient({
      type: "turn.finished",
      sessionId: "child",
      turnId: "turn",
      outcome,
      createdAt: at,
    }),
  )
  expect(screen.getByText("Renderer verified").tagName).toBe("STRONG")
  expect(screen.getByText("Planning the review")).toBeDefined()
  expect(screen.getByText("Completed · truncated")).toBeDefined()
  expect(
    container.querySelector('[data-context-message-id="first"]'),
  ).toBeNull()
  expect(
    container.querySelector('[data-context-message-id="last"]')?.textContent,
  ).toBe("Renderer verified")
  act(() => emit({ type: "turn.completed", data: { turnId: "turn", outcome } }))
  expect(screen.getAllByText("Renderer verified")).toHaveLength(1)
})

it("replays a continued code block as one completed answer", () => {
  const { container } = mount()
  act(() => {
    const events = activeRecords()
    for (const [itemId, text, title] of [
      ["answer", "```text\nconst x = ", "First source"],
      ["answer_part_1", "1\n```\n\nDone.", "Second source"],
    ] as const) {
      events.push(
        activeRecord(events.length + 1, {
          type: "item.completed",
          data: {
            turnId: "turn",
            item: {
              type: "agent_message",
              itemId,
              source: { callId: "call", itemId: "answer" },
              content: [
                {
                  type: "text",
                  text,
                  purpose: "final_answer",
                  annotations: [
                    {
                      kind: "url",
                      url: `https://example.com/${itemId}`,
                      title,
                    },
                  ],
                },
              ],
            },
          },
        }),
      )
    }
    events.push(
      activeRecord(5, {
        type: "turn.completed",
        data: {
          turnId: "turn",
          outcome: { status: "completed", answerItemIds: ["answer"] },
        },
      }),
    )
    stream.emitSnapshot({ session: { ...snapshot, seq: 5 }, events })
    stream.emitReady()
  })
  expect(container.querySelector("pre code")?.textContent).toBe("const x = 1\n")
  expect(container.querySelectorAll("pre")).toHaveLength(1)
  expect(screen.getByText("Done.")).toBeDefined()
  expect(
    screen.getByRole("link", { name: "First source" }).getAttribute("href"),
  ).toBe("https://example.com/answer")
  expect(
    screen.getByRole("link", { name: "Second source" }).getAttribute("href"),
  ).toBe("https://example.com/answer_part_1")
  expect(screen.getByText("Completed")).toBeDefined()
  expect(
    container.querySelector('[data-context-message-id="answer"]'),
  ).toBeNull()
  expect(
    container.querySelector('[data-context-message-id="answer_part_1"]'),
  ).not.toBeNull()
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

it("does not join an answer chain containing a message from another turn", () => {
  const { container } = mount()
  act(() => {
    start()
    answer("first", "**Con")
    emit({
      type: "turn.completed",
      data: { turnId: "turn", outcome: { status: "completed" } },
    })
    emit({ type: "turn.started", data: { turnId: "next", inputId: "input" } })
    answer("last", "tinuation**", "next")
    emit({
      type: "turn.completed",
      data: {
        turnId: "next",
        outcome: { status: "completed", answerItemIds: ["first", "last"] },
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
})

it("keeps delegated agent navigation available while routine child activity is folded", () => {
  mount()
  act(() => {
    start()
    emit({
      type: "item.completed",
      data: {
        turnId: "turn",
        item: {
          type: "reasoning",
          itemId: "reasoning",
          text: "Choosing a reviewer",
        },
      },
    })
    emit({
      type: "item.completed",
      data: {
        turnId: "turn",
        item: {
          type: "collaboration_tool_call",
          itemId: "spawn",
          toolCallId: "spawn",
          resultItemId: "spawn_result",
          name: "spawn_agent",
          input: { message: "Review focus handling" },
          requiresPermission: false,
          action: "spawn",
          description: "Review focus handling",
          receivers: [
            { sessionId: "grandchild", path: "/root/renderer/focus" },
          ],
          content: { kind: "text", text: "Reviewer started" },
        },
      },
    })
  })
  expect(
    screen
      .getByRole("button", { name: /Activity/ })
      .getAttribute("aria-expanded"),
  ).toBe("false")
  expect(screen.queryByText("Choosing a reviewer")).toBeNull()
  expect(screen.queryByText("Reviewer started")).toBeNull()
  fireEvent.click(
    screen.getByRole("button", {
      name: "View trace for /root/renderer/focus",
    }),
  )
  expect(props.onOpenAgent).toHaveBeenCalledWith("grandchild")
})

it("surfaces failed child tool output without opening routine activity", () => {
  mount()
  act(() => {
    start()
    emit({
      type: "item.completed",
      data: {
        turnId: "turn",
        item: {
          type: "file_read",
          path: "src/missing.ts",
          itemId: "read",
          toolCallId: "read",
          resultItemId: "read_result",
          name: "read_file",
          input: { path: "src/missing.ts" },
          requiresPermission: false,
          content: { kind: "text", text: "The requested file does not exist" },
          error: { code: "not_found", message: "Could not read file" },
        },
      },
    })
  })
  expect(
    screen
      .getByRole("button", { name: /Read src\/missing.ts/ })
      .getAttribute("aria-expanded"),
  ).toBe("true")
  expect(screen.getByText(/The requested file does not exist/)).toBeDefined()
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

it("keeps live scrolling pinned until the reader scrolls away", () => {
  const resizeObservers = new Set<() => void>()
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: () => void) {
        resizeObservers.add(callback)
      }
      observe() {}
      unobserve() {}
      disconnect() {
        resizeObservers.delete(this.callback)
      }
    },
  )
  const { container } = mount()
  const viewport = container.querySelector<HTMLElement>(
    '[data-slot="scroll-area-viewport"]',
  )
  if (!viewport) throw new Error("Missing viewport")
  Object.defineProperties(viewport, {
    scrollHeight: { value: 1000, configurable: true },
    clientHeight: { value: 300, configurable: true },
  })
  act(start)
  expect(viewport.scrollTop).toBe(1000)
  act(() => {
    stream.emitTransient({
      type: "item.started",
      sessionId: "child",
      turnId: "turn",
      item: { type: "agent_message", itemId: "answer" },
      createdAt: at,
    })
    stream.emitTransient({
      type: "assistant.delta",
      sessionId: "child",
      turnId: "turn",
      itemId: "answer",
      delta: "Initial output",
      streamId: "stream_1",
      offset: 0,
      createdAt: at,
    })
  })
  expect(screen.getByText("Initial output")).toBeDefined()
  Object.defineProperty(viewport, "scrollHeight", {
    value: 1300,
    configurable: true,
  })
  act(() => {
    for (const resize of resizeObservers) resize()
  })
  expect(viewport.scrollTop).toBe(1300)
  fireEvent.wheel(viewport, { deltaY: -100 })
  viewport.scrollTop = 200
  fireEvent.scroll(viewport)
  act(() =>
    stream.emitTransient({
      type: "assistant.delta",
      streamId: "stream_1",
      offset: 14,
      sessionId: "child",
      turnId: "turn",
      itemId: "answer",
      delta: " New output",
      createdAt: at,
    }),
  )
  expect(screen.getByText("Initial output New output")).toBeDefined()
  Object.defineProperty(viewport, "scrollHeight", {
    value: 1600,
    configurable: true,
  })
  act(() => {
    for (const resize of resizeObservers) resize()
  })
  expect(viewport.scrollTop).toBe(200)
  expect(
    screen.getByRole("button", { name: "Jump to latest child output" }),
  ).toBeDefined()
})

it.each<{ outcome: TurnOutcome; label: string; message: string }>([
  {
    outcome: { status: "failed", error: { message: "Provider unavailable" } },
    label: "Failed",
    message: "Provider unavailable",
  },
  {
    outcome: { status: "cancelled", reason: "Stopped by parent" },
    label: "Cancelled",
    message: "Stopped by parent",
  },
])("shows $label outside collapsed activity", ({ outcome, label, message }) => {
  mount()
  act(() => {
    start()
    emit({ type: "turn.completed", data: { turnId: "turn", outcome } })
  })
  expect(screen.getByText(label)).toBeDefined()
  expect(screen.getByText(new RegExp(message))).toBeDefined()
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
