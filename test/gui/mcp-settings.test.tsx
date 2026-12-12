// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { McpSettings } from "../../src/gui/components/mcp-settings.tsx"
import { SettingsPage } from "../../src/gui/components/settings-page.tsx"
import {
  useSessionStore,
  useUiOverlayStore,
} from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import type { ApiSessionDetail } from "../../src/server/protocol.ts"

const { request, openUrlTarget, mcpStatusChanged } = vi.hoisted(() => {
  const listeners = new Set<(notification: { sessionId: string }) => void>()
  return {
    request:
      vi.fn<
        (method: string, params: Record<string, unknown>) => Promise<unknown>
      >(),
    openUrlTarget:
      vi.fn<(target: { kind: "url"; url: string }) => Promise<void>>(),
    mcpStatusChanged: {
      subscribe(listener: (notification: { sessionId: string }) => void) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      emit(notification: { sessionId: string }) {
        for (const listener of [...listeners]) listener(notification)
      },
      clear() {
        listeners.clear()
      },
    },
  }
})
vi.mock("../../src/gui/lib/rpc-client.ts", () => ({
  getAppRpcClient: () => ({
    request,
    subscribeToMcpStatusChanges: mcpStatusChanged.subscribe,
  }),
}))
vi.mock("../../src/gui/lib/open-resource.ts", () => ({ openUrlTarget }))

const docsServer = {
  name: "docs",
  transport: "http" as const,
  enabled: true,
  state: "unconnected" as const,
  toolCount: 0,
  authenticated: false,
}

function session(id: string): ApiSessionDetail {
  return {
    id,
    rolloutId: `rollout_${id}`,
    conversationId: `conversation-${id}`,
    workingDirectory: "/repo",
    title: id,
    createdAt: "2026-09-21T00:00:00Z",
    updatedAt: "2026-09-21T00:00:00Z",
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
  request.mockReset().mockResolvedValue({ servers: [docsServer] })
  openUrlTarget.mockReset().mockResolvedValue()
  mcpStatusChanged.clear()
  useSessionStore.setState(createInitialSessionState())
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  useSessionStore.setState(createInitialSessionState())
})

it("opens MCP settings with global status when no conversation is selected", async () => {
  const user = userEvent.setup()
  useUiOverlayStore.setState({ settingsSection: "general" })
  render(<SettingsPage />)
  await user.click(screen.getByRole("button", { name: "MCP servers" }))
  expect(await screen.findByText("docs")).toBeDefined()
  expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull()
  expect(
    screen.getByRole("region", { name: "MCP server settings" }),
  ).toBeDefined()
  expect(screen.getByText(/global configuration/)).toBeDefined()
  expect(request).toHaveBeenCalledWith("mcp/status", {})
})

it("shows only the current project's configuration sources on request", async () => {
  useSessionStore.setState({ selectedSession: session("work") })
  request.mockResolvedValueOnce({ servers: [] }).mockResolvedValueOnce({
    layers: [
      { source: "project", path: "/repo/.yakitori/config.toml", version: "1" },
    ],
    effective: { privateValue: "not for display" },
  })
  render(<McpSettings />)
  const summary = await screen.findByText("View configuration sources")
  await userEvent.setup().click(summary)
  expect(await screen.findByText("/repo/.yakitori/config.toml")).toBeDefined()
  expect(request).toHaveBeenCalledWith("config/read", { cwd: "/repo" })
  expect(screen.queryByText(/not for display/)).toBeNull()
})

it("refreshes immediately on a status-changed push for the visible session", async () => {
  request.mockResolvedValueOnce({ servers: [docsServer] }).mockResolvedValue({
    servers: [{ ...docsServer, state: "ready", toolCount: 3 }],
  })
  render(<McpSettings />)
  expect(await screen.findByText("Not connected")).toBeDefined()

  act(() => mcpStatusChanged.emit({ sessionId: "other-session" }))

  expect(await screen.findByText("Connected")).toBeDefined()
  expect(screen.getByText(/3 tools/)).toBeDefined()
})

it("ignores status pushes for other sessions when one is selected", async () => {
  useSessionStore.setState({ selectedSession: session("work") })
  render(<McpSettings />)
  expect(await screen.findByText("docs")).toBeDefined()
  const before = request.mock.calls.length

  act(() => mcpStatusChanged.emit({ sessionId: "other" }))
  await act(async () => {})
  expect(request.mock.calls).toHaveLength(before)

  act(() => mcpStatusChanged.emit({ sessionId: "work" }))
  await act(async () => {})
  expect(request.mock.calls.length).toBeGreaterThan(before)
})

it("refreshes server states while mounted and stops polling when closed", async () => {
  vi.useFakeTimers()
  request.mockResolvedValueOnce({ servers: [docsServer] }).mockResolvedValue({
    servers: [{ ...docsServer, state: "ready", toolCount: 3 }],
  })
  const view = render(<McpSettings />)
  await act(async () => {})
  expect(screen.getByText("Not connected")).toBeDefined()
  await act(async () => vi.advanceTimersByTimeAsync(5_000))
  expect(screen.getByText("Connected")).toBeDefined()
  expect(screen.getByText(/3 tools/)).toBeDefined()
  view.unmount()
  const requestsBeforeClose = request.mock.calls.length
  await act(async () => vi.advanceTimersByTimeAsync(30_000))
  expect(request.mock.calls).toHaveLength(requestsBeforeClose)
})

it("does not let an old session response overwrite the current session", async () => {
  let resolveOld!: (value: unknown) => void
  const old = new Promise<unknown>((resolve) => {
    resolveOld = resolve
  })
  useSessionStore.setState({ selectedSession: session("old") })
  request.mockImplementation(async (_method, params) =>
    params.sessionId === "old"
      ? old
      : { servers: [{ ...docsServer, name: "current-docs" }] },
  )
  render(<McpSettings />)
  act(() => useSessionStore.setState({ selectedSession: session("current") }))
  expect(await screen.findByText("current-docs")).toBeDefined()
  await act(async () =>
    resolveOld({ servers: [{ ...docsServer, name: "old-docs" }] }),
  )
  expect(screen.queryByText("old-docs")).toBeNull()
  expect(request).toHaveBeenCalledWith("mcp/status", { sessionId: "current" })
})

it("opens OAuth in the existing URL handler and follows pending login to completion", async () => {
  vi.useFakeTimers()
  useSessionStore.setState({ selectedSession: session("work") })
  let loginState: "initial" | "pending" | "ready" = "initial"
  request.mockImplementation(async (method) => {
    if (method === "mcp/login") {
      loginState = "pending"
      return { authorizationUrl: "https://docs.example/authorize" }
    }
    return {
      servers: [
        {
          ...docsServer,
          ...(loginState === "pending" ? { loginState: "pending" } : {}),
          ...(loginState === "ready"
            ? { state: "ready", authenticated: true, toolCount: 2 }
            : {}),
        },
      ],
    }
  })
  render(<McpSettings />)
  await act(async () => {})
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "Log in to docs" })),
  )
  expect(request).toHaveBeenCalledWith("mcp/login", {
    name: "docs",
    sessionId: "work",
  })
  expect(openUrlTarget).toHaveBeenCalledWith({
    kind: "url",
    url: "https://docs.example/authorize",
  })
  expect(screen.getByText("Waiting for sign-in in your browser…")).toBeDefined()
  expect(screen.getByRole("button", { name: "Log in to docs" })).toHaveProperty(
    "disabled",
    true,
  )
  loginState = "ready"
  await act(async () => vi.advanceTimersByTimeAsync(2_000))
  expect(screen.getByRole("button", { name: "Log out of docs" })).toBeDefined()
  expect(screen.getByText(/Signed in/)).toBeDefined()
})

it("refreshes after logout and reconnect without sending credentials", async () => {
  const user = userEvent.setup()
  useSessionStore.setState({ selectedSession: session("work") })
  let authenticated = true
  let connected = true
  request.mockImplementation(async (method) => {
    if (method === "mcp/logout") {
      authenticated = false
      connected = false
      return {}
    }
    if (method === "mcp/reconnect") {
      connected = true
      return {}
    }
    return {
      servers: [
        {
          ...docsServer,
          authenticated,
          state: connected ? "ready" : "stopped",
          toolCount: connected ? 2 : 0,
        },
      ],
    }
  })
  render(<McpSettings />)
  await user.click(
    await screen.findByRole("button", { name: "Log out of docs" }),
  )
  expect(await screen.findByText("Stopped")).toBeDefined()
  expect(request).toHaveBeenCalledWith("mcp/logout", {
    name: "docs",
    sessionId: "work",
  })
  await user.click(screen.getByRole("button", { name: "Reconnect docs" }))
  expect(await screen.findByText("Connected")).toBeDefined()
  expect(request).toHaveBeenCalledWith("mcp/reconnect", {
    name: "docs",
    sessionId: "work",
  })
})

it("shows request and server errors, retaining prior status and allowing retry", async () => {
  const user = userEvent.setup()
  let failRefresh = false
  let failReconnect = true
  request.mockImplementation(async (method) => {
    if (method === "mcp/reconnect") {
      if (failReconnect) throw new Error("Server refused the connection")
      return {}
    }
    if (failRefresh) throw new Error("Server status unavailable")
    return {
      servers: [{ ...docsServer, state: "failed", error: "Login required" }],
    }
  })
  render(<McpSettings />)
  expect(await screen.findByText("Login required")).toBeDefined()
  await user.click(screen.getByRole("button", { name: "Reconnect docs" }))
  expect(
    await screen.findByText("docs: Server refused the connection"),
  ).toBeDefined()
  failReconnect = false
  await user.click(screen.getByRole("button", { name: "Reconnect docs" }))
  expect(screen.queryByText("docs: Server refused the connection")).toBeNull()
  failRefresh = true
  act(() => mcpStatusChanged.emit({ sessionId: "visible" }))
  expect(await screen.findByText(/Server status unavailable/)).toBeDefined()
  expect(screen.getByText("docs")).toBeDefined()
  failRefresh = false
  act(() => mcpStatusChanged.emit({ sessionId: "visible" }))
  await waitFor(() =>
    expect(screen.queryByText(/Server status unavailable/)).toBeNull(),
  )
})

it("reports failed browser opening and offers no login action for local processes", async () => {
  const user = userEvent.setup()
  request.mockImplementation(async (method) =>
    method === "mcp/login"
      ? { authorizationUrl: "https://docs.example/authorize" }
      : {
          servers: [
            docsServer,
            {
              ...docsServer,
              name: "local",
              transport: "stdio",
              enabled: false,
            },
          ],
        },
  )
  openUrlTarget.mockRejectedValueOnce(new Error("Browser could not open"))
  render(<McpSettings />)
  await user.click(
    await screen.findByRole("button", { name: "Log in to docs" }),
  )
  expect(await screen.findByText("docs: Browser could not open")).toBeDefined()
  expect(screen.queryByRole("button", { name: "Log in to local" })).toBeNull()
  expect(
    screen.getByRole("button", { name: "Reconnect local" }),
  ).toHaveProperty("disabled", true)
})
