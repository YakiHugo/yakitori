// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { SessionSummary } from "../../src/gui/components/session-summary.tsx"
import { useEngineStore } from "../../src/gui/store/engine-store.ts"
import { usePreferencesStore } from "../../src/gui/store/preferences-store.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import { useWorkspaceStore } from "../../src/gui/store/workspace-store.ts"
import type { ApiSessionDetail } from "../../src/server/protocol.ts"
import type { GitStatusResponse } from "../../src/server/workspace.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"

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
