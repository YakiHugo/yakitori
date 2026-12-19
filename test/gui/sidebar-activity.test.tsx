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
import { App } from "../../src/gui/app.tsx"
import { translators } from "../../src/gui/i18n/messages.ts"
import {
  ApiRequestError,
  getAppRpcClient,
} from "../../src/gui/lib/rpc-client.ts"
import {
  ACTIVITY_OPTIONS_STATE_KEY,
  activityTimeBucket,
  buildActivitySections,
  defaultActivityOptions,
} from "../../src/gui/lib/sidebar-activity.ts"
import {
  getClientState,
  resetClientStateForTests,
  setClientState,
} from "../../src/gui/store/client-state-store.ts"
import { useEngineStore } from "../../src/gui/store/engine-store.ts"
import {
  useSessionStore,
  useSidebarStore,
} from "../../src/gui/store/renderer-stores.ts"
import {
  hasUnreadReply,
  sessionReadKey,
  useSessionReadStore,
} from "../../src/gui/store/session-read-store.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import { createInitialSidebarState } from "../../src/gui/store/sidebar-store.ts"
import type {
  WorkbenchExternalSession,
  WorkbenchSession,
} from "../../src/protocol/workbench.ts"
import type {
  ApiProject,
  ApiSessionSummary,
} from "../../src/server/protocol.ts"

function project(id: string, name: string): ApiProject {
  return {
    id,
    name,
    roots: [`/workspaces/${name}`],
    metadata: {},
    position: 0,
    pinned: false,
    createdAt: 0,
    updatedAt: 0,
  }
}

function nativeSession(
  id: string,
  title: string,
  overrides: Partial<ApiSessionSummary> = {},
): ApiSessionSummary {
  return {
    id,
    rolloutId: `rollout_${id}`,
    conversationId: id,
    seq: 1,
    createdAt: "2026-12-11T08:00:00+08:00",
    updatedAt: "2026-12-11T08:00:00+08:00",
    title,
    ...overrides,
  }
}

function externalSession(
  id: string,
  engineId: string,
  title: string,
  overrides: Partial<WorkbenchExternalSession> = {},
): WorkbenchExternalSession {
  return {
    id,
    engineId,
    workingDirectory: "/workspaces/yakitori",
    createdAt: "2026-12-11T08:00:00+08:00",
    updatedAt: "2026-12-11T08:00:00+08:00",
    title,
    ...overrides,
  }
}

beforeEach(() => {
  localStorage.clear()
  resetClientStateForTests()
  useSessionReadStore.setState({ readSeqs: {} })
  useSessionStore.setState(createInitialSessionState())
  useSidebarStore.setState(createInitialSidebarState())
  useEngineStore.setState({
    engineId: undefined,
    sessionId: undefined,
    engines: [],
  })
})

afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe("sidebar activity grouping logic", () => {
  it("separates Active and Needs attention and groups idle sessions into local calendar buckets", () => {
    const now = new Date(2026, 11, 11, 13, 0, 0) // Fri, Dec 11 2026 local
    const atLocal = (
      year: number,
      monthIndex: number,
      day: number,
      hour = 10,
    ) => new Date(year, monthIndex, day, hour, 0, 0).toISOString()

    const sessions = [
      nativeSession("idle_latest", "Latest idle", {
        updatedAt: atLocal(2026, 11, 11, 12),
      }),
      nativeSession("working", "Active turn", {
        active: true,
        status: "working",
        updatedAt: atLocal(2026, 11, 11, 11),
      }),
      nativeSession("unread", "Finished unread", {
        latestCompletionSeq: 5,
        updatedAt: atLocal(2026, 11, 10, 9),
      }),
      nativeSession("failed", "Failed run", {
        status: "failed",
        seq: 6,
        updatedAt: atLocal(2026, 11, 9, 9),
      }),
      nativeSession("waiting", "Needs approval", {
        status: "waiting",
        updatedAt: atLocal(2026, 11, 8, 9),
      }),
      externalSession("ext_bg", "codex", "External background", {
        activity: { status: "background", pendingApprovalCount: 0 },
        updatedAt: atLocal(2026, 11, 11, 12),
      }),
      nativeSession("today", "Today idle", {
        updatedAt: atLocal(2026, 11, 11, 9),
      }),
      nativeSession("yesterday", "Yesterday idle", {
        updatedAt: atLocal(2026, 11, 10, 15),
      }),
      nativeSession("monday", "Monday idle", {
        updatedAt: atLocal(2026, 11, 7, 15),
      }),
      nativeSession("prev30", "Two weeks ago", {
        updatedAt: atLocal(2026, 10, 25, 15),
      }),
      nativeSession("earlier_year", "Last year", {
        updatedAt: atLocal(2025, 10, 5, 15),
      }),
    ]

    const result = buildActivitySections({
      sessions,
      readSeqs: {},
      options: defaultActivityOptions,
      now,
      locale: "zh-CN",
      t: translators["zh-CN"],
    })

    expect(result.active.map((s) => s.id)).toEqual([
      "waiting",
      "working",
      "ext_bg",
    ])
    expect(result.attention.map((s) => s.id)).toEqual(["failed", "unread"])
    expect(result.groups.map((g) => g.label)).toEqual([
      "今天",
      "昨天",
      "星期一",
      "过去 30 天",
      "2025年11月",
    ])
    expect(result.groups[0]?.sessions.map((s) => s.id)).toEqual([
      "idle_latest",
      "today",
    ])
    expect(result.unreadAllEntries.map((entry) => entry.sessionId)).toEqual([
      "unread",
      "failed",
    ])
  })

  it("formats weekday and month buckets cleanly in English", () => {
    const now = new Date(2026, 11, 11, 13, 0, 0) // Fri Dec 11
    expect(
      activityTimeBucket(
        new Date(2026, 11, 7, 10, 0, 0).toISOString(),
        now,
        "en",
        translators.en,
      ).label,
    ).toBe("Monday")
    expect(
      activityTimeBucket(
        new Date(2026, 9, 10, 10, 0, 0).toISOString(),
        now,
        "en",
        translators.en,
      ).label,
    ).toBe("October")
  })
})

describe("sidebar Activity View UI", () => {
  it("keeps running chats in place across progress updates and prioritizes approvals and fresh runs", () => {
    const show = (...sessions: WorkbenchSession[]) => {
      act(() => {
        useSidebarStore.setState({
          activityView: true,
          sessionsByProject: {
            "": { sessions },
            "sidebar:section:pinned": { sessions: [] },
          },
        })
      })
    }
    const activeTitles = () =>
      within(screen.getByRole("region", { name: "Active" }))
        .getAllByRole("button", { name: /chat/ })
        .map((button) => button.getAttribute("aria-label"))

    const native = nativeSession("native", "Native chat", {
      status: "working",
      updatedAt: "2026-12-11T08:01:00+08:00",
    })
    const external = externalSession("external", "codex", "External chat", {
      activity: { status: "running", pendingApprovalCount: 0 },
    })
    show(external, native)
    render(<App />)
    expect(activeTitles()).toEqual(["Native chat", "External chat"])

    const progress = {
      ...external,
      title: "Renamed chat",
      updatedAt: "2026-12-11T08:02:00+08:00",
    }
    show(progress, native)
    expect(activeTitles()).toEqual(["Native chat", "Renamed chat"])
    act(() => {
      setClientState(
        ACTIVITY_OPTIONS_STATE_KEY,
        JSON.stringify({ engineId: "yakitori" }),
      )
    })
    expect(activeTitles()).toEqual(["Native chat"])
    act(() => {
      setClientState(ACTIVITY_OPTIONS_STATE_KEY, "{}")
    })
    expect(activeTitles()).toEqual(["Native chat", "Renamed chat"])

    const latest = { ...native, updatedAt: "2026-12-11T08:03:00+08:00" }
    show(latest, progress)
    expect(activeTitles()).toEqual(["Native chat", "Renamed chat"])

    show(latest, {
      ...progress,
      activity: { status: "waiting_approval", pendingApprovalCount: 1 },
    })
    expect(activeTitles()).toEqual(["Renamed chat", "Native chat"])

    show(latest, progress)
    expect(activeTitles()).toEqual(["Native chat", "Renamed chat"])
    show(latest, {
      ...progress,
      activity: { status: "idle", pendingApprovalCount: 0 },
    })
    expect(activeTitles()).toEqual(["Native chat"])
    show(latest, progress)
    expect(activeTitles()).toEqual(["Renamed chat", "Native chat"])
  })

  it("shows active indicator only when a session is active, toggles Activity View, and persists across reloads", async () => {
    const loadSessions = vi.fn(async () => true)
    useSidebarStore.setState({
      projects: [project("project_1", "yakitori")],
      sessionsByProject: {
        project_1: {
          sessions: [
            nativeSession("s1", "Unread project session", {
              projectId: "project_1",
              latestCompletionSeq: 3,
            }),
          ],
        },
      },
      loadSessions,
    })
    const user = userEvent.setup()
    render(<App />)

    expect(screen.getByText("Projects")).toBeDefined()
    // Unread-only sessions do not light up the active badge.
    const idleToggle = screen.getByRole("button", { name: "Activity view" })
    expect(idleToggle.getAttribute("aria-pressed")).toBe("false")
    expect(idleToggle.getAttribute("data-attention")).toBe("false")

    act(() => {
      useSidebarStore.setState({
        sessionsByProject: {
          project_1: {
            sessions: [
              nativeSession("s1", "Active project session", {
                projectId: "project_1",
                active: true,
                status: "working",
              }),
            ],
          },
        },
      })
    })
    const toggle = screen.getByRole("button", {
      name: "View activity, active sessions",
    })
    expect(toggle.getAttribute("aria-pressed")).toBe("false")
    expect(toggle.getAttribute("data-attention")).toBe("true")

    await user.click(toggle)

    const activeToggle = screen.getByRole("button", {
      name: "Turn off activity view",
    })
    expect(activeToggle.getAttribute("aria-pressed")).toBe("true")
    expect(getClientState("sidebarActivityView")).toBe("true")
    expect(screen.queryByText("Projects")).toBeNull()
    expect(loadSessions).toHaveBeenCalledWith(undefined)
    expect(screen.getByText("Active project session")).toBeDefined()

    await user.click(activeToggle)
    expect(getClientState("sidebarActivityView")).toBe("false")
    expect(screen.getByText("Projects")).toBeDefined()
  })

  it("clears unread and failed chats out of Needs attention as soon as they are viewed", async () => {
    const now = new Date()
    const yesterday = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - 1,
      12,
    ).toISOString()
    const selectSession = vi.fn(async (id: string) => {
      useSessionStore.setState({ selection: { sessionId: id } })
      if (id === "s_unread") {
        useSessionReadStore
          .getState()
          .markRead("s_unread", "rollout_s_unread", 4)
      }
      if (id === "s_failed") {
        useSessionReadStore
          .getState()
          .markRead("s_failed", "rollout_s_failed", 6)
      }
    })
    useSessionStore.setState({ selectSession })
    useSidebarStore.setState({
      activityView: true,
      sessionsByProject: {
        "": {
          sessions: [
            nativeSession("s_failed", "Failed yesterday", {
              updatedAt: yesterday,
              status: "failed",
              seq: 6,
            }),
            nativeSession("s_unread", "Unread from yesterday", {
              updatedAt: yesterday,
              latestCompletionSeq: 4,
            }),
            nativeSession("s_other", "Idle today", {
              updatedAt: now.toISOString(),
            }),
          ],
        },
        "sidebar:section:pinned": { sessions: [] },
      },
    })
    const user = userEvent.setup()
    render(<App />)

    const attentionSection = screen.getByRole("region", {
      name: "Needs attention",
    })
    expect(
      within(attentionSection).getByRole("button", {
        name: "Failed yesterday",
      }),
    ).toBeDefined()
    expect(
      within(attentionSection).getByRole("button", {
        name: "Unread from yesterday",
      }),
    ).toBeDefined()

    // Clicking the failed chat marks it seen and moves it into Yesterday immediately.
    await user.click(
      within(attentionSection).getByRole("button", {
        name: "Failed yesterday",
      }),
    )
    expect(
      within(
        screen.getByRole("region", { name: "Needs attention" }),
      ).queryByRole("button", { name: "Failed yesterday" }),
    ).toBeNull()
    expect(
      within(screen.getByRole("region", { name: "Yesterday" })).getByRole(
        "button",
        { name: "Failed yesterday" },
      ),
    ).toBeDefined()

    // Clicking the unread chat clears Needs attention completely and shows empty Active state.
    await user.click(
      within(screen.getByRole("region", { name: "Needs attention" })).getByRole(
        "button",
        { name: "Unread from yesterday" },
      ),
    )
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull()
    expect(
      within(screen.getByRole("region", { name: "Active" })).getByText(
        "No active sessions",
      ),
    ).toBeDefined()
    expect(
      within(screen.getByRole("region", { name: "Yesterday" })).getByRole(
        "button",
        { name: "Unread from yesterday" },
      ),
    ).toBeDefined()
  })

  it("marks unread replies, failed sessions, and side chats as read via options menu and Shift+Escape", async () => {
    const now = new Date().toISOString()
    useSidebarStore.setState({
      activityView: true,
      sessionsByProject: {
        "": {
          sessions: [
            nativeSession("s_main", "Main unread", {
              updatedAt: now,
              latestCompletionSeq: 9,
            }),
            nativeSession("s_failed", "Main failed", {
              updatedAt: now,
              status: "failed",
              seq: 5,
            }),
            nativeSession("s_side", "Side chat unread", {
              updatedAt: now,
              sideChats: [
                {
                  id: "side_1",
                  rolloutId: "rollout_side_1",
                  title: "Side",
                  running: false,
                  latestCompletionSeq: 3,
                  updatedAt: now,
                },
              ],
            }),
          ],
        },
        "sidebar:section:pinned": { sessions: [] },
      },
    })
    const user = userEvent.setup()
    render(<App />)

    await user.click(
      screen.getByRole("button", { name: "Activity view options" }),
    )
    await user.click(screen.getByRole("menuitem", { name: "Mark all as read" }))

    // All unread/failed chats leave Needs attention immediately.
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull()
    expect(screen.getByText("No active sessions")).toBeDefined()

    // New unread reply arrives; Shift+Escape clears it immediately.
    act(() => {
      useSidebarStore.setState({
        sessionsByProject: {
          "": {
            sessions: [
              nativeSession("s_main", "Main unread", {
                updatedAt: now,
                latestCompletionSeq: 12,
              }),
            ],
          },
          "sidebar:section:pinned": { sessions: [] },
        },
      })
    })
    expect(
      within(screen.getByRole("region", { name: "Needs attention" })).getByText(
        "Main unread",
      ),
    ).toBeDefined()

    fireEvent.keyDown(window, { key: "Escape", shiftKey: true })
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull()
    expect(screen.getByText("No active sessions")).toBeDefined()
  })

  it("confirms only original attention chats that still match the saved project", async () => {
    setClientState(
      ACTIVITY_OPTIONS_STATE_KEY,
      JSON.stringify({ projectId: "a", showPinned: true }),
    )
    const a = nativeSession("a1", "Archive me", {
      projectId: "a",
      latestCompletionSeq: 2,
    })
    const readCandidate = nativeSession("a2", "Read during confirmation", {
      projectId: "a",
      latestCompletionSeq: 2,
    })
    const b = nativeSession("b1", "Keep other project", {
      projectId: "b",
      latestCompletionSeq: 2,
    })
    useSidebarStore.setState({
      activityView: true,
      projects: [],
      sessionsByProject: {
        "": { sessions: [a, readCandidate, b] },
        "sidebar:section:pinned": { sessions: [] },
      },
    })
    const user = userEvent.setup()
    render(<App />)
    const activity = within(
      screen.getByRole("navigation", { name: "Sessions" }),
    )
    expect(activity.queryByText("Keep other project")).toBeNull()
    await user.click(
      activity.getByRole("button", { name: "Activity view options" }),
    )
    await user.click(screen.getByRole("menuitem", { name: "Archive chats" }))
    expect(screen.getByText("Archive 2 chats?")).toBeDefined()

    const arrived = nativeSession("a3", "New arrival", {
      projectId: "a",
      status: "waiting",
    })
    act(() => {
      useSessionReadStore
        .getState()
        .markRead(readCandidate.id, readCandidate.rolloutId, 2)
      useSidebarStore.setState({
        projects: [project("a", "alpha"), project("b", "beta")],
        sessionsByProject: {
          "": { sessions: [arrived, a, readCandidate, b] },
          "sidebar:section:pinned": { sessions: [] },
        },
      })
    })
    const dialog = within(screen.getByRole("dialog"))
    expect(dialog.getByText("Archive 1 chats?")).toBeDefined()
    const request = vi
      .spyOn(getAppRpcClient(useSessionStore.getState().apiBase), "request")
      .mockResolvedValueOnce({
        entries: { a1: { archived: true } },
        sections: [],
      })
    await user.click(dialog.getByRole("button", { name: "Archive" }))
    expect(
      request.mock.calls
        .filter(([method]) => method === "sidebar/update")
        .map(([, change]) => change),
    ).toEqual([{ type: "session", sessionId: "a1", archived: true }])
    expect(
      new Set(
        useSidebarStore
          .getState()
          .sessionsByProject[""]?.sessions.map((s) => s.id),
      ),
    ).toEqual(new Set(["a3", "a2", "b1"]))
  })

  it("keeps each archive failure visible after a later success and retries only failed chats", async () => {
    const waiting = nativeSession("waiting", "Needs input", {
      active: true,
      status: "waiting",
    })
    const done = nativeSession("done", "Finished", { latestCompletionSeq: 4 })
    useSidebarStore.setState({
      activityView: true,
      sessionsByProject: {
        "": { sessions: [waiting, done] },
        "sidebar:section:pinned": { sessions: [] },
      },
    })
    const user = userEvent.setup()
    render(<App />)
    await user.click(
      screen.getByRole("button", { name: "Activity view options" }),
    )
    await user.click(screen.getByRole("menuitem", { name: "Archive chats" }))
    const dialog = within(screen.getByRole("dialog"))
    const request = vi
      .spyOn(getAppRpcClient(useSessionStore.getState().apiBase), "request")
      .mockRejectedValueOnce(
        new ApiRequestError("Session has an active turn", "conflict"),
      )
      .mockResolvedValueOnce({
        entries: { done: { archived: true } },
        sections: [],
      })
    await user.click(dialog.getByRole("button", { name: "Archive" }))
    const alert = await dialog.findByRole("alert")
    expect(alert.textContent).toContain(
      "Needs input — Session has an active turn",
    )
    expect(alert.textContent).not.toContain("Finished")
    expect(useSidebarStore.getState().sidebar.entries).toEqual({
      done: { archived: true },
    })

    request.mockResolvedValueOnce({
      entries: { done: { archived: true }, waiting: { archived: true } },
      sections: [],
    })
    await user.click(dialog.getByRole("button", { name: "Retry" }))
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(
      request.mock.calls
        .filter(([method]) => method === "sidebar/update")
        .map(([, change]) => change),
    ).toEqual(
      ["waiting", "done", "waiting"].map((sessionId) => ({
        type: "session",
        sessionId,
        archived: true,
      })),
    )
    expect(useSidebarStore.getState().sessionsByProject[""]?.sessions).toEqual(
      [],
    )
  })

  it("marks filtered pinned and off-page replies together and leaves the timeline at its current page", async () => {
    setClientState(
      ACTIVITY_OPTIONS_STATE_KEY,
      JSON.stringify({ projectId: "a", showPinned: true }),
    )
    const pin = nativeSession("pin", "Pinned unread", {
      projectId: "a",
      sectionId: "pinned",
      latestCompletionSeq: 2,
    })
    const other = nativeSession("other", "Outside filter", {
      projectId: "b",
      latestCompletionSeq: 7,
    })
    const side = {
      id: "side",
      rolloutId: "side-rollout",
      title: "Side result",
      running: false,
      latestCompletionSeq: 11,
      updatedAt: pin.updatedAt,
    }
    const tail = nativeSession("tail", "Older page", {
      projectId: "a",
      latestCompletionSeq: 8,
      sideChats: [side],
    })
    useSidebarStore.setState({
      activityView: true,
      projects: [project("a", "alpha"), project("b", "beta")],
      sessionsByProject: {
        "": { sessions: [other], nextCursor: "next" },
        "sidebar:section:pinned": { sessions: [pin] },
      },
    })
    const user = userEvent.setup()
    render(<App />)
    const apiBase = useSessionStore.getState().apiBase
    const unread = (
      s: Pick<ApiSessionSummary, "id" | "rolloutId" | "latestCompletionSeq">,
    ) => hasUnreadReply(useSessionReadStore.getState().readSeqs, s)
    const request = vi
      .spyOn(getAppRpcClient(apiBase), "request")
      .mockResolvedValueOnce({ sessions: [tail], nextCursor: "last" })
      .mockRejectedValueOnce(new ApiRequestError("Could not fetch last page"))
    fireEvent.keyDown(window, { key: "Escape", shiftKey: true })
    expect(await screen.findByText("Could not fetch last page")).toBeDefined()
    expect(unread(pin)).toBe(true)
    expect(unread(tail)).toBe(true)

    request
      .mockResolvedValueOnce({ sessions: [tail], nextCursor: "last" })
      .mockResolvedValueOnce({ sessions: [other] })
    await user.click(
      screen.getByRole("button", { name: "Activity view options" }),
    )
    await user.click(screen.getByRole("menuitem", { name: "Mark all as read" }))
    expect(unread(pin)).toBe(false)
    expect(unread(tail)).toBe(false)
    expect(unread(side)).toBe(false)
    expect(unread(other)).toBe(true)
    expect(screen.queryByText("Older page")).toBeNull()
    expect(screen.queryByText("Could not fetch last page")).toBeNull()
    expect(useSidebarStore.getState().sessionsByProject[""]?.nextCursor).toBe(
      "next",
    )
  })

  it("retries a pinned cursor independently and allows marking read with just a pinned unread chat", async () => {
    const pinned = nativeSession("more", "Older pinned chat", {
      sectionId: "pinned",
      latestCompletionSeq: 4,
    })
    useSidebarStore.setState({
      activityView: true,
      sessionsByProject: {
        "": { sessions: [] },
        "sidebar:section:pinned": {
          sessions: [],
          nextCursor: "more-pins",
          error: "Pins page failed",
        },
      },
    })
    const user = userEvent.setup()
    render(<App />)
    const region = within(screen.getByRole("region", { name: "Pinned" }))
    expect(region.getByRole("alert").textContent).toBe("Pins page failed")
    const apiBase = useSessionStore.getState().apiBase
    const request = vi
      .spyOn(getAppRpcClient(apiBase), "request")
      .mockResolvedValueOnce({ sessions: [pinned], nextCursor: "final-pins" })
    await user.click(region.getByRole("button", { name: "Retry" }))
    expect(request).toHaveBeenCalledWith(
      "workbench/list",
      expect.objectContaining({ sectionId: "pinned", cursor: "more-pins" }),
    )
    expect(
      within(screen.getByRole("region", { name: "Needs attention" })).getByText(
        "Older pinned chat",
      ),
    ).toBeDefined()
    expect(
      region.getByRole("button", { name: "Show more pinned chats" }),
    ).toBeDefined()
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull()
    fireEvent.keyDown(window, { key: "Escape", shiftKey: true })
    await waitFor(() =>
      expect(
        hasUnreadReply(useSessionReadStore.getState().readSeqs, pinned),
      ).toBe(false),
    )
    expect(region.getByText("Older pinned chat")).toBeDefined()
  })

  it("shows Active, Needs attention, and Pinned by default, toggles them, archives attention chats, and paginates", async () => {
    const now = new Date().toISOString()
    const loadSessions = vi.fn(async () => true)
    const changeSidebar = vi.fn(async () => true)
    useEngineStore.setState({
      engines: [
        {
          id: "codex",
          label: "Codex",
          available: true,
          kind: "acp",
          capabilities: {
            resume: true,
            load: true,
            list: true,
            fork: false,
            steer: false,
            queue: false,
            subagents: false,
          },
        },
      ],
    })
    const pinnedIdle = nativeSession("s_pinned", "Pinned chat", {
      projectId: "p1",
      sectionId: "pinned",
      updatedAt: now,
    })
    useSidebarStore.setState({
      activityView: true,
      projects: [project("p1", "alpha"), project("p2", "beta")],
      sessionsByProject: {
        "": {
          nextCursor: "cursor_2",
          sessions: [
            pinnedIdle,
            nativeSession("s_alpha", "Alpha unread", {
              projectId: "p1",
              updatedAt: now,
              latestCompletionSeq: 2,
            }),
            externalSession("s_beta", "codex", "Beta external", {
              projectId: "p2",
              updatedAt: now,
            }),
          ],
        },
        "sidebar:section:pinned": {
          sessions: [pinnedIdle],
        },
      },
      loadSessions,
      changeSidebar,
    })
    const user = userEvent.setup()
    render(<App />)

    const sidebarNav = screen.getByRole("navigation", { name: "Sessions" })
    expect(within(sidebarNav).getAllByText("alpha").length).toBeGreaterThan(0)
    expect(within(sidebarNav).getByText("beta")).toBeDefined()

    // Pinned section is shown by default when pinned chats exist.
    const pinnedRegion = screen.getByRole("region", { name: "Pinned" })
    expect(within(pinnedRegion).getByText("Pinned chat")).toBeDefined()
    expect(
      within(
        screen.getByRole("region", { name: "Needs attention" }),
      ).queryByText("Pinned chat"),
    ).toBeNull()

    // Archive chats opens confirmation dialog and archives Needs attention items.
    await user.click(
      screen.getByRole("button", { name: "Activity view options" }),
    )
    await user.click(screen.getByRole("menuitem", { name: "Archive chats" }))
    expect(screen.getByText("Archive 1 chats?")).toBeDefined()
    expect(screen.getByText("Recent chats won't be archived.")).toBeDefined()
    await user.click(screen.getByRole("button", { name: "Archive" }))
    expect(changeSidebar).toHaveBeenCalledWith(
      { type: "session", sessionId: "s_alpha", archived: true },
      expect.objectContaining({ id: "s_alpha" }),
    )

    // Hide Active section moves controls to the Pinned header.
    await user.click(
      screen.getByRole("button", { name: "Activity view options" }),
    )
    await user.click(screen.getByRole("menuitemradio", { name: "Active" }))
    expect(screen.queryByRole("region", { name: "Active" })).toBeNull()
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull()
    expect(
      within(screen.getByRole("region", { name: "Pinned" })).getByRole(
        "button",
        { name: "Activity view options" },
      ),
    ).toBeDefined()

    // Hide Pinned too, then Restore defaults brings both back.
    await user.click(
      screen.getByRole("button", { name: "Activity view options" }),
    )
    await user.click(screen.getByRole("menuitemradio", { name: "Pinned" }))
    expect(screen.queryByRole("region", { name: "Pinned" })).toBeNull()

    await user.click(
      screen.getByRole("button", { name: "Activity view options" }),
    )
    await user.click(screen.getByRole("menuitem", { name: "Restore defaults" }))
    expect(
      screen.getByRole("region", { name: "Needs attention" }),
    ).toBeDefined()
    expect(screen.getByRole("region", { name: "Pinned" })).toBeDefined()

    // Show more appends the next page.
    await user.click(screen.getByRole("button", { name: "Show more" }))
    expect(loadSessions).toHaveBeenCalledWith(undefined, { append: true })
  })

  it("clears failed status indicator on a viewed session via read watermark", async () => {
    const failed = nativeSession("s_err", "Failed task", {
      status: "failed",
      seq: 8,
    })
    useSidebarStore.setState({
      activityView: true,
      sessionsByProject: {
        "": { sessions: [failed] },
        "sidebar:section:pinned": { sessions: [] },
      },
    })
    render(<App />)
    expect(screen.getByRole("status", { name: "Failed" })).toBeDefined()

    act(() => {
      useSessionReadStore.setState({
        readSeqs: {
          [sessionReadKey(failed.id, failed.rolloutId)]: 8,
        },
      })
    })
    expect(screen.queryByRole("status", { name: "Failed" })).toBeNull()
  })
})
