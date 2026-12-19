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
  useSidebarStore,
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
vi.mock("../../src/gui/lib/rpc-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/gui/lib/rpc-client.ts")>()),
  getAppRpcClient: () => ({
    request,
    subscribeToMcpStatusChanges: mcpStatusChanged.subscribe,
  }),
}))
vi.mock("../../src/gui/lib/open-resource.ts", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../src/gui/lib/open-resource.ts")
  >()),
  openUrlTarget,
}))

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
  vi.unstubAllGlobals()
  vi.useRealTimers()
  useSidebarStore.setState({ projects: [] })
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

it("starts with the marketplace and only requests authorization after the service is saved", async () => {
  const user = userEvent.setup()
  const layer = {
    source: "user",
    path: "/home/config.toml",
    version: "1",
    mcpServers: {},
  }
  let writes = 0
  let authorizing = false
  request.mockImplementation(async (method) => {
    if (method === "config/read") return { layers: [layer] }
    if (method === "config/write") {
      if (++writes === 1) throw new Error("File is read-only")
      return {
        layers: [
          {
            ...layer,
            version: "2",
            mcpServers: { notion: { url: "https://mcp.notion.com/mcp" } },
          },
        ],
      }
    }
    if (method === "mcp/login") {
      authorizing = true
      return { authorizationUrl: "https://accounts.example/authorize" }
    }
    return {
      servers: authorizing
        ? [{ ...docsServer, name: "notion", loginState: "pending" }]
        : [],
    }
  })
  render(<McpSettings />)
  const connect = await screen.findByRole("button", { name: "Connect Notion" })
  await user.click(connect)
  expect((await screen.findByRole("alert")).textContent).toBe(
    "File is read-only",
  )
  expect(request).not.toHaveBeenCalledWith("mcp/login", expect.anything())
  await user.click(connect)
  expect(request).toHaveBeenCalledWith("config/write", {
    keyPath: ["mcp_servers", "notion"],
    value: { url: "https://mcp.notion.com/mcp" },
    expectedVersion: "1",
  })
  expect(request).toHaveBeenCalledWith("mcp/login", {
    name: "notion",
    expectedUrl: "https://mcp.notion.com/mcp",
  })
  expect(openUrlTarget).toHaveBeenCalledWith({
    kind: "url",
    url: "https://accounts.example/authorize",
  })
  expect(
    await screen.findByText("Waiting for sign-in in your browser…"),
  ).toBeDefined()
  await user.click(
    screen.getByRole("button", { name: "Reopen sign-in for notion" }),
  )
  expect(openUrlTarget).toHaveBeenCalledTimes(2)
  expect(request.mock.calls.filter(([m]) => m === "mcp/login")).toHaveLength(1)
})

it("recognizes existing URLs under aliases and retries failed sign-in without overwriting a namesake", async () => {
  const user = userEvent.setup()
  const layer = {
    source: "user",
    version: "1",
    path: "/home/config.toml",
    mcpServers: {
      builds: { url: "https://mcp.vercel.com/", enabled: false },
      notion: { command: "my-local-server" },
    },
  }
  let attempts = 0
  request.mockImplementation(async (method) => {
    if (method === "config/read") return { layers: [layer] }
    if (method === "config/write")
      return {
        layers: [
          {
            ...layer,
            version: "2",
            mcpServers: {
              ...layer.mcpServers,
              "notion-2": { url: "https://mcp.notion.com/mcp" },
            },
          },
        ],
      }
    if (method === "mcp/login") {
      if (++attempts === 1) throw new Error("Sign-in unavailable")
      return { authorizationUrl: "https://accounts.example/authorize" }
    }
    return { servers: [] }
  })
  render(<McpSettings />)
  await screen.findByText("builds")
  await user.click(screen.getByRole("button", { name: "Service marketplace" }))
  expect(
    screen.getByRole("button", { name: "Manage Vercel" }).textContent,
  ).toBe("Disabled")
  await user.click(screen.getByRole("button", { name: "Connect Notion" }))
  expect(request).toHaveBeenCalledWith("config/write", {
    keyPath: ["mcp_servers", "notion-2"],
    value: { url: "https://mcp.notion.com/mcp" },
    expectedVersion: "1",
  })
  expect(request).toHaveBeenCalledWith("mcp/login", {
    name: "notion-2",
    expectedUrl: "https://mcp.notion.com/mcp",
  })
  expect(await screen.findByText("notion-2: Sign-in unavailable")).toBeDefined()
  await user.click(screen.getByRole("button", { name: "Log in to Notion" }))
  expect(openUrlTarget).toHaveBeenCalledTimes(1)
  expect(request.mock.calls.filter(([m]) => m === "config/write")).toHaveLength(
    1,
  )
})

it("opens the user file in its own directory on desktop and copies the selected project path on web", async () => {
  const user = userEvent.setup()
  const openFile = vi.fn().mockResolvedValue(undefined)
  const path = "/home/fixture/.yakitori/config.toml"
  const projectFile = "/repo/.yakitori/config.toml"
  request.mockImplementation(async (method) =>
    method === "config/read"
      ? {
          layers: [
            { source: "user", path, version: "1" },
            { source: "project", path: projectFile, version: "2" },
          ],
        }
      : { servers: [] },
  )
  vi.stubGlobal("yakitoriDesktop", { openFile })
  useSessionStore.setState({ selectedSession: session("work") })
  render(<McpSettings />)
  await user.click(screen.getByRole("button", { name: "Global" }))
  await screen.findAllByText(path)
  await user.click(screen.getByRole("button", { name: "Open config.toml" }))
  expect(openFile).toHaveBeenCalledWith({
    path,
    workspaceRoot: "/home/fixture/.yakitori",
  })
  vi.unstubAllGlobals()
  await user.click(screen.getByRole("button", { name: "Project" }))
  await screen.findAllByText(projectFile)
  await user.click(
    screen.getByRole("button", { name: "Copy config.toml path" }),
  )
  expect(await navigator.clipboard.readText()).toBe(projectFile)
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
  expect(summary.parentElement?.textContent).toContain(
    "/repo/.yakitori/config.toml",
  )
  expect(request).toHaveBeenCalledWith("config/read", {
    cwd: "/repo",
    includeMcp: true,
  })
  expect(screen.queryByText(/not for display/)).toBeNull()
})

it("discovers the displayed root server even when the active conversation has nested overrides", async () => {
  const user = userEvent.setup()
  useSidebarStore.setState({
    projects: [
      {
        id: "project",
        name: "repo",
        roots: ["/repo"],
        metadata: {},
        pinned: false,
        position: 0,
        createdAt: 0,
        updatedAt: 0,
      },
    ],
  })
  useSessionStore.setState({
    selectedSession: {
      ...session("nested"),
      projectId: "project",
      workingDirectory: "/repo/sub",
    },
  })
  request.mockImplementation(async (method) => {
    if (method === "config/read")
      return {
        layers: [
          { source: "user", path: "/home/config.toml", version: "1" },
          {
            source: "project",
            path: "/repo/.yakitori/config.toml",
            version: "2",
            mcpServers: { local: { command: "root-command" } },
          },
        ],
      }
    if (method === "mcp/discover") return { tools: [{ name: "root_tool" }] }
    return { servers: [] }
  })
  render(<McpSettings />)
  await user.click(
    await screen.findByRole("button", { name: "Tools for local" }),
  )
  await user.click(screen.getByRole("button", { name: "Discover tools" }))
  expect(await screen.findByRole("switch", { name: "root_tool" })).toBeDefined()
  expect(request).toHaveBeenCalledWith("mcp/discover", {
    name: "local",
    projectId: "project",
    root: "/repo",
  })
})

it("keeps an empty allowlist restrictive and can re-enable a denied tool without changing credentials", async () => {
  const user = userEvent.setup()
  const server = {
    url: "https://docs.example/mcp",
    http_headers: { Authorization: "fixture-token" },
  }
  let entry: unknown = {
    ...server,
    enabled_tools: ["read"],
    disabled_tools: ["write"],
  }
  request.mockImplementation(async (method, params) => {
    if (method === "mcp/status")
      return {
        servers: [
          {
            ...docsServer,
            state: "ready",
            catalog: [{ name: "read" }, { name: "write" }],
          },
        ],
      }
    if (method === "config/write") entry = params.value
    return {
      layers: [
        {
          source: "user",
          version: "v1",
          path: "/home/config.toml",
          mcpServers: { docs: entry },
        },
      ],
    }
  })
  render(<McpSettings />)
  await user.click(
    await screen.findByRole("button", { name: "Tools for docs" }),
  )
  const read = screen.getByRole("switch", { name: "read" })
  const write = screen.getByRole("switch", { name: "write" })
  await user.click(read)
  expect(entry).toEqual({
    ...server,
    enabled_tools: [],
    disabled_tools: ["write"],
  })
  expect(write).toHaveProperty("checked", false)
  await user.click(write)
  expect(entry).toEqual({ ...server, enabled_tools: ["write"] })
  expect(read).toHaveProperty("checked", false)
  expect(write).toHaveProperty("checked", true)
  await user.click(screen.getByRole("button", { name: "Restore defaults" }))
  expect(entry).toEqual(server)
  expect(read).toHaveProperty("checked", true)
  expect(screen.queryByText(/fixture-token/)).toBeNull()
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
