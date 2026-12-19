// @vitest-environment happy-dom
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { App } from "../../src/gui/app.tsx"
import {
  defaultPreferences,
  usePreferencesStore,
} from "../../src/gui/store/preferences-store.ts"
import {
  useProvidersStore,
  useSessionStore,
  useSidebarStore,
} from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import type {
  ApiProject,
  ApiSessionSummary,
  ApiSubscriptionSummary,
} from "../../src/server/protocol.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"
import { inputParts } from "./input-fixtures.ts"

function project(
  id: string,
  name: string,
  input: { readonly roots?: readonly string[]; readonly pinned?: boolean } = {},
): ApiProject {
  return {
    id,
    name,
    roots: input.roots ?? [`/workspaces/${name}`],
    metadata: {},
    position: 0,
    pinned: input.pinned ?? false,
    createdAt: 0,
    updatedAt: 0,
  }
}

function session(id: string, title: string): ApiSessionSummary {
  return {
    id,
    rolloutId: `rollout_${id}`,
    conversationId: id,
    seq: 1,
    createdAt: "2026-09-12T00:00:00Z",
    updatedAt: "2026-09-12T00:00:00Z",
    title,
  }
}

beforeEach(() => {
  window.localStorage.clear()
  useSessionStore.setState(createInitialSessionState())
})

afterEach(() => {
  cleanup()
  usePreferencesStore.setState(defaultPreferences)
})

describe("sidebar", () => {
  it("shows sessions under expanded projects and hides collapsed ones", () => {
    useSidebarStore.setState({
      projects: [project("project_1", "yakitori"), project("project_2", "bbq")],
      currentProject: "project_1",
      collapsedProjects: { project_2: true },
      sessionsByProject: {
        project_1: { sessions: [session("session_1", "fix the thing")] },
        project_2: { sessions: [session("session_2", "hidden work")] },
      },
    })
    render(<App />)

    expect(screen.getByRole("button", { name: "yakitori" })).toBeDefined()
    expect(screen.getByText("fix the thing")).toBeDefined()
    expect(screen.getByRole("button", { name: "bbq" })).toBeDefined()
    expect(screen.queryByText("hidden work")).toBeNull()
  })

  it("requests the initial global, pinned and custom section pages when only selected rows are cached", () => {
    const loadSessions = vi.fn()
    useSidebarStore.setState({
      sidebar: { sections: [{ id: "work", name: "Work" }], entries: {} },
      sessionsByProject: {
        "": {
          initialPagePending: true,
          sessions: [session("global", "Global conversation")],
        },
        "sidebar:section:pinned": {
          initialPagePending: true,
          sessions: [
            { ...session("pin", "Pinned conversation"), sectionId: "pinned" },
          ],
        },
        "sidebar:section:work": {
          initialPagePending: true,
          sessions: [
            { ...session("work", "Grouped conversation"), sectionId: "work" },
          ],
        },
      },
      loadSessions,
    })
    render(<App />)

    expect(loadSessions).toHaveBeenCalledWith(undefined)
    expect(loadSessions).toHaveBeenCalledWith(undefined, {
      sectionId: "pinned",
    })
    expect(loadSessions).toHaveBeenCalledWith(undefined, { sectionId: "work" })
  })

  it("surfaces a project-list load failure with a retry action", async () => {
    const loadProjects = vi.fn(async () => {})
    useSidebarStore.setState({
      projects: [project("project_1", "yakitori")],
      projectsError: "Could not load projects.",
      loadProjects,
    })
    render(<App />)

    expect(screen.getByText("Could not load projects.")).toBeDefined()
    // The last good list stays visible behind the error note.
    expect(screen.getByRole("button", { name: "yakitori" })).toBeDefined()
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "Retry" }))
    expect(loadProjects).toHaveBeenCalledOnce()
  })

  it("opens a local draft without creating a server session", async () => {
    const createSession = vi.fn(async () => undefined)
    useSessionStore.setState({
      selection: { sessionId: "session_previous" },
      promptDraft: inputParts("Keep the previous conversation draft"),
      createSession,
    })
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByLabelText("New session"))

    expect(createSession).not.toHaveBeenCalled()
    expect(
      screen.getByRole("button", { name: "New session project" }),
    ).toHaveProperty("disabled", false)
    expect(useSessionStore.getState().selection.sessionId).toBeUndefined()
    expect(
      screen.getByRole("textbox", { name: "Message the Mate" }).textContent,
    ).toBe("")
    expect(
      useSessionStore.getState().sessionDrafts.session_previous?.content?.text,
    ).toBe("Keep the previous conversation draft")
  })

  it("shows current subscription states without restarting an in-flight refresh", async () => {
    const loadSubscriptions = vi.fn().mockResolvedValue(undefined)
    const subscriptions = [
      {
        provider: "codex",
        displayName: "Codex",
        availability: "available",
        credentialKind: "oauth",
        plan: "pro",
        usage: {
          status: "available",
          buckets: [
            {
              name: "Codex · 5-hour limit",
              usedPercent: 42,
              resetsAt: Date.now() + 3_600_000,
            },
          ],
        },
      },
      {
        provider: "grok",
        displayName: "Grok",
        availability: "available",
        credentialKind: "oauth",
        usage: { status: "unavailable" },
      },
      {
        provider: "kimi-code",
        displayName: "Kimi",
        availability: "requires_login",
        usage: { status: "unavailable" },
      },
    ] as const satisfies readonly ApiSubscriptionSummary[]
    useProvidersStore.setState({
      subscriptionTargets: {
        providerIds: ["codex", "grok", "kimi-code"],
        engineIds: [],
      },
      usageByTarget: {
        "account:codex": {
          subscription: subscriptions[0],
          loading: false,
          updatedAt: Date.now(),
        },
        "account:grok": {
          subscription: subscriptions[1],
          loading: true,
          updatedAt: Date.now(),
        },
        "account:kimi-code": {
          subscription: subscriptions[2],
          loading: false,
          updatedAt: Date.now(),
        },
      },
      loadSubscriptions,
    })
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole("button", { name: "Settings" }))
    await user.click(screen.getByRole("button", { name: "Subscriptions" }))

    expect(
      screen.getByRole("region", { name: "Subscription settings" }),
    ).toBeDefined()
    expect(screen.getByText("Pro plan")).toBeDefined()
    expect(screen.getByText("58% remaining")).toBeDefined()
    expect(
      screen.getByRole("progressbar", {
        name: "Codex · 5-hour limit: 58% remaining",
      }),
    ).toBeDefined()
    expect(
      screen.getByText(
        "This provider does not currently expose subscription limits here.",
      ),
    ).toBeDefined()
    expect(
      screen.getByText(
        "Sign in or configure this provider to view its subscription status.",
      ),
    ).toBeDefined()
    const codexCard = screen
      .getByRole("heading", { name: "Codex" })
      .closest("section")
    const grokCard = screen
      .getByRole("heading", { name: "Grok" })
      .closest("section")
    expect(codexCard?.getAttribute("aria-busy")).toBe("false")
    expect(grokCard?.getAttribute("aria-busy")).toBe("true")
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull()
    expect(loadSubscriptions).not.toHaveBeenCalled()
  })

  it("opens local usage analytics separately from subscription limits", async () => {
    const loadUsage = vi.fn().mockResolvedValue(undefined)
    useProvidersStore.setState({ loadUsage })
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getByRole("button", { name: "Settings" }))
    await user.click(screen.getByRole("button", { name: "Usage" }))
    expect(
      screen.getByRole("region", { name: "Usage dashboard" }),
    ).toBeDefined()
    expect(
      screen.queryByRole("region", { name: "Subscription settings" }),
    ).toBeNull()
    expect(loadUsage).toHaveBeenCalledOnce()
  })

  it("does not present an API key connection as a subscription account", async () => {
    const loadSubscriptions = vi.fn().mockResolvedValue(undefined)
    const kimi: ApiSubscriptionSummary = {
      provider: "kimi-code",
      displayName: "Kimi",
      availability: "available",
      credentialKind: "api_key",
      usage: { status: "unavailable", reason: "not_supported" },
    }
    useProvidersStore.setState({
      subscriptionTargets: {
        providerIds: ["codex", "grok", "kimi-code"],
        engineIds: [],
      },
      usageByTarget: {
        "account:codex": { loading: false },
        "account:grok": { loading: false },
        "account:kimi-code": { subscription: kimi, loading: false },
      },
      loadSubscriptions,
    })
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole("button", { name: "Settings" }))
    await user.click(screen.getByRole("button", { name: "Subscriptions" }))

    const kimiCard = screen
      .getByRole("heading", { name: "Kimi" })
      .closest("section") as HTMLElement
    expect(within(kimiCard).getByText("API key connection")).toBeDefined()
    expect(
      within(kimiCard).getByText(
        "Balance and usage reporting is not supported for this connection.",
      ),
    ).toBeDefined()
  })

  it("confirms before deleting a session", async () => {
    const deleteSession = vi.fn().mockResolvedValue(undefined)
    setTestRendererState({
      projects: [project("project_1", "yakitori")],
      currentProject: "project_1",
      sessionsByProject: {
        project_1: { sessions: [session("session_1", "fix the thing")] },
      },
      deleteSession,
    })
    const user = userEvent.setup()
    render(<App />)

    await user.pointer({
      target: screen.getByRole("button", { name: "fix the thing" }),
      keys: "[MouseRight]",
    })
    await user.click(
      screen.getByRole("menuitem", { name: "Delete conversation" }),
    )
    expect(deleteSession).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Confirm" }))

    expect(deleteSession).toHaveBeenCalledWith("session_1", {
      sideChatIds: [],
      runningIds: [],
    })
  })

  it("skips confirmation only for idle, draft-free conversations without children", async () => {
    const deleteSession = vi.fn()
    const changeSidebar = vi.fn()
    setTestRendererState({
      projects: [project("project_1", "yakitori")],
      currentProject: "project_1",
      sessionsByProject: {
        project_1: {
          sessions: [
            session("idle", "Idle"),
            { ...session("working", "Working"), active: true },
            {
              ...session("family", "Family"),
              sideChats: [
                {
                  id: "side",
                  running: false,
                  rolloutId: "r",
                  updatedAt: "now",
                },
              ],
            },
            session("draft", "Draft"),
          ],
        },
      },
      deleteSession,
      changeSidebar,
    })
    useSessionStore.setState({
      sessionDrafts: { draft: { content: inputParts("unsent"), excerpts: [] } },
    })
    const user = userEvent.setup()
    render(<App />)
    act(() =>
      usePreferencesStore.setState({
        confirmDelete: false,
        confirmArchive: true,
      }),
    )
    async function choose(name: string, action: string) {
      await user.pointer({
        target: screen.getByRole("button", { name }),
        keys: "[MouseRight]",
      })
      await user.click(screen.getByRole("menuitem", { name: action }))
      await waitFor(() =>
        expect(screen.queryByRole("menuitem", { name: action })).toBeNull(),
      )
    }
    await choose("Idle", "Delete conversation")
    expect(deleteSession).toHaveBeenCalledWith("idle", {
      sideChatIds: [],
      runningIds: [],
    })
    for (const name of ["Working", "Family", "Draft"]) {
      await choose(name, "Delete conversation")
      await user.click(screen.getByRole("button", { name: "Cancel" }))
    }
    expect(deleteSession).toHaveBeenCalledTimes(1)
    await choose("Idle", "Archive conversation")
    expect(changeSidebar).not.toHaveBeenCalled()
    await user.click(
      screen.getByRole("button", { name: "Archive conversation" }),
    )
    expect(changeSidebar).toHaveBeenCalledWith({
      type: "session",
      sessionId: "idle",
      archived: true,
    })
  })

  it("offers Show more only when the project session list has another page", async () => {
    const loadSessions = vi.fn()
    useSidebarStore.setState({
      projects: [project("project_1", "yakitori")],
      currentProject: "project_1",
      sessionsByProject: {
        project_1: { sessions: [session("session_1", "fix the thing")] },
      },
      loadSessions,
    })
    const user = userEvent.setup()
    render(<App />)

    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull()

    act(() => {
      useSidebarStore.setState({
        sessionsByProject: {
          project_1: {
            sessions: [session("session_1", "fix the thing")],
            nextCursor: "cursor-1",
          },
        },
      })
    })
    await user.click(screen.getByRole("button", { name: "Show more" }))

    expect(loadSessions).toHaveBeenCalledWith("project_1", { append: true })
  })

  it("selecting a conversation selects it in the store", async () => {
    const summary = session("session_1", "fix the thing")
    const selectSession = vi.fn()
    setTestRendererState({
      projects: [project("project_1", "yakitori")],
      currentProject: "project_1",
      sessionsByProject: { project_1: { sessions: [summary] } },
      selectSession,
    })
    const user = userEvent.setup()
    render(<App />)

    await user.click(screen.getByRole("button", { name: "fix the thing" }))

    expect(selectSession).toHaveBeenCalledWith("session_1", summary)
  })

  it("expanding a project lazily loads its session list", async () => {
    const loadSessions = vi.fn()
    // Earlier tests replace toggleProject with a bare spy and the store keeps
    // mocked actions across resets, so restore the real toggle behavior here.
    const toggleProject = vi.fn(async (projectId: string) => {
      const collapsedProjects = {
        ...useSidebarStore.getState().collapsedProjects,
      }
      if (collapsedProjects[projectId] === true)
        delete collapsedProjects[projectId]
      else collapsedProjects[projectId] = true
      useSidebarStore.setState({ collapsedProjects })
    })
    useSidebarStore.setState({
      projects: [project("project_1", "yakitori")],
      currentProject: "project_1",
      collapsedProjects: { project_1: true },
      sessionsByProject: {
        "sidebar:section:pinned": { sessions: [] },
        project_1: {
          initialPagePending: true,
          sessions: [session("seed", "Selected conversation")],
        },
      },
      loadSessions,
      toggleProject,
    })
    const user = userEvent.setup()
    render(<App />)

    expect(loadSessions).not.toHaveBeenCalled()

    await user.click(screen.getByRole("button", { name: "yakitori" }))
    expect(loadSessions).toHaveBeenCalledWith("project_1")

    loadSessions.mockClear()
    act(() => {
      useSidebarStore.setState({
        sessionsByProject: {
          project_1: { sessions: [session("session_1", "fix the thing")] },
          "sidebar:section:pinned": { sessions: [] },
        },
      })
    })
    await user.click(screen.getByRole("button", { name: "yakitori" }))
    await user.click(screen.getByRole("button", { name: "yakitori" }))

    expect(loadSessions).not.toHaveBeenCalled()
  })

  it("archives a conversation from its row menu", async () => {
    const changeSidebar = vi.fn().mockResolvedValue(true)
    useSidebarStore.setState({
      projects: [project("project_1", "yakitori")],
      currentProject: "project_1",
      sessionsByProject: {
        project_1: { sessions: [session("session_1", "fix the thing")] },
      },
      changeSidebar,
    })
    const user = userEvent.setup()
    render(<App />)

    await user.pointer({
      target: screen.getByRole("button", { name: "fix the thing" }),
      keys: "[MouseRight]",
    })
    await user.click(
      screen.getByRole("menuitem", { name: "Archive conversation" }),
    )

    expect(changeSidebar).toHaveBeenCalledWith({
      type: "session",
      sessionId: "session_1",
      archived: true,
    })
  })

  it("pins a project from its row menu", async () => {
    const toggleProjectPinned = vi.fn()
    useSidebarStore.setState({
      projects: [project("project_1", "yakitori")],
      currentProject: "project_1",
      toggleProjectPinned,
    })
    const user = userEvent.setup()
    render(<App />)

    await user.click(
      screen.getByRole("button", { name: "Project actions for yakitori" }),
    )
    await user.click(screen.getByRole("menuitem", { name: /Pin/ }))

    expect(toggleProjectPinned).toHaveBeenCalledWith("project_1")
  })

  it("saves a renamed project from the edit dialog", async () => {
    const updateProject = vi.fn().mockResolvedValue(true)
    useSidebarStore.setState({
      projects: [project("project_1", "yakitori")],
      currentProject: "project_1",
      updateProject,
    })
    const user = userEvent.setup()
    render(<App />)

    await user.click(
      screen.getByRole("button", { name: "Project actions for yakitori" }),
    )
    await user.click(screen.getByRole("menuitem", { name: "Edit project" }))
    const nameInput = screen.getByRole("textbox", { name: "Project name" })
    await user.clear(nameInput)
    await user.type(nameInput, "renamed")
    await user.click(screen.getByRole("button", { name: "Save" }))

    expect(updateProject).toHaveBeenCalledWith("project_1", {
      name: "renamed",
    })
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("saves edited source folders from the edit dialog", async () => {
    const updateProject = vi.fn().mockResolvedValue(true)
    useSidebarStore.setState({
      projects: [
        project("project_1", "yakitori", {
          roots: ["/workspaces/yakitori", "/workspaces/extra"],
        }),
      ],
      currentProject: "project_1",
      updateProject,
    })
    const user = userEvent.setup()
    render(<App />)

    await user.click(
      screen.getByRole("button", { name: "Project actions for yakitori" }),
    )
    await user.click(screen.getByRole("menuitem", { name: "Edit project" }))
    await user.click(
      screen.getByRole("button", {
        name: "Remove folder /workspaces/extra",
      }),
    )
    await user.click(screen.getByRole("button", { name: "Save" }))

    expect(updateProject).toHaveBeenCalledWith("project_1", {
      roots: ["/workspaces/yakitori"],
    })
  })

  it("removes a project after confirmation", async () => {
    const removeProject = vi.fn().mockResolvedValue(true)
    useSidebarStore.setState({
      projects: [project("project_1", "yakitori")],
      currentProject: "project_1",
      removeProject,
    })
    const user = userEvent.setup()
    render(<App />)

    await user.click(
      screen.getByRole("button", { name: "Project actions for yakitori" }),
    )
    await user.click(screen.getByRole("menuitem", { name: "Edit project" }))
    await user.click(screen.getByRole("button", { name: "Remove project" }))
    expect(removeProject).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Confirm" }))

    expect(removeProject).toHaveBeenCalledWith("project_1")
  })
})

it("reveals older project conversations without refetching already loaded rows", async () => {
  const loadSessions = vi.fn()
  useSidebarStore.setState({
    projects: [project("project_1", "yakitori")],
    currentProject: "project_1",
    sessionsByProject: {
      project_1: {
        sessions: Array.from({ length: 8 }, (_, index) =>
          session(`session_${index}`, `Conversation ${index + 1}`),
        ),
      },
      "sidebar:section:pinned": { sessions: [] },
    },
    loadSessions,
  })
  const user = userEvent.setup()
  render(<App />)
  expect(screen.getByRole("button", { name: "Conversation 5" })).toBeDefined()
  expect(screen.queryByRole("button", { name: "Conversation 6" })).toBeNull()
  await user.click(screen.getByRole("button", { name: "Show more" }))
  expect(screen.getByRole("button", { name: "Conversation 8" })).toBeDefined()
  expect(loadSessions).not.toHaveBeenCalled()
})

it("moves a conversation through a keyboard-accessible section submenu", async () => {
  const changeSidebar = vi.fn().mockResolvedValue(true)
  useSidebarStore.setState({
    projects: [project("project_1", "yakitori")],
    currentProject: "project_1",
    sidebar: { sections: [{ id: "section_work", name: "Work" }], entries: {} },
    sessionsByProject: {
      project_1: { sessions: [session("session_1", "My conversation")] },
      "sidebar:section:pinned": { sessions: [] },
      "sidebar:section:section_work": { sessions: [] },
    },
    changeSidebar,
  })
  const user = userEvent.setup()
  render(<App />)
  await user.pointer({
    target: screen.getByRole("button", { name: "My conversation" }),
    keys: "[MouseRight]",
  })
  screen.getByRole("menuitem", { name: "Move to section" }).focus()
  await user.keyboard("{ArrowRight}")
  expect(document.activeElement).toBe(
    screen.getByRole("menuitemradio", { name: "Projects / All sessions" }),
  )
  await user.keyboard("{ArrowLeft}")
  expect(document.activeElement).toBe(
    screen.getByRole("menuitem", { name: "Move to section" }),
  )
  await user.keyboard("{ArrowRight}{End}{Enter}")
  expect(changeSidebar).toHaveBeenCalledExactlyOnceWith({
    type: "session",
    sessionId: "session_1",
    sectionId: "section_work",
  })
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("keeps the folder path visible when adding a project fails and allows retry", async () => {
  const addProject = vi.fn().mockImplementation(async () => {
    useSessionStore.setState({ message: "This folder does not exist." })
    return undefined
  })
  useSidebarStore.setState({ addProject })
  const user = userEvent.setup()
  render(<App />)
  await user.click(screen.getByRole("button", { name: "Add project" }))
  await user.type(
    screen.getByRole("textbox", { name: "Project name" }),
    "My project",
  )
  const path = screen.getByRole("textbox", { name: "Project path" })
  const dialog = within(screen.getByRole("dialog", { name: "Create project" }))
  await user.type(path, "/missing-project")
  await user.click(dialog.getByRole("button", { name: "Create project" }))
  expect((path as HTMLInputElement).value).toBe("/missing-project")
  expect(screen.getByRole("dialog", { name: "Create project" })).toBeDefined()
  expect(dialog.getByRole("alert").textContent).toBe(
    "This folder does not exist.",
  )
  addProject.mockResolvedValueOnce("project_open")
  await user.clear(path)
  await user.type(path, "/valid-project")
  await user.click(dialog.getByRole("button", { name: "Create project" }))
  expect(addProject).toHaveBeenLastCalledWith("/valid-project", "My project")
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(document.activeElement).toBe(
    screen.getByRole("textbox", { name: "Message the Mate" }),
  )
})

it("cancelling the native folder picker leaves the current conversation untouched", async () => {
  const addProject = vi.fn()
  const pickProjectFolder = vi.fn().mockResolvedValue(null)
  Object.defineProperty(window, "yakitoriDesktop", {
    configurable: true,
    value: { pickProjectFolder },
  })
  setTestRendererState({
    addProject,
    selection: { sessionId: "session_current" },
    promptDraft: inputParts("keep my draft"),
  })
  try {
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getByRole("button", { name: "Add project" }))
    expect(pickProjectFolder).not.toHaveBeenCalled()
    await user.click(
      screen.getByRole("button", {
        name: "Add a folder Yakitori can read and edit",
      }),
    )
    expect(pickProjectFolder).toHaveBeenCalledOnce()
    expect(addProject).not.toHaveBeenCalled()
    expect(useSessionStore.getState().selection.sessionId).toBe(
      "session_current",
    )
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("keep my draft"),
    )
    expect(screen.getByRole("dialog", { name: "Create project" })).toBeDefined()
  } finally {
    Object.defineProperty(window, "yakitoriDesktop", {
      configurable: true,
      value: undefined,
    })
  }
})

it("selecting a source folder waits for explicit creation and preserves the chosen name", async () => {
  const addProject = vi.fn().mockResolvedValue("project_open")
  const pickProjectFolder = vi.fn().mockResolvedValue("/workspaces/example")
  Object.defineProperty(window, "yakitoriDesktop", {
    configurable: true,
    value: { pickProjectFolder },
  })
  useSidebarStore.setState({ addProject })
  try {
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getByRole("button", { name: "Add project" }))
    const dialog = within(
      screen.getByRole("dialog", { name: "Create project" }),
    )
    await user.type(
      dialog.getByRole("textbox", { name: "Project name" }),
      "My app",
    )
    await user.click(
      dialog.getByRole("button", {
        name: "Add a folder Yakitori can read and edit",
      }),
    )
    expect(addProject).not.toHaveBeenCalled()
    expect(
      (
        dialog.getByRole("textbox", {
          name: "Project name",
        }) as HTMLInputElement
      ).value,
    ).toBe("My app")
    expect(
      dialog.getByRole("button", { name: "Change source folder" }).textContent,
    ).toContain("/workspaces/example")
    await user.click(
      dialog.getByRole("button", { name: "Remove source folder" }),
    )
    expect(
      (
        dialog.getByRole("button", {
          name: "Create project",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true)
    await user.click(
      dialog.getByRole("button", {
        name: "Add a folder Yakitori can read and edit",
      }),
    )
    await user.click(dialog.getByRole("button", { name: "Create project" }))
    expect(addProject).toHaveBeenCalledExactlyOnceWith(
      "/workspaces/example",
      "My app",
    )
    expect(screen.queryByRole("dialog")).toBeNull()
  } finally {
    Object.defineProperty(window, "yakitoriDesktop", {
      configurable: true,
      value: undefined,
    })
  }
})
