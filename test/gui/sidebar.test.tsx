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
import {
  setTestRendererState,
  sidebarFixture,
} from "../support/renderer-state-fixture.ts"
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
      ...sidebarFixture({
        project_1: { sessions: [session("session_1", "fix the thing")] },
      }),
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
      ...sidebarFixture({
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
      }),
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

it("moves a conversation through a keyboard-accessible section submenu", async () => {
  const changeSidebar = vi.fn().mockResolvedValue(true)
  useSidebarStore.setState({
    projects: [project("project_1", "yakitori")],
    currentProject: "project_1",
    sidebar: { sections: [{ id: "section_work", name: "Work" }], entries: {} },
    ...sidebarFixture({
      project_1: { sessions: [session("session_1", "My conversation")] },
      "sidebar:section:pinned": { sessions: [] },
      "sidebar:section:section_work": { sessions: [] },
    }),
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
    const submit = dialog.getByRole("button", {
      name: "Create project",
    }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    await user.type(
      dialog.getByRole("textbox", { name: "Project name" }),
      "My app",
    )
    expect(submit.disabled).toBe(false)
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
    expect(submit.disabled).toBe(false)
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
