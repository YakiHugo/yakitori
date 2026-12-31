import { execFile } from "node:child_process"
import { promisify } from "node:util"
import {
  computerUseServerName,
  type McpServerSummary,
  type McpToolSummary,
} from "../protocol/connections.ts"

export type { McpServerSummary } from "../protocol/connections.ts"

import type {
  McpConnectionManager,
  McpServerConfig,
} from "../runtime/extensions/mcp-connection-manager.ts"
import { toolCatalog } from "../runtime/extensions/mcp-connection-manager.ts"
import {
  catalogFingerprint,
  type McpCatalog,
} from "../runtime/extensions/mcp-catalog.ts"
import { isMcpToolEnabled } from "../runtime/extensions/mcp-config.ts"
import {
  McpClient,
  McpConnectionError,
} from "../runtime/extensions/mcp-client.ts"
import type { McpOAuth } from "../runtime/extensions/mcp-oauth.ts"
import {
  computerModelTools,
  isNativeComputerUseConfig,
} from "./computer-use.ts"

export class McpServiceError extends Error {}

async function residentMemory(pids: number[]) {
  const bytes = new Map<number, number>()
  if (!pids.length || process.platform === "win32") return bytes
  // Only sample owned stdio children. A process may exit during the sample.
  const sample = await promisify(execFile)("/bin/ps", [
    "-o",
    "pid=,rss=",
    "-p",
    pids.join(","),
  ]).catch(() => undefined)
  for (const row of sample?.stdout.trim().split("\n") ?? []) {
    const [pid, rss] = row.trim().split(/\s+/).map(Number)
    if (pid && rss) bytes.set(pid, rss * 1024)
  }
  return bytes
}

// Computer's private control channel is never an installable model tool.
function configurableTools(name: string, tools: readonly McpToolSummary[]) {
  return name === computerUseServerName
    ? tools.filter((tool) => computerModelTools.includes(tool.name))
    : tools
}

export function createMcpService(options: {
  catalog?: McpCatalog
  oauth: McpOAuth
  managers: ReadonlyMap<string, McpConnectionManager>
  activateSession?(sessionId: string): Promise<void>
  readServers(
    sessionId?: string,
    projectRoot?: string,
  ): Promise<Readonly<Record<string, McpServerConfig>>>
}) {
  const logins = new Map<
    string,
    { state: "pending" | "failed"; error?: string }
  >()
  const identity = (name: string, config: McpServerConfig) =>
    JSON.stringify([
      name,
      "url" in config ? [config.url, config.oauth] : config.command,
    ])
  const checks = new Map<string, NonNullable<McpServerSummary["lastCheck"]>>()
  const checkKey = (name: string, config: McpServerConfig) =>
    JSON.stringify([name, catalogFingerprint(config)])
  const refresh = async (name: string, key: string) => {
    await Promise.all(
      [...options.managers].map(async ([sessionId, manager]) => {
        const previous = manager.configured(name)
        const current = (await options.readServers(sessionId))[name]
        if (current && identity(name, current) === key)
          await manager.reconnect(name, current)
        else if (previous && identity(name, previous) === key) {
          // Re-evaluate scopes on the original endpoint. An OAuth callback
          // cannot authorize starting a replacement command or another URL.
          const sameEndpoint =
            current &&
            "url" in current &&
            "url" in previous &&
            current.url === previous.url
          await manager.reconnect(name, sameEndpoint ? current : null)
        }
      }),
    )
  }
  const configured = async (
    name: string,
    sessionId?: string,
    root?: string,
  ) => {
    const servers = await options.readServers(sessionId, root)
    const server = servers[name]
    if (!Object.hasOwn(servers, name) || server === undefined)
      throw new McpServiceError(`MCP server ${name} is not configured.`)
    return server
  }
  const probe = async (name: string, sessionId?: string, root?: string) => {
    const config = await configured(name, sessionId, root)
    if (config.enabled === false)
      throw new McpServiceError("MCP server is disabled.")
    const key = checkKey(name, config)
    const authProvider =
      "url" in config ? options.oauth.provider(name, config) : undefined
    const client = new McpClient(
      name,
      config,
      () => {},
      () => {},
      () => {},
      authProvider ? { authProvider } : {},
    )
    try {
      const descriptions = await client.start()
      options.catalog?.remember(name, config, client, descriptions)
      const tools = toolCatalog(descriptions, client)
      const { protocolVersion } = client.diagnostics
      checks.set(key, {
        at: Date.now(),
        ...(protocolVersion ? { protocolVersion } : {}),
      })
      return { tools: configurableTools(name, tools) }
    } catch (cause) {
      if (cause instanceof McpConnectionError) {
        options.catalog?.invalidate(name, config)
        checks.set(key, { at: Date.now(), error: cause.message })
        throw new McpServiceError(cause.message, { cause })
      }
      throw cause
    } finally {
      await client.close()
    }
  }
  return {
    discover: probe,
    async check(name: string, sessionId?: string, root?: string) {
      await probe(name, sessionId, root)
      return {}
    },
    async status(
      sessionId?: string,
      root?: string,
    ): Promise<{ servers: readonly McpServerSummary[] }> {
      const servers = await options.readServers(sessionId, root)
      const managers =
        sessionId === undefined
          ? [...options.managers.values()]
          : [options.managers.get(sessionId)].filter((m) => m !== undefined)
      const snapshots = managers.map((manager) => ({
        manager,
        status: manager.status(),
      }))
      const memory = await residentMemory(
        snapshots.flatMap(({ manager, status }) =>
          status.flatMap(({ name }) => {
            const config = servers[name]
            const pid = manager.diagnostics(name)?.pid
            // The macOS proxy is not the process that owns desktop resources.
            return pid && config && !isNativeComputerUseConfig(config)
              ? [pid]
              : []
          }),
        ),
      )
      return {
        servers: await Promise.all(
          Object.entries(servers).map(async ([name, config]) => {
            const matches = snapshots.flatMap(({ manager, status }) => {
              const known = manager.configured(name)
              const entry = status.find((s) => s.name === name)
              if (
                !known ||
                !entry ||
                catalogFingerprint(known) !== catalogFingerprint(config)
              )
                return []
              return [
                {
                  ...entry,
                  catalog: manager.catalog(name, config),
                  diagnostics: manager.diagnostics(name),
                },
              ]
            })
            const running = matches.filter((m) => m.state === "ready")
            const current =
              running[0] ??
              matches.find((m) => m.state === "failed") ??
              matches[0]
            const saved = current?.catalog
              ? undefined
              : await options.catalog?.lookup(name, config)
            const raw = current?.catalog ?? (saved && toolCatalog(saved.tools))
            const catalog = raw && configurableTools(name, raw)
            const lastCheck = checks.get(checkKey(name, config))
            const diagnostics =
              running.length === 1 ? running[0]?.diagnostics : undefined
            const residentBytes = diagnostics?.pid
              ? memory.get(diagnostics.pid)
              : undefined
            const login = logins.get(identity(name, config))
            const error = login?.error ?? current?.error
            const enabledCatalog = catalog?.filter((tool) =>
              isMcpToolEnabled(config, tool.name),
            )
            const estimatedTokens = enabledCatalog?.reduce(
              (sum, tool) => sum + (tool.estimatedTokens ?? 0),
              0,
            )
            return {
              name,
              transport:
                "url" in config ? ("http" as const) : ("stdio" as const),
              enabled: config.enabled !== false,
              state:
                config.enabled === false
                  ? ("stopped" as const)
                  : (current?.state ?? ("idle" as const)),
              runningInstances: running.length,
              ...(diagnostics ? { startupMs: diagnostics.startupMs } : {}),
              ...(diagnostics?.protocolVersion
                ? { protocolVersion: diagnostics.protocolVersion }
                : {}),
              ...(residentBytes ? { residentBytes } : {}),
              ...(lastCheck ? { lastCheck } : {}),
              ...(current?.errorCode === "authentication_required"
                ? { needsLogin: true }
                : {}),
              toolCount: enabledCatalog?.length ?? 0,
              ...(estimatedTokens ? { estimatedTokens } : {}),
              ...(catalog ? { catalog } : {}),
              required: config.required === true,
              authenticated:
                "url" in config &&
                (await options.oauth.hasCredentials(name, config)),
              ...(login === undefined ? {} : { loginState: login.state }),
              ...(error === undefined ? {} : { error }),
            }
          }),
        ),
      }
    },
    async login(
      name: string,
      sessionId?: string,
      root?: string,
      expectedUrl?: string,
    ): Promise<{ authorizationUrl: string }> {
      const config = await configured(name, sessionId, root)
      if (!("url" in config))
        throw new McpServiceError("Only HTTP MCP servers use OAuth.")
      if (config.enabled === false)
        throw new McpServiceError("MCP server is disabled.")
      // A project can change the server behind a marketplace card between
      // saving it and starting OAuth. Never sign in to a substituted endpoint.
      if (expectedUrl !== undefined && config.url !== expectedUrl)
        throw new McpServiceError("MCP server URL changed. Reload settings.")
      const key = identity(name, config)
      if (logins.get(key)?.state === "pending")
        throw new McpServiceError("A login is already in progress.")
      const state = { state: "pending" as const }
      logins.set(key, state)
      let login: Awaited<ReturnType<McpOAuth["startLogin"]>>
      try {
        login = await options.oauth.startLogin(name, config)
      } catch (error) {
        if (logins.get(key) === state) logins.delete(key)
        throw error
      }
      if (logins.get(key) !== state) {
        void login.completion.catch(() => {})
        await options.oauth.logout(name, config)
        throw new McpServiceError("The login was cancelled.")
      }
      void login.completion
        .then(async () => {
          if (logins.get(key) !== state) return
          if (sessionId !== undefined)
            await options.activateSession?.(sessionId)
          await refresh(name, key)
          if (logins.get(key) === state) logins.delete(key)
        })
        .catch((error: unknown) => {
          if (logins.get(key) === state)
            logins.set(key, {
              state: "failed",
              error: error instanceof Error ? error.message : String(error),
            })
        })
      return { authorizationUrl: login.authorizationUrl }
    },
    async logout(
      name: string,
      sessionId?: string,
      root?: string,
    ): Promise<Record<string, never>> {
      const config = await configured(name, sessionId, root)
      logins.delete(identity(name, config))
      await options.oauth.logout(name, config)
      await refresh(name, identity(name, config))
      return {}
    },
    async reconnect(
      name: string,
      sessionId: string,
    ): Promise<Record<string, never>> {
      const config = await configured(name, sessionId)
      const active = options.managers.has(sessionId)
      if (!active) await options.activateSession?.(sessionId)
      const manager = options.managers.get(sessionId)
      if (manager === undefined)
        throw new McpServiceError("The session connection is unavailable.")
      if (
        active ||
        manager.status().find((s) => s.name === name)?.state !== "ready"
      )
        await manager.reconnect(name, config)
      return {}
    },
  }
}

export type McpService = ReturnType<typeof createMcpService>
