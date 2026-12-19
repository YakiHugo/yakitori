// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { revealContextSourceEvent } from "../../src/gui/components/excerpt-source.tsx"
import { SessionSummary } from "../../src/gui/components/session-summary.tsx"
import { useEngineStore } from "../../src/gui/store/engine-store.ts"
import { usePreferencesStore } from "../../src/gui/store/preferences-store.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import {
  selectWorkspacePresentation,
  useWorkspaceStore,
} from "../../src/gui/store/workspace-store.ts"
import type { ApiSessionDetail } from "../../src/server/protocol.ts"
import type { GitStatusResponse } from "../../src/server/workspace.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"
import { inputParts } from "./input-fixtures.ts"

const { request, listAgents } = vi.hoisted(() => ({
  listAgents: vi.fn(),
  request:
    vi.fn<
      (method: string, params: Record<string, unknown>) => Promise<unknown>
    >(),
}))
vi.mock("../../src/gui/lib/rpc-client.ts", () => ({
  getAppRpcClient: () => ({
    request: (method: string, params: Record<string, unknown>) =>
      method === "agent/list" ? listAgents(params) : request(method, params),
    subscribeToSessionActivity: () => () => {},
    subscribeToEngineSummaries: () => () => {},
    subscribeToSidebarChanges: () => () => {},
  }),
}))

function session(id = "session-1", cwd = "/repo"): ApiSessionDetail {
  return {
    id,
    rolloutId: `rollout_${id}`,
    conversationId: "conversation-1",
    workingDirectory: cwd,
    title: "Build the context panel",
    createdAt: "2026-09-20T00:00:00Z",
    updatedAt: "2026-09-20T00:00:00Z",
    seq: 1,
    pendingInputs: [],
    pendingPermissions: [],
    counts: {
      turns: 0,
      inputs: 0,
      tools: 0,
      pendingInputs: 0,
      items: 0,
      permissions: 0,
    },
  }
}

beforeEach(() => {
  usePreferencesStore.setState({ developerTools: true })
  request.mockReset()
  listAgents.mockReset().mockResolvedValue({ agents: [] })
  request.mockImplementation(async (method) =>
    method === "git/status"
      ? { repository: true, branch: "main", entries: [] }
      : {},
  )
  useEngineStore.setState({
    engineId: undefined,
    sessionId: undefined,
    draftCwd: undefined,
    draftProjectId: undefined,
    engines: [],
    sessions: [],
    snapshot: undefined,
    view: undefined,
  })
  setTestRendererState({
    ...createInitialSessionState(),
    selection: { sessionId: "session-1" },
    selectedSession: session(),
    apiBase: "http://localhost",
  })
  useWorkspaceStore.setState({
    tabs: [],
    sessionId: undefined,
    presentationBySession: {
      "": { open: false, expanded: false, activeId: undefined },
    },
  })
})

afterEach(() => {
  cleanup()
  useSessionStore.setState(createInitialSessionState())
})

it("keeps project context without Git reads or project actions when developer tools are off", async () => {
  usePreferencesStore.setState({ developerTools: false })
  render(<SessionSummary />)
  await userEvent.click(screen.getByRole("button", { name: "Session context" }))
  expect(screen.getByText("repo").closest("[title]")?.getAttribute("title")).toBe("/repo")
  expect(screen.queryByRole("button", { name: /Changes|Open project files/ })).toBeNull()
  fireEvent(window, new Event("focus"))
  fireEvent(window, new Event("yakitori:workspace-file-saved"))
  expect(request).not.toHaveBeenCalledWith("git/status", expect.anything())
})

it("shows compact live Git totals, opens changes or files, and omits empty sections", async () => {
  request.mockImplementation(async (method) =>
    method === "git/status"
      ? {
          repository: true,
          branch: "feat/context",
          entries: [
            {
              path: "src/both.ts",
              indexStatus: "M",
              worktreeStatus: "M",
              stagedStats: { additions: 7, deletions: 2, binary: false },
              unstagedStats: { additions: 3, deletions: 4, binary: false },
            },
            { path: "new.ts", indexStatus: "?", worktreeStatus: "?" },
          ],
        }
      : {},
  )
  const user = userEvent.setup()
  render(<SessionSummary />)
  expect(request).not.toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "Session context" }))
  const dialog = await screen.findByRole("dialog", { name: "Session context" })
  expect(within(dialog).getByText("repo")).toBeDefined()
  expect(within(dialog).queryByText("/repo")).toBeNull()
  expect(within(dialog).queryByRole("button", { name: "Open project files" })).toBeNull()
  expect(within(dialog).queryByText("Local")).toBeNull()
  expect(within(dialog).queryByText("Pull requests")).toBeNull()
  expect(within(dialog).queryByText("Subagents")).toBeNull()
  expect(within(dialog).queryByText(/Sources/)).toBeNull()
  expect(await within(dialog).findByText(/feat\/context/)).toBeDefined()
  expect(within(dialog).getByText("+10")).toBeDefined()
  expect(within(dialog).getByText("−6")).toBeDefined()

  const changesRow = within(dialog).getByRole("button", { name: "Changes" })
  expect(changesRow.getAttribute("title")).toBe("/repo")
  await user.click(changesRow)
  expect(request).toHaveBeenCalledWith("git/status", { cwd: "/repo" })
  expect(request).not.toHaveBeenCalledWith(
    "git/pullRequests",
    expect.anything(),
  )
  expect(selectWorkspacePresentation(useWorkspaceStore.getState()).open).toBe(
    true,
  )
  expect(useWorkspaceStore.getState().tabs[0]?.kind).toBe("changes")
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("shows file count when changes are untracked only and hides Git chrome outside repositories", async () => {
  useSessionStore.setState({
    selectedSession: {
      ...session(),
      gitInfo: {
        sha: "0123456789abcdef",
        branch: "main",
        originUrl: "https://github.com/example/project.git",
      },
    },
  })
  request.mockImplementation(async (method) =>
    method === "git/status"
      ? {
          repository: true,
          branch: "feat/live-branch",
          entries: [{ path: "new.ts", indexStatus: "?", worktreeStatus: "?" }],
        }
      : {},
  )
  const user = userEvent.setup()
  render(<SessionSummary />)
  await user.click(screen.getByRole("button", { name: "Session context" }))
  expect(await screen.findByText(/feat\/live-branch/)).toBeDefined()
  expect(screen.getByText("1 file")).toBeDefined()
  expect(screen.queryByText(/main/)).toBeNull()

  request.mockImplementation(async (method) =>
    method === "git/status" ? { repository: false, entries: [] } : {},
  )
  fireEvent.focus(window)
  await act(async () => {
    await Promise.resolve()
  })
  expect(screen.queryByText(/feat\/live-branch/)).toBeNull()
  expect(screen.queryByRole("button", { name: "Changes" })).toBeNull()
  expect(screen.getByRole("heading", { name: "Workspace" })).toBeDefined()
  const filesRow = screen.getByRole("button", { name: "Open project files" })
  expect(filesRow.getAttribute("title")).toBe("/repo")
  await user.click(filesRow)
  expect(
    useWorkspaceStore.getState().tabs.some((tab) => tab.kind === "files"),
  ).toBe(true)
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("works in draft new-session mode when a project directory is selected", async () => {
  setTestRendererState({
    ...createInitialSessionState(),
    selection: {},
    selectedSession: undefined,
    currentProject: "proj-1",
    projects: [
      {
        id: "proj-1",
        name: "Yakitori",
        roots: ["/workspace/yakitori"],
        metadata: {},
        position: 0,
        pinned: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    apiBase: "http://localhost",
  })
  const user = userEvent.setup()
  render(<SessionSummary />)
  await user.click(screen.getByRole("button", { name: "Session context" }))
  const dialog = await screen.findByRole("dialog", { name: "Session context" })
  expect(within(dialog).getByText("Yakitori")).toBeDefined()
  expect(await within(dialog).findByText(/main/)).toBeDefined()
  expect(
    within(dialog).getByRole("button", { name: "Changes" }).getAttribute("title"),
  ).toBe("/workspace/yakitori")
  expect(within(dialog).queryByLabelText("Session telemetry")).toBeNull()
})

it("shows context usage and engine cache estimates for external engines while hiding opaque caches", async () => {
  const completedAt = new Date(Date.now() - 60_000).toISOString()
  useEngineStore.setState({
    engineId: "codex",
    sessionId: "ext-1",
    engines: [
      {
        id: "codex",
        label: "Codex",
        available: true,
        capabilities: {},
      } as never,
      {
        id: "antigravity",
        label: "Antigravity",
        available: true,
        capabilities: {},
      } as never,
    ],
    sessions: [
      {
        id: "ext-1",
        engineId: "codex",
        cwd: "/repo",
        updatedAt: Date.now(),
      } as never,
    ],
    view: {
      executionView: {
        entries: [],
        turnTimings: {
          "turn-1": {
            completedAt,
            outcome: { status: "completed" },
          },
        },
      } as never,
      chrome: {
        controls: [],
        commands: [],
        usage: { used: 42_000, size: 200_000 },
        prompt: undefined,
      },
      activeTurnId: undefined,
      permissions: [],
      uncertain: [],
      awaitingAcknowledgement: false,
    },
  })
  const user = userEvent.setup()
  render(<SessionSummary />)
  await user.click(screen.getByRole("button", { name: "Session context" }))
  const dialog = await screen.findByRole("dialog", { name: "Session context" })
  expect(within(dialog).getByText("Context window")).toBeDefined()
  expect(within(dialog).getByText("42k / 200k · 21%")).toBeDefined()
  expect(
    within(dialog).getByText("Within estimated retention window"),
  ).toBeDefined()
  expect(within(dialog).getByText(/Codex · At least 30 minutes/)).toBeDefined()

  act(() => {
    useEngineStore.setState({
      engineId: "antigravity",
      sessionId: "ext-2",
      sessions: [
        {
          id: "ext-2",
          engineId: "antigravity",
          cwd: "/repo",
          updatedAt: Date.now(),
        } as never,
      ],
    })
  })
  await user.click(screen.getByRole("button", { name: "Session context" }))
  const agDialog = await screen.findByRole("dialog", {
    name: "Session context",
  })
  expect(within(agDialog).getByText("Context window")).toBeDefined()
  expect(
    within(agDialog).queryByText("Within estimated retention window"),
  ).toBeNull()
})

it("keeps loaded status during refresh and ignores superseded reads and inactive events", async () => {
  const pending: ((status: GitStatusResponse) => void)[] = []
  let reads = 0
  request.mockImplementation(async (method) => {
    if (method === "git/status") {
      reads += 1
      if (reads > 1)
        return new Promise<GitStatusResponse>((resolve) => {
          pending.push(resolve)
        })
      return {
        repository: true,
        branch: "first-branch",
        entries: [{ path: "first.ts", indexStatus: " ", worktreeStatus: "M" }],
      }
    }
    return { rolloutId: session().rolloutId }
  })
  const user = userEvent.setup()
  render(<SessionSummary />)
  fireEvent(window, new Event("yakitori:workspace-git-changed"))
  expect(reads).toBe(0)
  await user.click(screen.getByRole("button", { name: "Session context" }))
  await screen.findByText(/first-branch/)
  fireEvent(window, new Event("yakitori:workspace-file-saved"))
  expect(screen.getByText(/first-branch/)).toBeDefined()
  fireEvent(window, new Event("yakitori:workspace-git-changed"))
  expect(reads).toBe(3)
  await act(async () =>
    pending[1]?.({
      repository: true,
      branch: "latest-branch",
      entries: [{ path: "latest.ts", indexStatus: " ", worktreeStatus: "M" }],
    }),
  )
  await screen.findByText(/latest-branch/)
  await act(async () =>
    pending[0]?.({ repository: true, branch: "stale", entries: [] }),
  )
  expect(screen.getByText(/latest-branch/)).toBeDefined()
  expect(screen.queryByText(/stale/)).toBeNull()
  await user.keyboard("{Escape}")
  fireEvent(window, new Event("yakitori:workspace-file-saved"))
  fireEvent.focus(window)
  expect(reads).toBe(3)
})

it("shows submitted sources once, expands their content, and jumps to the excerpt source", async () => {
  const excerpt = {
    id: "excerpt-1",
    text: "export const answer = 42",
    source: {
      kind: "file" as const,
      label: "answer.ts",
      path: "src/answer.ts",
    },
  }
  const attachment = {
    name: "reference.png",
    mediaType: "image/png" as const,
    sizeBytes: 42,
    file: {
      rolloutId: "rollout-1",
      path: "attachments/staging/images/reference.png",
    },
  }
  useSessionStore.setState((state) => ({
    promptExcerpts: [
      {
        ...excerpt,
        id: "draft",
        source: { ...excerpt.source, label: "Unsent source" },
      },
    ],
    execution: {
      ...state.execution,
      entries: ["input-1", "input-2"].map((inputId) => ({
        kind: "user_input" as const,
        inputId,
        text: "Use these sources",
        at: "2026-09-20T00:00:00Z",
        contextAttachments: [excerpt],
        content: inputParts("Use these sources", [attachment]),
      })),
    },
  }))
  const revealed = vi.fn()
  window.addEventListener(revealContextSourceEvent, revealed)
  try {
    const user = userEvent.setup()
    render(<SessionSummary />)
    await user.click(screen.getByRole("button", { name: "Session context" }))
    expect(screen.getByRole("heading", { name: "Sources" })).toBeDefined()
    expect(screen.getByText("2")).toBeDefined()
    expect(screen.queryByText("Unsent source")).toBeNull()
    const source = screen.getByText("answer.ts")
    await user.click(source)
    expect(source.closest("details")?.open).toBe(true)
    expect(screen.getByText("export const answer = 42")).toBeDefined()
    expect(screen.getByText("src/answer.ts")).toBeDefined()
    await user.click(screen.getByText("reference.png"))
    expect(
      screen.getByRole("img", { name: "reference.png" }).getAttribute("src"),
    ).toBe(
      "http://localhost/rollouts/rollout-1/assets/attachments/staging/images/reference.png",
    )
    await user.click(screen.getByRole("button", { name: "Jump to source" }))
    expect(revealed).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("dialog")).toBeNull()
  } finally {
    window.removeEventListener(revealContextSourceEvent, revealed)
  }
})

it("shows the previous provider's cache policy and keeps minimum retention distinct from estimated expiry", async () => {
  const user = userEvent.setup()
  const completedAt = new Date(Date.now() - 60_000).toISOString()
  useSessionStore.setState({
    selectedSession: {
      ...session(),
      cacheExpiry: {
        provider: "anthropic",
        lastTurnCompletedAt: completedAt,
        lastRequestStartedAt: new Date(Date.now() - 90_000).toISOString(),
        ttlDescription: "5-minute ephemeral cache",
        expiresAt: new Date(Date.now() + 240_000).toISOString(),
        status: "estimated",
      },
    },
  })
  render(<SessionSummary />)
  await user.click(screen.getByRole("button", { name: "Session context" }))
  expect(screen.getByText("Possibly cached")).toBeDefined()
  expect(
    screen.getByText(/anthropic · 5-minute ephemeral cache/),
  ).toBeDefined()
  expect(screen.getByText(/~\d+m ·/)).toBeDefined()
  act(() =>
    useSessionStore.setState({
      selectedSession: {
        ...session(),
        cacheExpiry: {
          provider: "openai",
          lastTurnCompletedAt: completedAt,
          ttlDescription: "Minimum 30-minute retention",
          expiresAt: new Date(Date.now() - 1_000).toISOString(),
          status: "minimum",
        },
      },
    }),
  )
  expect(screen.getByText("Retention uncertain")).toBeDefined()
  expect(
    screen.getByText(/openai · Minimum 30-minute retention/),
  ).toBeDefined()
  expect(screen.queryByText("Likely expired")).toBeNull()
})

it("reveals and refreshes the cache summary after a live turn completes", async () => {
  let completed = false
  request.mockImplementation(async (method) => {
    if (method === "session/turns/list")
      return {
        rolloutId: session().rolloutId,
        ...(completed
          ? {
              cacheExpiry: {
                provider: "anthropic",
                lastTurnCompletedAt: "2026-09-20T00:00:00Z",
                lastRequestStartedAt: "2026-09-19T23:59:00Z",
                ttlDescription: "5 minutes after last use",
                expiresAt: "2026-09-20T00:04:00Z",
                status: "estimated",
              },
            }
          : {}),
      }
    return { repository: true, branch: "main", entries: [] }
  })
  const user = userEvent.setup()
  render(<SessionSummary />)
  await user.click(screen.getByRole("button", { name: "Session context" }))
  expect(screen.queryByText("Possibly cached")).toBeNull()
  expect(screen.queryByText("Likely expired")).toBeNull()
  completed = true
  act(() =>
    useSessionStore.setState((state) => ({
      execution: {
        ...state.execution,
        telemetry: { ...state.execution.telemetry, turns: 1 },
      },
    })),
  )
  expect(await screen.findByText("Likely expired")).toBeDefined()
  expect(
    screen.getByText(/anthropic · 5 minutes after last use/),
  ).toBeDefined()
})

it("dismisses on Escape and outside clicks, restoring keyboard focus on Escape", async () => {
  const user = userEvent.setup()
  render(
    <>
      <SessionSummary />
      <button type="button">Outside</button>
    </>,
  )
  const trigger = screen.getByRole("button", { name: "Session context" })
  await user.click(trigger)
  expect(document.activeElement).toBe(screen.getByRole("dialog"))
  await user.keyboard("{Escape}")
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(document.activeElement).toBe(trigger)
  await user.click(trigger)
  await user.click(screen.getByRole("button", { name: "Outside" }))
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("discards previous session requests and closes the popover on selection", async () => {
  let resolvePrevious!: (status: GitStatusResponse) => void
  request.mockImplementation(async (method, params) => {
    if (method === "session/turns/list")
      return { rolloutId: `rollout_${String(params.sessionId)}` }
    return params.cwd === "/repo"
      ? new Promise<GitStatusResponse>((resolve) => {
          resolvePrevious = resolve
        })
      : { repository: true, branch: "current", entries: [] }
  })
  const user = userEvent.setup()
  render(<SessionSummary />)
  await user.click(screen.getByRole("button", { name: "Session context" }))
  await screen.findByRole("status", { name: "Loading changes…" })
  act(() =>
    useSessionStore.setState({
      selection: { sessionId: "session-2" },
      selectedSession: session("session-2", "/next"),
    }),
  )
  expect(screen.queryByRole("dialog")).toBeNull()
  await user.click(screen.getByRole("button", { name: "Session context" }))
  await screen.findByText(/current/)
  await act(async () =>
    resolvePrevious({ repository: true, branch: "stale", entries: [] }),
  )
  expect(screen.queryByText(/stale/)).toBeNull()
  expect(
    screen.getByRole("button", { name: "Changes" }).getAttribute("title"),
  ).toBe("/next")
})

it("hides the old session's context until the newly selected session loads", () => {
  const { rerender } = render(<SessionSummary />)
  expect(screen.getByRole("button", { name: "Session context" })).toBeDefined()
  act(() => useSessionStore.setState({ selection: { sessionId: "session-2" } }))
  expect(screen.queryByRole("button", { name: "Session context" })).toBeNull()
  act(() =>
    useSessionStore.setState({
      selectedSession: session("session-2", "/next"),
    }),
  )
  rerender(<SessionSummary />)
  expect(screen.getByRole("button", { name: "Session context" })).toBeDefined()
})

it("refreshes at turn completion and retries failures without claiming a clean tree", async () => {
  useSessionStore.setState((state) => ({
    execution: { ...state.execution, activeTurnId: "turn-1" },
  }))
  const user = userEvent.setup()
  render(<SessionSummary />)
  await user.click(screen.getByRole("button", { name: "Session context" }))
  await screen.findByText(/main/)
  request.mockRejectedValueOnce(new Error("Workspace unavailable"))
  act(() =>
    useSessionStore.setState((state) => ({
      execution: { ...state.execution, activeTurnId: undefined },
    })),
  )
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Workspace unavailable",
  )
  request.mockResolvedValue({ repository: false, entries: [] })
  await user.click(screen.getByRole("button", { name: "Retry" }))
  await act(async () => {
    await Promise.resolve()
  })
  expect(screen.queryByRole("button", { name: "Changes" })).toBeNull()
  expect(screen.getByRole("heading", { name: "Workspace" })).toBeDefined()
})

it("opens the session's subagents without changing the main conversation", async () => {
  listAgents.mockResolvedValue({
    agents: [
      {
        agentId: "child-1",
        path: "/root/review",
        taskName: "review",
        status: { completed: "Reviewed" },
      },
      {
        agentId: "child-2",
        path: "/root/build",
        taskName: "build",
        status: "running",
      },
    ],
  })
  const user = userEvent.setup()
  render(<SessionSummary />)
  await user.click(screen.getByRole("button", { name: "Session context" }))
  expect(await screen.findByText(/1 working · 1 completed/)).toBeDefined()
  await user.click(screen.getByRole("button", { name: /2 subagents/ }))
  expect(
    selectWorkspacePresentation(useWorkspaceStore.getState()),
  ).toMatchObject({
    open: true,
    expanded: false,
  })
  expect(useWorkspaceStore.getState()).toMatchObject({
    tabs: [{ kind: "agents", sourceSessionId: "session-1" }],
  })
  expect(useSessionStore.getState().selectedSession?.id).toBe("session-1")
})
