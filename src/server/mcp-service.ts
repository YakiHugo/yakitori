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
  McpClient,
  McpConnectionError,
} from "../runtime/extensions/mcp-client.ts"
import type { McpOAuth } from "../runtime/extensions/mcp-oauth.ts"
import { computerModelTools } from "./computer-use.ts"

export class McpServiceError extends Error {}

// Computer's private control channel is never an installable model tool.
function configurableTools(name: string, tools: readonly McpToolSummary[]) {
  return name === computerUseServerName
    ? tools.filter((tool) => computerModelTools.includes(tool.name))
    : tools
}

export function createMcpService(options: {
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
  const refresh = async (name: string) => {
    await Promise.all(
      [...options.managers].map(async ([sessionId, manager]) => {
        await manager.update(await options.readServers(sessionId))
        await manager.reconnect(name)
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
  return {
    async discover(name: string, sessionId?: string, root?: string) {
      const config = await configured(name, sessionId, root)
      if (config.enabled === false)
        throw new McpServiceError("MCP server is disabled.")
      const live = options.managers.get(sessionId ?? "")?.catalog(name, config)
      if (live) return { tools: configurableTools(name, live) }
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
        const tools = toolCatalog(await client.start(), client)
        return { tools: configurableTools(name, tools) }
      } catch (cause) {
        if (cause instanceof McpConnectionError)
          throw new McpServiceError(cause.message, { cause })
        throw cause
      } finally {
        await client.close()
      }
    },
    async status(
      sessionId?: string,
      root?: string,
    ): Promise<{ servers: readonly McpServerSummary[] }> {
      const servers = await options.readServers(sessionId, root)
      const manager = options.managers.get(sessionId ?? "")
      const status = manager?.status() ?? []
      return {
        servers: await Promise.all(
          Object.entries(servers).map(async ([name, config]) => {
            const catalog = manager?.catalog(name, config)
            const current = status.find(
              (entry) =>
                entry.name === name &&
                (entry.state !== "ready" || catalog !== undefined),
            )
            const login = logins.get(identity(name, config))
            const error = login?.error ?? current?.error
            return {
              name,
              transport:
                "url" in config ? ("http" as const) : ("stdio" as const),
              enabled: config.enabled !== false,
              state:
                config.enabled === false
                  ? ("stopped" as const)
                  : (current?.state ?? ("unconnected" as const)),
              toolCount: current?.toolCount ?? 0,
              ...(catalog ? { catalog: configurableTools(name, catalog) } : {}),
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
          await refresh(name)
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
      await refresh(name)
      return {}
    },
    async reconnect(
      name: string,
      sessionId?: string,
    ): Promise<Record<string, never>> {
      await configured(name, sessionId)
      if (sessionId === undefined) {
        await refresh(name)
        return {}
      }
      await options.activateSession?.(sessionId)
      const manager = options.managers.get(sessionId)
      if (manager === undefined)
        throw new McpServiceError("The session connection is unavailable.")
      await manager.update(await options.readServers(sessionId))
      await manager.reconnect(name)
      return {}
    },
  }
}

export type McpService = ReturnType<typeof createMcpService>
