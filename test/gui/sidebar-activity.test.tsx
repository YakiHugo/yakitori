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
  activityTimeBucket,
  buildActivitySections,
  defaultActivityOptions,
} from "../../src/gui/lib/sidebar-activity.ts"
import { useEngineStore } from "../../src/gui/store/engine-store.ts"
import {
  useSessionStore,
  useSidebarStore,
} from "../../src/gui/store/renderer-stores.ts"
import {
  hasUnreadReply,
  useSessionReadStore,
} from "../../src/gui/store/session-read-store.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import { createInitialSidebarState } from "../../src/gui/store/sidebar-store.ts"
import type { WorkbenchExternalSession } from "../../src/protocol/workbench.ts"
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
  useSessionReadStore.setState({ readSeqs: {} })
  useSessionStore.setState(createInitialSessionState())
  useSidebarStore.setState(createInitialSidebarState())
  useEngineStore.setState({
    engineId: undefined,
    sessionId: undefined,
    engines: [],
    deletingSessionIds: new Set(),
  })
})

afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe("sidebar activity grouping logic", () => {
  it("ranks Priority by urgency and groups idle sessions into local calendar buckets", () => {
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
      previousPriority: new Map(),
      readSeqs: {},
      apiBase: "http://127.0.0.1:4173",
      options: defaultActivityOptions,
      now,
      locale: "zh-CN",
      t: translators["zh-CN"],
    })

    expect(result.priority.map((s) => s.id)).toEqual([
      "waiting",
      "failed",
      "unread",
      "working",
      "ext_bg",
    ])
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
    ])
    expect(result.readPriorityIds.size).toBe(0)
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
  it("shows attention indicator when OFF, toggles Activity View, and persists across reloads", async () => {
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
    const toggle = screen.getByRole("button", {
      name: "View activity, needs attention",
    })
    expect(toggle.getAttribute("aria-pressed")).toBe("false")
    expect(toggle.getAttribute("data-attention")).toBe("true")

    await user.click(toggle)

    const activeToggle = screen.getByRole("button", {
      name: "Turn off activity view",
    })
    expect(activeToggle.getAttribute("aria-pressed")).toBe("true")
    expect(localStorage.getItem("yakitori.sidebarActivityView")).toBe("true")
    expect(screen.queryByText("Projects")).toBeNull()
    expect(loadSessions).toHaveBeenCalledWith(undefined)
    expect(screen.getByText("Unread project session")).toBeDefined()

    await user.click(activeToggle)
    expect(localStorage.getItem("yakitori.sidebarActivityView")).toBe("false")
    expect(screen.getByText("Projects")).toBeDefined()
  })

  it("keeps read chats sticky in Priority until Remove read chats from Priority sweeps them into date buckets", async () => {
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
          .markRead(
            useSessionStore.getState().apiBase,
            "s_unread",
            "rollout_s_unread",
            4,
          )
      }
    })
    useSessionStore.setState({ selectSession })
    useSidebarStore.setState({
      activityView: true,
      sessionsByProject: {
        "": {
          sessions: [
            nativeSession("s_unread", "Unread from yesterday", {
              updatedAt: yesterday,
              latestCompletionSeq: 4,
            }),
            nativeSession("s_other", "Idle today", {
              updatedAt: now.toISOString(),
            }),
          ],
        },
      },
    })
    const user = userEvent.setup()
    render(<App />)

    // Before reading, Remove read chats from Priority button is not shown.
    expect(
      screen.queryByRole("button", { name: "Remove read chats from Priority" }),
    ).toBeNull()
    const prioritySection = screen.getByRole("region", { name: "Priority" })
    expect(
      within(prioritySection).getByRole("button", {
        name: "Unread from yesterday",
      }),
    ).toBeDefined()

    // Clicking marks it read; it stays in Priority and reveals Remove read chats from Priority.
    await user.click(
      within(prioritySection).getByRole("button", {
        name: "Unread from yesterday",
      }),
    )
    expect(
      within(screen.getByRole("region", { name: "Priority" })).getByRole(
        "button",
        { name: "Unread from yesterday" },
      ),
    ).toBeDefined()
    const clearButton = screen.getByRole("button", {
      name: "Remove read chats from Priority",
    })

    // Switching to another chat still keeps it in Priority until explicitly cleared.
    await user.click(screen.getByRole("button", { name: "Idle today" }))
    expect(
      within(screen.getByRole("region", { name: "Priority" })).getByRole(
        "button",
        { name: "Unread from yesterday" },
      ),
    ).toBeDefined()

    // Clicking Remove read chats from Priority sweeps it into Yesterday and shows empty Priority note.
    await user.click(clearButton)
    expect(
      screen.queryByRole("button", { name: "Remove read chats from Priority" }),
    ).toBeNull()
    expect(
      within(screen.getByRole("region", { name: "Priority" })).getByText(
        "Nothing needs attention",
      ),
    ).toBeDefined()
    const yesterdaySection = screen.getByRole("region", { name: "Yesterday" })
    expect(
      within(yesterdaySection).getByRole("button", {
        name: "Unread from yesterday",
      }),
    ).toBeDefined()
  })

  it("marks all unread Priority chats and side chats as read via options menu and Shift+Escape", async () => {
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
      },
    })
    const user = userEvent.setup()
    render(<App />)

    await user.click(
      screen.getByRole("button", { name: "Activity view options" }),
    )
    await user.click(screen.getByRole("menuitem", { name: "Mark all as read" }))

    // Both chats stay in Priority as read until Remove read chats from Priority is clicked.
    const clearButton = screen.getByRole("button", {
      name: "Remove read chats from Priority",
    })
    await user.click(clearButton)
    expect(screen.getByText("Nothing needs attention")).toBeDefined()

    // New unread reply arrives; Shift+Escape clears its unread state.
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
        },
      })
    })
    expect(
      within(screen.getByRole("region", { name: "Priority" })).getByText(
        "Main unread",
      ),
    ).toBeDefined()
    expect(
      screen.queryByRole("button", { name: "Remove read chats from Priority" }),
    ).toBeNull()

    fireEvent.keyDown(window, { key: "Escape", shiftKey: true })
    expect(
      screen.getByRole("button", { name: "Remove read chats from Priority" }),
    ).toBeDefined()
  })

  it("confirms only original priority chats that still belong to the saved project", async () => {
    localStorage.setItem(
      "yakitori.sidebarActivityOptions",
      JSON.stringify({ projectId: "a", showPinned: true }),
    )
    const a = nativeSession("a1", "Archive me", {
      projectId: "a",
      latestCompletionSeq: 2,
    })
    const pinned = nativeSession("a2", "Pinned during confirmation", {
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
        "": { sessions: [a, pinned, b] },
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
    expect(screen.getByText("Archive 2 priority chats?")).toBeDefined()

    const arrived = nativeSession("a3", "New arrival", {
      projectId: "a",
      status: "waiting",
    })
    act(() =>
      useSidebarStore.setState({
        projects: [project("a", "alpha"), project("b", "beta")],
        sessionsByProject: {
          "": { sessions: [arrived, a, { ...pinned, sectionId: "pinned" }, b] },
          "sidebar:section:pinned": {
            sessions: [{ ...pinned, sectionId: "pinned" }],
          },
        },
      }),
    )
    const dialog = within(screen.getByRole("dialog"))
    expect(dialog.getByText("Archive 1 priority chats?")).toBeDefined()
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
      sessionsByProject: { "": { sessions: [waiting, done] } },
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

  it("clears only visible read chats and keeps other projects' priority across defaults and view switches", async () => {
    const a = nativeSession("a1", "Alpha reply", {
      projectId: "a",
      latestCompletionSeq: 3,
    })
    const b = nativeSession("b1", "Beta reply", {
      projectId: "b",
      latestCompletionSeq: 5,
    })
    localStorage.setItem(
      "yakitori.sidebarActivityOptions",
      JSON.stringify({ projectId: "a" }),
    )
    useSidebarStore.setState({
      activityView: true,
      projects: [project("a", "alpha"), project("b", "beta")],
      sessionsByProject: {
        "": { sessions: [a, b] },
        a: { sessions: [a] },
        b: { sessions: [b] },
        "sidebar:section:pinned": { sessions: [] },
      },
    })
    const user = userEvent.setup()
    render(<App />)
    act(() =>
      useSessionReadStore
        .getState()
        .markManyRead(useSessionStore.getState().apiBase, [
          { sessionId: "a1", rolloutId: "rollout_a1", completionSeq: 3 },
          { sessionId: "b1", rolloutId: "rollout_b1", completionSeq: 5 },
        ]),
    )
    await user.click(
      screen.getByRole("button", { name: "Remove read chats from Priority" }),
    )
    await user.click(
      screen.getByRole("button", { name: "Activity view options" }),
    )
    await user.click(screen.getByRole("menuitem", { name: "Restore defaults" }))
    await user.click(
      screen.getByRole("button", { name: "Turn off activity view" }),
    )
    await user.click(screen.getByRole("button", { name: "Activity view" }))
    const priority = within(screen.getByRole("region", { name: "Priority" }))
    expect(priority.getByText("Beta reply")).toBeDefined()
    expect(priority.queryByText("Alpha reply")).toBeNull()
    expect(screen.getByText("Alpha reply")).toBeDefined()
  })

  it("marks filtered pinned and off-page replies together and leaves the timeline at its current page", async () => {
    localStorage.setItem(
      "yakitori.sidebarActivityOptions",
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
    ) => hasUnreadReply(useSessionReadStore.getState().readSeqs, apiBase, s)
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
    localStorage.setItem(
      "yakitori.sidebarActivityOptions",
      JSON.stringify({ showPinned: true }),
    )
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
    expect(region.getByText("Older pinned chat")).toBeDefined()
    expect(
      region.getByRole("button", { name: "Show more pinned chats" }),
    ).toBeDefined()
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull()
    fireEvent.keyDown(window, { key: "Escape", shiftKey: true })
    await waitFor(() =>
      expect(
        hasUnreadReply(
          useSessionReadStore.getState().readSeqs,
          apiBase,
          pinned,
        ),
      ).toBe(false),
    )
  })

  it("toggles Priority section and Pinned section, archives priority chats, and paginates", async () => {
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
    useSidebarStore.setState({
      activityView: true,
      projects: [project("p1", "alpha"), project("p2", "beta")],
      sessionsByProject: {
        "": {
          nextCursor: "cursor_2",
          sessions: [
            nativeSession("s_pinned", "Pinned chat", {
              projectId: "p1",
              sectionId: "pinned",
              updatedAt: now,
              latestCompletionSeq: 2,
            }),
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
          sessions: [
            nativeSession("s_pinned", "Pinned chat", {
              projectId: "p1",
              sectionId: "pinned",
              updatedAt: now,
              latestCompletionSeq: 2,
            }),
          ],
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

    // Toggle Pinned on in Activity view options.
    await user.click(
      screen.getByRole("button", { name: "Activity view options" }),
    )
    await user.click(screen.getByRole("menuitemradio", { name: "Pinned" }))

    const pinnedRegion = screen.getByRole("region", { name: "Pinned" })
    expect(within(pinnedRegion).getByText("Pinned chat")).toBeDefined()
    // Pinned chat is not duplicated in Priority.
    expect(
      within(screen.getByRole("region", { name: "Priority" })).queryByText(
        "Pinned chat",
      ),
    ).toBeNull()

    // Archive priority chats opens confirmation dialog and archives only Priority items.
    await user.click(
      screen.getByRole("button", { name: "Activity view options" }),
    )
    await user.click(screen.getByRole("menuitem", { name: "Archive chats" }))
    expect(screen.getByText("Archive 1 priority chats?")).toBeDefined()
    expect(screen.getByText("Recent chats won't be archived.")).toBeDefined()
    await user.click(screen.getByRole("button", { name: "Archive" }))
    expect(changeSidebar).toHaveBeenCalledWith(
      { type: "session", sessionId: "s_alpha", archived: true },
      expect.objectContaining({ id: "s_alpha" }),
    )

    // Hide Priority section moves controls to the Pinned header.
    await user.click(
      screen.getByRole("button", { name: "Activity view options" }),
    )
    await user.click(
      screen.getByRole("menuitemradio", { name: "Priority section" }),
    )
    expect(screen.queryByRole("region", { name: "Priority" })).toBeNull()
    expect(
      within(screen.getByRole("region", { name: "Pinned" })).getByRole(
        "button",
        { name: "Activity view options" },
      ),
    ).toBeDefined()

    // Restore defaults restores Priority section and hides Pinned.
    await user.click(
      screen.getByRole("button", { name: "Activity view options" }),
    )
    await user.click(screen.getByRole("menuitem", { name: "Restore defaults" }))
    expect(screen.getByRole("region", { name: "Priority" })).toBeDefined()
    expect(screen.queryByRole("region", { name: "Pinned" })).toBeNull()

    // Show more appends the next page.
    await user.click(screen.getByRole("button", { name: "Show more" }))
    expect(loadSessions).toHaveBeenCalledWith(undefined, { append: true })
  })
})
