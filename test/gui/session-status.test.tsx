// @vitest-environment happy-dom
import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
} from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SessionItems } from "../../src/gui/components/sidebar-sessions.tsx"
import { useSessionRead } from "../../src/gui/hooks/use-session-read.ts"
import { useEngineStore } from "../../src/gui/store/engine-store.ts"
import {
  useSessionStore,
  useSidebarStore,
  useUiOverlayStore,
} from "../../src/gui/store/renderer-stores.ts"
import {
  applyClientStateNotification,
  getClientState,
  listClientStateByPrefix,
} from "../../src/gui/store/client-state-store.ts"
import {
  sessionReadKey,
  useSessionReadStore,
} from "../../src/gui/store/session-read-store.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import type {
  ApiSessionDetail,
  ApiSessionSummary,
} from "../../src/protocol/application.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"

const summary: ApiSessionSummary = {
  id: "session_status",
  rolloutId: "rollout_status",
  conversationId: "session_status",
  title: "Review changes",
  seq: 20,
  createdAt: "2026-11-12T00:00:00Z",
  updatedAt: "2026-11-12T00:00:00Z",
  status: "idle",
  latestCompletionSeq: 12,
}
const detail: ApiSessionDetail = {
  ...summary,
  pendingInputs: [],
  pendingPermissions: [],
  counts: {
    inputs: 1,
    pendingInputs: 0,
    turns: 1,
    items: 2,
    permissions: 0,
    tools: 0,
  },
}

beforeEach(() => {
  localStorage.clear()
  useSessionStore.setState(createInitialSessionState())
  useSessionStore.setState((state) => ({
    execution: { ...state.execution, lastSeq: 20 },
  }))
  useEngineStore.setState({ engineId: undefined })
  useSessionReadStore.setState({ readSeqs: {} })
  vi.spyOn(document, "hasFocus").mockReturnValue(true)
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("sidebar session status", () => {
  it("keeps new completions unread after history replacement under the same session id", () => {
    const apiBase = "http://server-a"
    useSessionReadStore
      .getState()
      .markRead(apiBase, summary.id, summary.rolloutId, 99)
    setTestRendererState({
      apiBase,
      sessionsByProject: { "": { sessions: [summary] } },
    })
    render(<SessionItems />)
    expect(screen.queryByRole("status", { name: "Unread result" })).toBeNull()
    act(() =>
      useSidebarStore.setState({
        sessionsByProject: {
          "": {
            sessions: [
              {
                ...summary,
                rolloutId: "rollout_reverted",
                seq: 5,
                latestCompletionSeq: 4,
              },
            ],
          },
        },
      }),
    )
    expect(screen.getByRole("status", { name: "Unread result" })).toBeDefined()
    act(() =>
      useSessionReadStore
        .getState()
        .markRead(apiBase, summary.id, "rollout_reverted", 4),
    )
    expect(screen.queryByRole("status", { name: "Unread result" })).toBeNull()
    expect(useSessionReadStore.getState().readSeqs).toEqual({
      [sessionReadKey(apiBase, summary.id, summary.rolloutId)]: 99,
      [sessionReadKey(apiBase, summary.id, "rollout_reverted")]: 4,
    })
  })

  it("shows a child's running, failed and unread results on its parent row", () => {
    const side = {
      id: "attached",
      rolloutId: "attached-rollout",
      running: false,
      updatedAt: summary.updatedAt,
      latestCompletionSeq: 8,
    }
    const apiBase = useSessionStore.getState().apiBase
    const update = (
      patch: Partial<typeof side> & { lastTurnStatus?: "failed" },
    ) =>
      useSidebarStore.setState({
        sessionsByProject: {
          "": {
            sessions: [
              {
                ...summary,
                latestCompletionSeq: 0,
                sideChats: [{ ...side, ...patch }],
              },
            ],
          },
        },
      })
    update({ running: true })
    render(<SessionItems />)
    expect(screen.getByTitle("Working")).toBeDefined()
    act(() => update({ lastTurnStatus: "failed" }))
    expect(screen.getByRole("status", { name: "Failed" })).toBeDefined()
    act(() => update({}))
    expect(screen.getByRole("status", { name: "Unread result" })).toBeDefined()
    act(() =>
      useSessionReadStore
        .getState()
        .markRead(apiBase, side.id, side.rolloutId, 8),
    )
    expect(screen.queryByRole("status", { name: "Unread result" })).toBeNull()
  })

  it("shows five states in the title gutter and preserves unread beneath execution states", () => {
    const sessions: ApiSessionSummary[] = [
      {
        ...summary,
        id: "working",
        title: "Working row",
        status: "working",
        active: true,
      },
      {
        ...summary,
        id: "waiting",
        title: "Waiting row",
        status: "waiting",
        active: true,
      },
      { ...summary, id: "failed", title: "Failed row", status: "failed" },
      { ...summary, id: "unread", title: "Unread row" },
      { ...summary, id: "idle", title: "Idle row", latestCompletionSeq: 0 },
    ]
    useSidebarStore.setState({ sessionsByProject: { "": { sessions } } })
    render(<SessionItems />)

    for (const session of sessions)
      expect(
        screen.getByRole("button", {
          name: session.title ?? "Untitled session",
        }),
      ).toBeDefined()
    expect(screen.getByRole("status", { name: "Working" })).toBeDefined()
    expect(
      screen.getByRole("status", { name: "Waiting for you" }),
    ).toBeDefined()
    expect(screen.getByRole("status", { name: "Failed" })).toBeDefined()
    expect(screen.getByRole("status", { name: "Unread result" })).toBeDefined()
    const idle = screen.getByRole("button", { name: "Idle row" })
    expect(idle.querySelector('[data-status="idle"]')).not.toBeNull()
    act(() => {
      useSidebarStore.setState({
        sessionsByProject: {
          "": {
            sessions: sessions.map((session) => ({
              ...session,
              status: "idle",
              active: false,
            })),
          },
        },
      })
    })
    expect(
      screen.getAllByRole("status", { name: "Unread result" }),
    ).toHaveLength(4)
  })

  it("shows the pin icon in the left gutter only while a pinned session is idle", () => {
    const pinned: ApiSessionSummary = {
      ...summary,
      id: "pinned_row",
      title: "Pinned task",
      sectionId: "pinned",
      latestCompletionSeq: 0,
    }
    useSidebarStore.setState({ sessionsByProject: { "": { sessions: [pinned] } } })
    render(<SessionItems />)

    const button = screen.getByRole("button", { name: "Pinned task" })
    const gutter = button.querySelector(".session-status")
    expect(gutter?.getAttribute("data-status")).toBe("idle")
    expect(gutter?.getAttribute("data-idle-fallback")).toBe("true")
    expect(gutter?.querySelector(".lucide-pin")).not.toBeNull()
    expect(button.querySelectorAll(".lucide-pin")).toHaveLength(1)

    act(() =>
      useSidebarStore.setState({
        sessionsByProject: {
          "": { sessions: [{ ...pinned, status: "working", active: true }] },
        },
      }),
    )
    expect(gutter?.getAttribute("data-status")).toBe("working")
    expect(gutter?.getAttribute("data-idle-fallback")).toBeNull()
    expect(gutter?.querySelector(".lucide-pin")).toBeNull()
    expect(screen.getByRole("status", { name: "Working" })).toBeDefined()
  })

  it("clears only the acknowledged session result, preserves watermarks across apiBase port changes, and reveals later completions", () => {
    setTestRendererState({
      apiBase: "http://127.0.0.1:4141",
      sessionsByProject: { "": { sessions: [summary] } },
    })
    const { rerender } = render(<SessionItems />)
    expect(screen.getByRole("status", { name: "Unread result" })).toBeDefined()
    act(() =>
      useSessionReadStore
        .getState()
        .markRead("http://127.0.0.1:4141", summary.id, summary.rolloutId, 12),
    )
    expect(screen.queryByRole("status", { name: "Unread result" })).toBeNull()
    act(() => {
      useSessionStore.setState({ apiBase: "http://127.0.0.1:59999" })
    })
    rerender(<SessionItems />)
    expect(screen.queryByRole("status", { name: "Unread result" })).toBeNull()
    act(() =>
      useSidebarStore.setState({
        sessionsByProject: {
          "": { sessions: [{ ...summary, latestCompletionSeq: 21 }] },
        },
      }),
    )
    expect(screen.getByRole("status", { name: "Unread result" })).toBeDefined()
    act(() =>
      useSessionReadStore
        .getState()
        .markRead("http://127.0.0.1:59999", summary.id, summary.rolloutId, 4),
    )
    expect(useSessionReadStore.getState().readSeqs).toEqual({
      [sessionReadKey("http://127.0.0.1:4141", summary.id, summary.rolloutId)]:
        12,
    })
  })
})

describe("session read acknowledgement", () => {
  it("preserves another tab's persisted reads when a stale tab reads a different session", () => {
    const markRead = useSessionReadStore.getState().markRead
    markRead("http://server-a", "session_a", "rollout_session_a", 12)
    const firstKey = Object.keys(listClientStateByPrefix("sessionReadSeq:"))[0]
    if (firstKey === undefined) throw new Error("Missing persisted read")
    useSessionReadStore.setState({ readSeqs: {} })
    markRead("http://server-a", "session_b", "rollout_session_b", 25)
    expect(
      Object.keys(listClientStateByPrefix("sessionReadSeq:")),
    ).toHaveLength(2)
    expect(getClientState(`sessionReadSeq:${firstKey}`)).toBe("12")
    useSessionReadStore.getState().syncFromStorage()
    expect(useSessionReadStore.getState().readSeqs).toEqual({
      [sessionReadKey("http://server-a", "session_a", "rollout_session_a")]: 12,
      [sessionReadKey("http://server-a", "session_b", "rollout_session_b")]: 25,
    })
  })

  it("keeps a newer persisted watermark when a stale tab acknowledges an older result", () => {
    const markRead = useSessionReadStore.getState().markRead
    markRead("http://server-a", summary.id, summary.rolloutId, 20)
    useSessionReadStore.setState({ readSeqs: {} })
    markRead("http://server-a", summary.id, summary.rolloutId, 4)
    useSessionReadStore.setState({ readSeqs: {} })
    useSessionReadStore.getState().syncFromStorage()
    expect(Object.values(useSessionReadStore.getState().readSeqs)).toEqual([20])
  })

  it("updates unread indicators across tabs and repairs a concurrent older write", () => {
    const apiBase = useSessionStore.getState().apiBase
    const readKey = sessionReadKey(apiBase, summary.id, summary.rolloutId)
    const storageKey = `sessionReadSeq:${readKey}`
    useSessionReadStore.setState({ readSeqs: {} })
    useSidebarStore.setState({
      sessionsByProject: { "": { sessions: [summary] } },
    })
    render(<SessionItems />)
    renderHook(() => useSessionRead())
    expect(screen.getByRole("status", { name: "Unread result" })).toBeDefined()
    act(() =>
      applyClientStateNotification({ changed: { [storageKey]: "12" } }, apiBase),
    )
    expect(screen.queryByRole("status", { name: "Unread result" })).toBeNull()
    act(() => {
      applyClientStateNotification({ changed: { [storageKey]: "4" } }, apiBase)
      useSessionReadStore.getState().markRead(apiBase, summary.id, summary.rolloutId, 12)
    })
    expect(getClientState(storageKey)).toBe("12")
    expect(screen.queryByRole("status", { name: "Unread result" })).toBeNull()
  })

  it("does not acknowledge a completion until its transcript has replayed", () => {
    useSessionStore.setState((state) => ({
      selection: { sessionId: detail.id },
      selectedSession: detail,
      execution: { ...state.execution, lastSeq: 5 },
    }))
    renderHook(() => useSessionRead())
    expect(useSessionReadStore.getState().readSeqs).toEqual({})
    act(() =>
      useSessionStore.setState((state) => ({
        execution: { ...state.execution, lastSeq: 12 },
      })),
    )
    expect(Object.values(useSessionReadStore.getState().readSeqs)).toEqual([12])
  })

  it("waits for hydration and a focused, visible conversation", () => {
    useSessionStore.setState({
      selection: { sessionId: detail.id },
      selectedSession: detail,
      hydratingSessionId: detail.id,
    })
    renderHook(() => useSessionRead())
    expect(useSessionReadStore.getState().readSeqs).toEqual({})
    act(() =>
      setTestRendererState({
        hydratingSessionId: undefined,
        settingsSection: "general",
      }),
    )
    expect(useSessionReadStore.getState().readSeqs).toEqual({})
    vi.mocked(document.hasFocus).mockReturnValue(false)
    act(() => useUiOverlayStore.setState({ settingsSection: undefined }))
    expect(useSessionReadStore.getState().readSeqs).toEqual({})
    vi.mocked(document.hasFocus).mockReturnValue(true)
    act(() => window.dispatchEvent(new Event("focus")))
    expect(Object.values(useSessionReadStore.getState().readSeqs)).toEqual([12])
  })

  it("keeps results unread while an external engine or a background tab is visible", () => {
    useSessionStore.setState({
      selection: { sessionId: detail.id },
      selectedSession: detail,
    })
    useEngineStore.setState({ engineId: "external" })
    renderHook(() => useSessionRead())
    expect(useSessionReadStore.getState().readSeqs).toEqual({})
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
    act(() => useEngineStore.setState({ engineId: undefined }))
    expect(useSessionReadStore.getState().readSeqs).toEqual({})
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
    act(() => document.dispatchEvent(new Event("visibilitychange")))
    expect(Object.values(useSessionReadStore.getState().readSeqs)).toEqual([12])
  })
})
