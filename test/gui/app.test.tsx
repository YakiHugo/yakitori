// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { SidebarChange } from "../../src/protocol/sidebar.ts"
import { UNCONFIRMED_INPUT_NOTICE } from "../../src/gui/input-recovery-memory.ts"
import { useNoticeStore } from "../../src/gui/store/notice-store.ts"
import { usePreferencesStore } from "../../src/gui/store/preferences-store.ts"
import { App } from "../../src/gui/app.tsx"
import {
  createExecutionViewState,
  reduceExecutionView,
} from "../../src/gui/execution-view.ts"
import {
  useProvidersStore,
  useSessionStore,
  useUiOverlayStore,
} from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import { sessionListKey } from "../../src/gui/store/sidebar-store.ts"
import { createEventEnvelope, EventType } from "../../src/kernel/events.ts"
import type { AppSessionEventEnvelope } from "../../src/protocol/events.ts"
import type { ApiSessionDetail } from "../../src/server/protocol.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"
import { inputParts } from "./input-fixtures.ts"

const sessionId = "session_1"

beforeEach(() => {
  useSessionStore.setState(createInitialSessionState())
  useNoticeStore.getState().reset()
})

afterEach(() => {
  cleanup()
})

describe("app shell", () => {
  it("interrupts the main turn with Escape without changing its draft, and does nothing when idle", async () => {
    const cancelTurn = vi.fn(async (_turnId: string) => {})
    useSessionStore.setState({
      selection: { sessionId },
      selectedSession: sessionDetail(),
      execution: { ...createExecutionViewState(), activeTurnId: "turn_esc" },
      promptDraft: inputParts("keep this draft"),
      cancelTurn,
    })
    render(<App />)
    const editor = screen.getByRole("textbox", { name: "Message the Mate" })
    await act(async () =>
      fireEvent.keyDown(editor, { key: "Escape", keyCode: 27 }),
    )
    await waitFor(() =>
      expect(cancelTurn).toHaveBeenCalledExactlyOnceWith("turn_esc"),
    )
    expect(editor.textContent).toBe("keep this draft")
    act(() =>
      useSessionStore.setState({ execution: createExecutionViewState() }),
    )
    await act(async () =>
      fireEvent.keyDown(editor, { key: "Escape", keyCode: 27 }),
    )
    expect(cancelTurn).toHaveBeenCalledOnce()
  })

  it("keeps the selected conversation title in the window toolbar", () => {
    useSessionStore.setState({
      selection: { sessionId },
      selectedSession: sessionDetail(),
    })
    render(<App />)
    const toolbar = screen
      .getByRole("navigation", { name: "History and sidebar" })
      .closest("header")
    if (!toolbar) throw new Error("Expected the window toolbar")
    expect(
      within(toolbar).getByRole("heading", { name: "Session" }),
    ).toBeDefined()
    expect(
      within(screen.getByRole("main")).queryByRole("heading", {
        name: "Session",
      }),
    ).toBeNull()
    act(() =>
      useSessionStore.setState({
        selectedSession: sessionDetail({ title: "Renamed task" }),
      }),
    )
    expect(
      within(toolbar).getByRole("heading", { name: "Renamed task" }),
    ).toBeDefined()
    act(() => useUiOverlayStore.getState().openSettings())
    expect(
      within(toolbar).queryByRole("heading", { name: "Renamed task" }),
    ).toBeNull()
    expect(
      within(toolbar).queryByRole("button", { name: /workspace/ }),
    ).toBeNull()
  })

  it("makes session telemetry available from the conversation header", async () => {
    const user = userEvent.setup()
    render(<App />)
    expect(screen.queryByLabelText("Session telemetry")).toBeNull()
    act(() =>
      useSessionStore.setState({
        selection: { sessionId },
        selectedSession: sessionDetail(),
      }),
    )
    expect(screen.queryByLabelText("Session telemetry")).toBeNull()
    await user.click(screen.getByRole("button", { name: "Session context" }))
    const summary = screen.getByLabelText("Session telemetry")
    expect(summary.textContent).toContain("Avg TTFT")
    expect(summary.textContent).toContain("Tokens")
    expect(summary.textContent).toContain("Cache hit")
    expect(summary.textContent).toContain("TPS")
    await user.click(summary)
    expect(
      screen.getByRole("region", { name: "Session metrics" }),
    ).toBeDefined()
  })

  it("renders an alert with the store error message", () => {
    setTestRendererState({
      message: "Could not open event stream.",
      // The pinned sidebar group auto-loads on mount, and starting that task
      // clears the transient message; seed the list as already loaded.
      sessionsByProject: {
        [sessionListKey(undefined, { sectionId: "pinned" })]: { sessions: [] },
      },
    })
    render(<App />)

    expect(screen.getByRole("alert").textContent).toBe(
      "Could not open event stream.",
    )
  })

  it("translates a pending delivery reminder without confusing server errors with recovery state", () => {
    const previous = usePreferencesStore.getState().language
    try {
      render(<App />)
      act(() => {
        usePreferencesStore.setState({ language: "en" })
        useSessionStore.setState({
          selection: { sessionId },
          message: UNCONFIRMED_INPUT_NOTICE,
        })
      })
      const reminder =
        "Delivery is unconfirmed. The message hasn’t been resent."
      expect(screen.getByText(reminder)).toBeDefined()
      act(() => usePreferencesStore.setState({ language: "zh-CN" }))
      expect(
        screen.getByText("暂时无法确认消息是否送达，未自动重发。"),
      ).toBeDefined()
      fireEvent.click(screen.getByRole("button", { name: "关闭提醒" }))
      expect(useSessionStore.getState().message).toBeUndefined()
      expect(
        screen.queryByText("暂时无法确认消息是否送达，未自动重发。"),
      ).toBeNull()
      act(() => useSessionStore.setState({ message: reminder }))
      expect(screen.getByText(reminder)).toBeDefined()
      expect(screen.queryByRole("button", { name: "关闭提醒" })).toBeNull()
    } finally {
      act(() => usePreferencesStore.setState({ language: previous }))
    }
  })

  it("keeps model catalog failures visible while unrelated tasks clear their messages", () => {
    setTestRendererState({
      providersError: "The model catalog is unavailable.",
      message: "Another task failed.",
      sessionsByProject: {
        [sessionListKey(undefined, { sectionId: "pinned" })]: { sessions: [] },
      },
    })
    render(<App />)
    expect(screen.getByText("Another task failed.")).toBeDefined()
    expect(screen.getByText("The model catalog is unavailable.")).toBeDefined()
    act(() => useSessionStore.setState({ message: "" }))
    expect(screen.queryByText("Another task failed.")).toBeNull()
    expect(screen.getByText("The model catalog is unavailable.")).toBeDefined()
    act(() => useProvidersStore.setState({ providersError: undefined }))
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("dismisses a global provider error by fingerprint and clears session errors on navigation", () => {
    setTestRendererState({
      providersError: "The model catalog is unavailable.",
      message: "Transient runtime warning",
      messageKind: "warning",
      sessionsByProject: {
        [sessionListKey(undefined, { sectionId: "pinned" })]: { sessions: [] },
      },
    })
    render(<App />)
    const catalogAlert = screen
      .getByText("The model catalog is unavailable.")
      .closest('[role="alert"]') as HTMLElement
    fireEvent.click(within(catalogAlert).getByRole("button", { name: "Dismiss" }))
    expect(screen.queryByText("The model catalog is unavailable.")).toBeNull()

    // A new, distinct global error still surfaces.
    act(() =>
      useProvidersStore.setState({ providersError: "Credentials expired." }),
    )
    expect(screen.getByText("Credentials expired.")).toBeDefined()

    // Switching away from the session clears session-scoped messages.
    expect(screen.getByText("Transient runtime warning")).toBeDefined()
    act(() => useSessionStore.getState().clearSessionSelection())
    expect(screen.queryByText("Transient runtime warning")).toBeNull()
  })

  it("auto-dismisses transient corner notices and deduplicates repeated keys", () => {
    vi.useFakeTimers()
    try {
      render(<App />)
      act(() => {
        useNoticeStore.getState().push({
          message: "Could not open PDF.",
          tone: "error",
          key: "open-pdf:1",
          autoDismissMs: 4000,
        })
        useNoticeStore.getState().push({
          message: "Could not open PDF.",
          tone: "error",
          key: "open-pdf:1",
          autoDismissMs: 4000,
        })
      })
      expect(screen.getAllByText("Could not open PDF.")).toHaveLength(1)
      act(() => vi.advanceTimersByTime(4000))
      expect(screen.queryByText("Could not open PDF.")).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps archived session actions unavailable until replay completes", () => {
    useSessionStore.setState({
      selection: { sessionId },
      selectedSession: sessionDetail({ archived: true }),
      hydratingSessionId: sessionId,
    })
    render(<App />)
    expect(
      screen.queryByRole("button", { name: "Restore conversation" }),
    ).toBeNull()
    act(() => useSessionStore.setState({ hydratingSessionId: undefined }))
    expect(
      screen.getByRole("button", { name: "Restore conversation" }),
    ).toBeDefined()
  })

  it("restores an archived session via the composer restore button", async () => {
    const user = userEvent.setup()
    const changeSidebar = vi.fn((_change: SidebarChange) =>
      Promise.resolve(true),
    )
    setTestRendererState({
      selection: { sessionId },
      selectedSession: sessionDetail({ archived: true }),
      changeSidebar,
    })
    render(<App />)

    await user.click(
      screen.getByRole("button", { name: "Restore conversation" }),
    )

    expect(changeSidebar).toHaveBeenCalledWith({
      type: "session",
      sessionId,
      archived: false,
    })
  })

  it("keeps the interrupt action available for an archived active turn", async () => {
    const user = userEvent.setup()
    const cancelTurn = vi.fn((_turnId: string) => Promise.resolve())
    useSessionStore.setState({
      selection: { sessionId },
      selectedSession: sessionDetail({
        archived: true,
        activeTurnId: "turn_1",
      }),
      execution: seedExecution([
        createEventEnvelope({
          sessionId,
          seq: 1,
          event: {
            type: EventType.TurnStarted,
            data: { turnId: "turn_1", inputId: "input_1" },
          },
        }),
      ]),
      cancelTurn,
    })
    render(<App />)

    await user.click(screen.getByRole("button", { name: "Interrupt" }))

    expect(cancelTurn).toHaveBeenCalledWith("turn_1")
    expect(
      screen.getByRole("button", { name: "Restore conversation" }),
    ).toBeDefined()
  })

  it("opens the parent session from the fork chip", async () => {
    const user = userEvent.setup()
    const selectSession = vi.fn((_selectedId: string) => Promise.resolve())
    useSessionStore.setState({
      selection: { sessionId },
      selectedSession: sessionDetail({ parentSessionId: "session_parent" }),
      selectSession,
    })
    render(<App />)

    await user.click(
      screen.getByRole("button", { name: "Open parent session" }),
    )

    expect(selectSession).toHaveBeenCalledWith("session_parent")
  })

  it("lists queued follow-ups without the removed activity status bar", () => {
    useSessionStore.setState({
      selection: { sessionId },
      selectedSession: sessionDetail({ activeTurnId: "turn_1" }),
      queuedItems: [
        {
          id: "input_2",
          sessionId,
          input: {
            submissionId: "request_2",
            content: inputFixture(inputParts("queued follow-up")),
          },
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      execution: seedExecution([
        createEventEnvelope({
          sessionId,
          seq: 1,
          event: {
            type: EventType.TurnStarted,
            data: { turnId: "turn_1", inputId: "input_1" },
          },
        }),
      ]),
    })
    render(<App />)

    const cancel = screen.getByRole("button", { name: "Cancel queued input" })
    const row = cancel.closest("div")
    if (row === null) throw new Error("Expected the queued input row")
    expect(within(row).getByText("queued follow-up")).toBeDefined()
    expect(within(row).getByText("queued")).toBeDefined()
    // The old status bar's activity label and elapsed time are gone.
    expect(screen.queryByText("Reasoning")).toBeNull()
    expect(screen.queryByText(/· 0s/)).toBeNull()
  })
})

function sessionDetail(
  overrides: Partial<ApiSessionDetail> = {},
): ApiSessionDetail {
  return {
    id: sessionId,
    rolloutId: `rollout_${sessionId}`,
    conversationId: "conversation_1",
    projectId: "project_1",
    title: "Session",
    createdAt: "2026-09-12T00:00:00Z",
    updatedAt: "2026-09-12T00:00:00Z",
    seq: 1,
    pendingInputs: [],
    pendingPermissions: [],
    counts: {
      turns: 1,
      inputs: 1,
      tools: 0,
      pendingInputs: 0,
      items: 0,
      permissions: 0,
    },
    ...overrides,
  }
}

function seedExecution(events: AppSessionEventEnvelope[]) {
  return events.reduce(
    (current, event) =>
      reduceExecutionView(current, {
        type: "durable",
        event,
      }),
    createExecutionViewState(),
  )
}
