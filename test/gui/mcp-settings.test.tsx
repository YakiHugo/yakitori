// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { useState } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { ExtensionsSettings } from "../../src/gui/components/extensions-settings.tsx"
import { McpSettings } from "../../src/gui/components/mcp-settings.tsx"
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
  state: "idle" as const,
  toolCount: 0,
  authenticated: false,
}

function EmbeddedMcpSettings() {
  const [query, setQuery] = useState("")
  const [browsing, setBrowsing] = useState<boolean>()
  return (
    <McpSettings
      embedded={{
        query,
        setQuery,
        browsing,
        setBrowsing,
        openAdd: false,
        onAddHandled: () => {},
      }}
    />
  )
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
  useUiOverlayStore.setState({ extensionsTab: "skills" })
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
  render(<EmbeddedMcpSettings />)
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

it("shows only the current project's configuration sources on request", async () => {
  useSessionStore.setState({ selectedSession: session("work") })
  request.mockResolvedValueOnce({ servers: [] }).mockResolvedValueOnce({
    layers: [
      { source: "project", path: "/repo/.yakitori/config.toml", version: "1" },
    ],
    effective: { privateValue: "not for display" },
  })
  render(<EmbeddedMcpSettings />)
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
  render(<EmbeddedMcpSettings />)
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
  render(<EmbeddedMcpSettings />)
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
  render(<EmbeddedMcpSettings />)
  await act(async () => {})
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "Tools for docs" })),
  )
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
  render(<EmbeddedMcpSettings />)
  await user.click(
    await screen.findByRole("button", { name: "Tools for docs" }),
  )
  await user.click(
    await screen.findByRole("button", { name: "Log out of docs" }),
  )
  expect((await screen.findAllByText("Stopped")).length).toBeGreaterThan(0)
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
  render(<EmbeddedMcpSettings />)
  await user.click(
    await screen.findByRole("button", { name: "Tools for docs" }),
  )
  await user.click(
    await screen.findByRole("button", { name: "Log in to docs" }),
  )
  expect(await screen.findByText("docs: Browser could not open")).toBeDefined()
  expect(screen.queryByRole("button", { name: "Log in to local" })).toBeNull()
  await user.click(screen.getByRole("button", { name: "Tools for local" }))
  expect(screen.queryByRole("button", { name: "Reconnect local" })).toBeNull()
  expect(
    screen.getByRole("button", { name: "Check connection" }),
  ).toHaveProperty("disabled", true)
})

it("jumps from a skill's missing MCP dependency and forwards currentHash when trusting a hook", async () => {
  const user = userEvent.setup()
  const skill = {
    name: "pdf-helper",
    description: "Work with PDFs",
    path: "/home/.agents/skills/pdf-helper/SKILL.md",
    scope: "user" as const,
    enabled: true,
    allowImplicitInvocation: true,
    mcpDependencies: [{ name: "docs", status: "missing" as const }],
  }
  const hook = {
    key: "project:PreToolUse:0:0",
    event: "PreToolUse" as const,
    matcher: "shell",
    command: "./scripts/check.sh",
    timeoutMs: 10_000,
    async: false,
    source: "project" as const,
    sourcePath: "/repo/.yakitori/config.toml",
    enabled: false,
    trustStatus: "untrusted" as const,
    currentHash: "sha256-expected-hash",
    projectUntrusted: false,
  }
  let hookTrusted = false
  request.mockImplementation(async (method) => {
    if (method === "extensions/skills/list")
      return {
        skills: [skill],
        diagnostics: [],
        extraPaths: [],
        userConfigVersion: "u1",
        userConfigPath: "/home/config.toml",
      }
    if (method === "extensions/skills/read")
      return {
        path: skill.path,
        content: "# PDF Helper\nUse docs MCP.",
        offset: 0,
        nextOffset: 24,
        truncated: false,
      }
    if (method === "extensions/hooks/list")
      return {
        hooks: [
          {
            ...hook,
            enabled: hookTrusted,
            trustStatus: hookTrusted ? "trusted" : "untrusted",
          },
        ],
        warnings: [],
        userConfigVersion: "u1",
        userConfigPath: "/home/config.toml",
      }
    if (method === "extensions/hooks/state/write") {
      hookTrusted = true
      return {
        hooks: [{ ...hook, enabled: true, trustStatus: "trusted" }],
        warnings: [],
        userConfigVersion: "u2",
        userConfigPath: "/home/config.toml",
      }
    }
    if (method === "config/read")
      return {
        layers: [
          {
            source: "user",
            path: "/home/config.toml",
            version: "u1",
            mcpServers: { docs: { url: "https://docs.example/mcp" } },
          },
        ],
      }
    return {
      servers: [
        { ...docsServer, state: "ready", toolCount: 2, estimatedTokens: 450 },
      ],
    }
  })

  render(<ExtensionsSettings />)
  await user.click(await screen.findByText("Pdf Helper"))
  await user.click(await screen.findByRole("button", { name: "Configure" }))
  expect(await screen.findByText("2 tools (~450 tokens)")).toBeDefined()
  expect(
    screen.getByRole("searchbox", { name: "Search MCP servers" }),
  ).toHaveProperty("value", "docs")

  await user.click(screen.getByRole("button", { name: "Hooks" }))
  await user.click(await screen.findByRole("button", { name: "Review" }))
  await user.click(
    await screen.findByRole("button", { name: "Trust and enable" }),
  )
  expect(request).toHaveBeenCalledWith("extensions/hooks/state/write", {
    key: hook.key,
    expectedHash: "sha256-expected-hash",
    trusted: true,
    enabled: true,
    expectedUserVersion: "u1",
  })
  expect(
    await screen.findByRole("switch", { name: "Enable ./scripts/check.sh" }),
  ).toHaveProperty("checked", true)
})
