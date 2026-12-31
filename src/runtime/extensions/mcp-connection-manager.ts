import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { catalogFingerprint, type McpCatalog } from "./mcp-catalog.ts"
import type { OAuthClientProvider } from "@modelcontextprotocol/client"
import type { JsonObject, JsonValue } from "../../kernel/index.ts"
import { destructiveMcpToolReason } from "../../protocol/permissions.ts"
import {
  computerUseServerName,
  type McpToolSummary,
} from "../../protocol/connections.ts"
import {
  McpClient,
  McpConnectionError,
  McpOutputSchemaError,
  type McpElicitationHandler,
  type McpToolDescription,
} from "./mcp-client.ts"
import { isMcpToolEnabled, type McpServerConfig } from "./mcp-config.ts"
import { mcpResourceTools, resourceOperations } from "./mcp-resources.ts"
import { mcpResponseFailure, mcpResult } from "../tools/mcp-result.ts"
import { waitForTurnReadiness } from "../turn-readiness.ts"
import type { ToolName } from "../tools/tool-name.ts"
import type { RuntimeTool, ToolExecutionContext } from "../tools/types.ts"

export type { McpServerConfig } from "./mcp-config.ts"

export type McpServerStatus = Readonly<{
  name: string
  state: "ready" | "idle" | "failed" | "stopped" | "connecting"
  toolCount: number
  required: boolean
  error?: string
  errorCode?: McpConnectionError["code"]
}>

export type McpConnectionManager = Readonly<{
  update(
    configs: Readonly<Record<string, McpServerConfig>>,
    signal?: AbortSignal,
  ): Promise<void>
  tools(): readonly RuntimeTool[]
  status(): readonly McpServerStatus[]
  needsCatalogRefresh(): boolean
  catalog(
    name: string,
    config: McpServerConfig,
  ): readonly McpToolSummary[] | undefined
  // Waits for in-flight optional connections up to a shared deadline so a
  // Step snapshot usually includes servers that are nearly ready (codex-rs
  // optional_mcp_startup_grace). Required servers are already awaited by
  // update(); a required server reconnecting mid-session is awaited here.
  settleConnecting(timeoutMs: number, signal?: AbortSignal): Promise<void>
  configured(name: string): McpServerConfig | undefined
  diagnostics(name: string): McpClient["diagnostics"] | undefined
  reconnect(name: string, replacement?: McpServerConfig | null): Promise<void>
  subscribe(
    listener: (serverName: string, tools: readonly RuntimeTool[]) => void,
  ): () => void
  subscribeStatus(listener: () => void): () => void
  finishTurn(): Promise<void>
  close(): Promise<void>
}>

type Connection = Readonly<{
  fingerprint: string
  catalogFingerprint: string
  catalog: readonly McpToolSummary[]
  client: McpClient
  descriptions: readonly McpToolDescription[]
  markUsed(context: ToolExecutionContext): void
  tools: readonly RuntimeTool[]
}>

type Deferred = Pick<
  Connection,
  "fingerprint" | "catalogFingerprint" | "catalog" | "tools"
> & { isCurrent(): boolean }

export function createMcpConnectionManager(
  options: Readonly<{
    catalog?: McpCatalog
    restartDelayMs?: number
    maxRestartDelayMs?: number
    maxRestartAttempts?: number
    onBackgroundError?: (error: unknown) => void
    onElicitation?: McpElicitationHandler
    isNativeComputerUseConfig?: (config: McpServerConfig) => boolean
    onWindowInput?: (turnId: string) => Promise<void>
    onPreviewTarget?: (turnId: string, params: unknown) => void
    authProvider?: (
      name: string,
      config: McpServerConfig,
    ) => OAuthClientProvider | undefined
    mapTools?: (
      name: string,
      tools: readonly RuntimeTool[],
      config: McpServerConfig,
    ) => readonly RuntimeTool[]
    installTools?: (name: string, tools: readonly RuntimeTool[]) => void
    turnEndTools?: Readonly<
      Record<
        string,
        Readonly<{
          name: string
          input(context: ToolExecutionContext): JsonObject
        }>
      >
    >
  }> = {},
): McpConnectionManager {
  const allocateServerName = createModelNameAllocator()
  const connections = new Map<string, Connection>()
  const deferred = new Map<string, Deferred>()
  const failures = new Map<string, McpConnectionError>()
  const configuredServers = new Map<string, McpServerConfig>()
  const restartTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const restartAttempts = new Map<string, number>()
  const generations = new Map<string, number>()
  const connecting = new Map<
    string,
    Readonly<{
      fingerprint: string
      generation: number
      promise: Promise<void>
      cancellation: AbortController
    }>
  >()
  const clients = new Set<McpClient>()
  const turnCleanups = new Map<McpClient, () => Promise<void>>()
  const refreshing = new Map<McpClient, boolean>()
  const refreshTasks = new Set<Promise<void>>()
  let updateQueue = Promise.resolve()
  const listeners = new Set<
    (serverName: string, tools: readonly RuntimeTool[]) => void
  >()
  const statusListeners = new Set<() => void>()
  const restartDelayMs = options.restartDelayMs ?? 250
  const maxRestartDelayMs = options.maxRestartDelayMs ?? 30_000
  const maxRestartAttempts = options.maxRestartAttempts ?? 5
  let closed = false
  let closePromise: Promise<void> | undefined

  const pendingTurnCleanups = new Set<Promise<PromiseSettledResult<void>>>()
  const finishTurn = async () => {
    const cleanups = [...turnCleanups.values()]
    turnCleanups.clear()
    for (const cleanup of cleanups) {
      const task = Promise.resolve()
        .then(cleanup)
        .then(
          () => ({ status: "fulfilled", value: undefined }) as const,
          (reason: unknown) => ({ status: "rejected", reason }) as const,
        )
      pendingTurnCleanups.add(task)
      void task.then(() => pendingTurnCleanups.delete(task))
    }
    const results = await Promise.all([...pendingTurnCleanups])
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    )
    if (errors.length > 0)
      throw new AggregateError(errors, "MCP turn cleanup failed.")
  }

  const reportBackgroundError = (error: unknown) => {
    if (options.onBackgroundError) options.onBackgroundError(error)
    else console.error("MCP background operation failed", error)
  }
  const notifyStatus = () => {
    if (closed) return
    for (const listener of statusListeners) {
      try {
        listener()
      } catch (error) {
        reportBackgroundError(error)
      }
    }
  }
  const publish = (
    name: string,
    tools: readonly RuntimeTool[],
    commit: () => void = () => {},
  ) => {
    if (closed) return
    options.installTools?.(name, tools)
    commit()
    for (const listener of listeners) {
      try {
        listener(name, tools)
      } catch (error) {
        reportBackgroundError(error)
      }
    }
    notifyStatus()
  }

  const scheduleRestart = (
    name: string,
    identity: string,
    generation: number,
  ) => {
    if (closed || restartTimers.has(name)) return
    const attempt = (restartAttempts.get(name) ?? 0) + 1
    if (attempt > maxRestartAttempts) return
    restartAttempts.set(name, attempt)
    const delay = Math.min(
      restartDelayMs * 2 ** Math.max(0, attempt - 1),
      maxRestartDelayMs,
    )
    const timer = setTimeout(() => {
      restartTimers.delete(name)
      const config = configuredServers.get(name)
      if (
        config === undefined ||
        fingerprint(config) !== identity ||
        generations.get(name) !== generation
      ) {
        return
      }
      void connect(name, config, identity, generation).catch(
        (error: unknown) => {
          reportBackgroundError(error)
        },
      )
    }, delay)
    timer.unref()
    restartTimers.set(name, timer)
  }

  const connect = async (
    name: string,
    config: McpServerConfig,
    identity: string,
    generation: number,
    signal?: AbortSignal,
  ): Promise<void> => {
    if (closed) return
    const active = connecting.get(name)
    if (active?.generation === generation) return active.promise
    const cancellation = new AbortController()
    const startupSignal =
      signal === undefined
        ? cancellation.signal
        : AbortSignal.any([signal, cancellation.signal])
    const promise = connectOnce(
      name,
      config,
      identity,
      generation,
      startupSignal,
    )
    connecting.set(name, {
      fingerprint: identity,
      generation,
      promise,
      cancellation,
    })
    notifyStatus()
    await promise.finally(() => {
      if (connecting.get(name)?.promise === promise) {
        connecting.delete(name)
        notifyStatus()
      }
    })
  }

  const defer = async (
    name: string,
    config: McpServerConfig,
    identity: string,
    generation: number,
  ) => {
    const cached = await options.catalog?.lookup(name, config)
    if (!cached || closed) return false
    // All tools captured in one step must use the same process, including
    // when the server crashes and restarts between two calls in that step.
    let activated: McpClient | undefined
    const activate =
      (tool: McpToolDescription): ReturnType<McpClient["bindTool"]> =>
      async (input, signal, context) => {
        signal?.throwIfAborted()
        if (
          !closed &&
          generations.get(name) === generation &&
          deferred.has(name)
        ) {
          if (cached.identity !== catalogFingerprint(config))
            throw new McpConnectionError(
              "The MCP environment changed. Refresh the server before calling this tool.",
            )
          // One startup for concurrent first calls. A cancelled waiter must
          // not abort another caller's discovery or dispatch its own input.
          const startup = connect(name, config, identity, generation)
          if (signal) await waitForTurnReadiness(startup, signal)
          else await startup
        }
        signal?.throwIfAborted()
        const live = connections.get(name)
        if (
          closed ||
          !live ||
          generations.get(name) !== generation ||
          (activated && activated !== live.client)
        )
          throw (
            failures.get(name) ??
            new McpConnectionError("This MCP server is no longer available.")
          )
        if (
          (cached.protocolVersion &&
            cached.protocolVersion !==
              live.client.diagnostics.protocolVersion) ||
          !isDeepStrictEqual(
            tool,
            live.descriptions.find((candidate) => candidate.name === tool.name),
          )
        )
          throw new McpConnectionError(
            "The MCP tool changed since discovery. Review the new definition before calling it again.",
            { code: "catalog_invalid" },
          )
        activated = live.client
        live.client.retain()
        try {
          if (context) live.markUsed(context)
          return await live.client.bindTool(tool)(input, signal, context)
        } finally {
          await live.client.release()
        }
      }
    const available = makeTools(
      name,
      undefined,
      cached.tools,
      config,
      {
        namespace: allocateServerName(name),
        tool: createModelNameAllocator(),
      },
      () => {},
      name === computerUseServerName &&
        options.isNativeComputerUseConfig?.(config) === true,
      activate,
    )
    const tools = options.mapTools?.(name, available, config) ?? available
    publish(name, tools, () => {
      deferred.set(name, {
        fingerprint: identity,
        catalogFingerprint: cached.identity,
        catalog: toolCatalog(cached.tools),
        tools,
        isCurrent: cached.isCurrent,
      })
      failures.delete(name)
    })
    return true
  }

  const connectOnce = async (
    name: string,
    config: McpServerConfig,
    identity: string,
    generation: number,
    signal?: AbortSignal,
  ): Promise<void> => {
    const names = {
      namespace: allocateServerName(name),
      tool: createModelNameAllocator(),
    }
    let initialized = false
    let refreshPending = false
    const nativeComputer =
      name === computerUseServerName &&
      options.isNativeComputerUseConfig?.(config) === true
    let turnEndTool: McpToolDescription | undefined
    const markUsed = (context: ToolExecutionContext) => {
      if (!turnEndTool || turnCleanups.has(client)) return
      const call = client.bindTool(turnEndTool)
      const hook = options.turnEndTools?.[name]
      if (!hook) return
      // Hold the exact connection until cleanup even if config changes retire
      // it between steps. A replacement connection cannot release its state.
      client.retain()
      const turnId = context.turnId
      if (nativeComputer && turnId)
        client.onComputerEvents({
          async windowInput() {
            await options.onWindowInput?.(turnId)
          },
          previewTarget: (params) => options.onPreviewTarget?.(turnId, params),
        })
      turnCleanups.set(client, async () => {
        if (nativeComputer) client.onComputerEvents(undefined)
        try {
          const result = await call(hook.input(context))
          if (result.isError)
            throw new McpConnectionError(`MCP turn cleanup failed for ${name}.`)
        } finally {
          await client.release()
        }
      })
    }
    const installCatalog = (descriptions: readonly McpToolDescription[]) => {
      turnEndTool = descriptions.find(
        (tool) => tool.name === options.turnEndTools?.[name]?.name,
      )
      const available = makeTools(
        name,
        client,
        descriptions,
        config,
        names,
        markUsed,
        nativeComputer,
        (tool) => client.bindTool(tool),
      )
      const mapped = options.mapTools?.(name, available, config) ?? available
      // Only successfully installed tools own a reference. A mapper can omit
      // or wrap a tool; an active registry snapshot can outlive this catalog.
      const tools = mapped.map((tool) => ({
        ...tool,
        dispose: () => client.release(),
      }))
      publish(name, tools, () => {
        client.retain(tools.length)
        deferred.delete(name)
        options.catalog?.remember(name, config, client, descriptions)
        connections.set(name, {
          fingerprint: identity,
          catalogFingerprint: catalogFingerprint(config),
          client,
          descriptions,
          markUsed,
          tools,
          catalog: toolCatalog(descriptions, client),
        })
        failures.delete(name)
      })
    }
    const refresh = () => {
      options.catalog?.invalidate(name, config)
      if (!initialized) {
        refreshPending = true
        return
      }

      if (closed || connections.get(name)?.client !== client) return
      if (refreshing.has(client)) {
        refreshing.set(client, true)
        return
      }
      refreshing.set(client, true)
      const task = (async () => {
        try {
          while (refreshing.get(client) === true && !closed) {
            refreshing.set(client, false)
            const descriptions = await client.listTools()
            if (closed || connections.get(name)?.client !== client) return
            installCatalog(descriptions)
          }
        } finally {
          refreshing.delete(client)
        }
      })().catch((error: unknown) => {
        client.handleRequestFailure(error)
        if (!closed) reportBackgroundError(error)
      })
      refreshTasks.add(task)
      void task.finally(() => refreshTasks.delete(task))
    }
    const authProvider = options.authProvider?.(name, config)
    const client = new McpClient(
      name,
      config,
      (error) => {
        clients.delete(client)
        const current = connections.get(name)
        if (
          current?.client !== client ||
          generations.get(name) !== generation
        ) {
          return
        }
        connections.delete(name)
        failures.set(name, error)
        publish(name, [])
        if (error.retryable) scheduleRestart(name, identity, generation)
      },
      refresh,
      () => {
        clients.delete(client)
      },
      {
        ...(options.onElicitation === undefined
          ? {}
          : { onElicitation: options.onElicitation }),
        ...(authProvider === undefined ? {} : { authProvider }),
      },
    )
    clients.add(client)
    try {
      const descriptions = await client.start(signal)
      if (
        closed ||
        generations.get(name) !== generation ||
        fingerprint(configuredServers.get(name) ?? {}) !== identity
      ) {
        await client.close()
        clients.delete(client)
        return
      }
      if (!client.isRunning())
        throw new McpConnectionError(
          "MCP server disconnected during discovery.",
          { code: "disconnected", retryable: true },
        )
      installCatalog(descriptions)
      initialized = true
      if (refreshPending) refresh()
    } catch (error) {
      await client.close()
      clients.delete(client)
      if (generations.get(name) !== generation) return
      signal?.throwIfAborted()
      options.catalog?.invalidate(name, config)
      if (deferred.delete(name)) publish(name, [])
      if (!(error instanceof McpConnectionError)) throw error
      failures.set(name, error)
      notifyStatus()
      if (error.retryable) scheduleRestart(name, identity, generation)
    }
  }

  const update = async (
    configs: Readonly<Record<string, McpServerConfig>>,
    signal?: AbortSignal,
  ): Promise<void> => {
    signal?.throwIfAborted()
    if (closed) throw new Error("MCP connection manager is closed.")
    const enabled = Object.entries(configs).filter(
      ([, config]) => config.enabled !== false,
    )
    const keep = new Set(enabled.map(([name]) => name))
    for (const [name, timer] of restartTimers) {
      clearTimeout(timer)
      restartTimers.delete(name)
    }
    await Promise.all(
      [...connections.entries()].flatMap(([name, connection]) =>
        keep.has(name) ? [] : [connection.client.release()],
      ),
    )
    for (const name of [...connections.keys()]) {
      if (!keep.has(name)) {
        connections.delete(name)
        publish(name, [])
      }
    }
    for (const name of [...failures.keys()]) {
      if (!keep.has(name)) failures.delete(name)
    }
    for (const name of deferred.keys()) {
      if (!keep.has(name)) {
        deferred.delete(name)
        publish(name, [])
      }
    }
    const cancelledConnections: Promise<void>[] = []
    for (const name of [...configuredServers.keys()]) {
      if (!keep.has(name)) {
        configuredServers.delete(name)
        generations.set(name, (generations.get(name) ?? 0) + 1)
        restartAttempts.delete(name)
        const pending = connecting.get(name)
        if (pending !== undefined) {
          pending.cancellation.abort()
          cancelledConnections.push(pending.promise)
        }
      }
    }
    await Promise.all(cancelledConnections)

    // Required servers are awaited and fail the caller when they cannot
    // connect; optional servers connect in the background so a slow or
    // broken integration never stalls Session creation or a config reload.
    // Background connects deliberately do not inherit the caller's signal: a
    // Turn-scoped abort must not cancel a connection other Steps still need.
    const requiredTasks: Promise<void>[] = []
    for (const [name, config] of enabled) {
      const identity = fingerprint(config)
      configuredServers.set(name, config)
      const current = connections.get(name)
      if (
        current?.fingerprint === identity &&
        current.client.isRunning() &&
        current.catalogFingerprint === catalogFingerprint(config)
      ) {
        continue
      }
      const pending = connecting.get(name)
      if (pending?.fingerprint === identity) {
        if (config.required === true) requiredTasks.push(pending.promise)
        continue
      }
      const idle = deferred.get(name)
      if (idle?.fingerprint === identity && idle.isCurrent()) continue
      restartAttempts.delete(name)
      const generation = (generations.get(name) ?? 0) + 1
      generations.set(name, generation)
      if (pending !== undefined) {
        pending.cancellation.abort()
        await pending.promise
      }
      if (current !== undefined) {
        await current.client.release()
        connections.delete(name)
        publish(name, [])
      }
      if (deferred.delete(name)) publish(name, [])
      if (
        config.required !== true &&
        options.catalog &&
        (await defer(name, config, identity, generation))
      )
        continue
      const task = connect(
        name,
        config,
        identity,
        generation,
        config.required === true ? signal : undefined,
      )
      if (config.required === true) {
        requiredTasks.push(task)
      } else {
        void task.catch((error: unknown) => {
          if (closed) return
          if (generations.get(name) === generation) {
            failures.set(
              name,
              error instanceof McpConnectionError
                ? error
                : new McpConnectionError(
                    error instanceof Error ? error.message : String(error),
                  ),
            )
            notifyStatus()
          }
          reportBackgroundError(error)
        })
      }
    }
    await Promise.all(requiredTasks)
    const requiredFailures = enabled.flatMap(([name, config]) => {
      if (config.required !== true) return []
      const failure = failures.get(name)
      return failure === undefined ? [] : [`${name}: ${failure.message}`]
    })
    if (requiredFailures.length > 0) {
      throw new Error(
        `Required MCP servers failed to connect: ${requiredFailures.join("; ")}`,
      )
    }
  }

  return {
    update(configs, signal) {
      const pending = updateQueue.then(() => update(configs, signal))
      // A rejected update remains visible to its caller; the queue must still
      // allow a later corrected configuration to be applied.
      updateQueue = pending.catch(() => {})
      return pending
    },
    configured: (name) => configuredServers.get(name),
    needsCatalogRefresh() {
      for (const entry of deferred.values()) if (!entry.isCurrent()) return true
      for (const [name, live] of connections) {
        const config = configuredServers.get(name)
        if (config && live.catalogFingerprint !== catalogFingerprint(config))
          return true
      }
      return false
    },
    diagnostics: (name) => connections.get(name)?.client.diagnostics,
    reconnect(name, replacement) {
      const pending = updateQueue.then(async () => {
        if (closed) throw new Error("MCP connection manager is closed.")
        const config =
          replacement === undefined ? configuredServers.get(name) : replacement
        const timer = restartTimers.get(name)
        if (timer) clearTimeout(timer)
        restartTimers.delete(name)
        restartAttempts.delete(name)
        const generation = (generations.get(name) ?? 0) + 1
        generations.set(name, generation)
        const pending = connecting.get(name)
        if (pending !== undefined) {
          pending.cancellation.abort()
          await pending.promise
        }
        const current = connections.get(name)
        if (current) {
          await current.client.release()
          connections.delete(name)
          publish(name, [])
        }
        if (deferred.delete(name)) publish(name, [])
        failures.delete(name)
        if (!config || config.enabled === false) {
          configuredServers.delete(name)
          notifyStatus()
          return
        }
        configuredServers.set(name, config)
        await connect(name, config, fingerprint(config), generation)
      })
      updateQueue = pending.catch(() => {})
      return pending
    },
    tools() {
      return [...connections.values(), ...deferred.values()].flatMap(
        (connection) => connection.tools,
      )
    },
    catalog(name, config) {
      const idle = deferred.get(name)
      const connection =
        connections.get(name) ?? (idle?.isCurrent() ? idle : undefined)
      return connection?.catalogFingerprint === catalogFingerprint(config)
        ? connection.catalog
        : undefined
    },
    status() {
      const required = (name: string) =>
        configuredServers.get(name)?.required === true
      return [
        ...[...deferred.entries()].map(([name, entry]) => ({
          name,
          state: connecting.has(name)
            ? ("connecting" as const)
            : ("idle" as const),
          toolCount: entry.tools.length,
          required: false,
        })),
        ...[...connections.entries()].map(
          ([name, connection]) =>
            ({
              name,
              state: connection.client.isRunning() ? "ready" : "stopped",
              toolCount: connection.tools.length,
              required: required(name),
            }) satisfies McpServerStatus,
        ),
        ...[...failures.entries()].map(([name, error]) => ({
          name,
          state: "failed" as const,
          toolCount: 0,
          required: required(name),
          error: error.message,
          errorCode: error.code,
        })),
        ...[...connecting.keys()].flatMap((name) =>
          connections.has(name) || deferred.has(name) || failures.has(name)
            ? []
            : [
                {
                  name,
                  state: "connecting" as const,
                  toolCount: 0,
                  required: required(name),
                },
              ],
        ),
      ].sort((left, right) => left.name.localeCompare(right.name))
    },
    async settleConnecting(timeoutMs, signal) {
      signal?.throwIfAborted()
      const pending = [...connecting.entries()]
      if (pending.length === 0) return
      // Failures surface through status(); settling is only a wait.
      const settled = (promise: Promise<void>) => promise.catch(() => {})
      const requiredWaits = pending
        .filter(([name]) => configuredServers.get(name)?.required === true)
        .map(([, entry]) => settled(entry.promise))
      const optionalWaits = pending
        .filter(([name]) => configuredServers.get(name)?.required !== true)
        .map(([, entry]) => settled(entry.promise))
      const waits: Promise<unknown>[] = [...requiredWaits]
      let timer: ReturnType<typeof setTimeout> | undefined
      if (optionalWaits.length > 0) {
        waits.push(
          Promise.race([
            Promise.allSettled(optionalWaits),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, timeoutMs)
              timer.unref()
            }),
          ]),
        )
      }
      let onAbort: (() => void) | undefined
      try {
        if (signal === undefined) {
          await Promise.all(waits)
        } else {
          await Promise.race([
            Promise.all(waits),
            new Promise<never>((_, reject) => {
              onAbort = () => {
                try {
                  signal.throwIfAborted()
                } catch (error) {
                  reject(error)
                }
              }
              signal.addEventListener("abort", onAbort, { once: true })
              if (signal.aborted) onAbort()
            }),
          ])
        }
      } finally {
        if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort)
        if (timer !== undefined) clearTimeout(timer)
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    subscribeStatus(listener) {
      statusListeners.add(listener)
      return () => statusListeners.delete(listener)
    },
    finishTurn,
    close() {
      if (closePromise !== undefined) return closePromise
      closed = true
      for (const timer of restartTimers.values()) clearTimeout(timer)
      restartTimers.clear()
      for (const connection of connecting.values())
        connection.cancellation.abort()
      const ownedClients = [...clients]
      closePromise = (async () => {
        const cleanup = await Promise.allSettled([finishTurn()])
        const clientResults = await Promise.allSettled(
          ownedClients.map((client) => client.close()),
        )
        await updateQueue
        await Promise.allSettled(
          [...connecting.values()].map((connection) => connection.promise),
        )
        await Promise.allSettled([...refreshTasks])
        connections.clear()
        deferred.clear()
        configuredServers.clear()
        connecting.clear()
        generations.clear()
        failures.clear()
        clients.clear()
        listeners.clear()
        statusListeners.clear()
        const errors = [...cleanup, ...clientResults].flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        )
        if (errors.length > 0)
          throw new AggregateError(errors, "Failed to close MCP connections.")
      })()
      return closePromise
    },
  }
}

function mcpToolPolicy(
  serverName: string,
  tool: McpToolDescription,
  nativeComputer: boolean,
): Pick<
  RuntimeTool,
  | "effect"
  | "supportsParallelToolCalls"
  | "describeExecution"
  | "approvalRequirement"
> {
  // A third-party annotation is a scheduling hint, never authority to skip
  // approval or to treat an identical receipt as proof of no state change.
  const readOnly =
    tool.annotations?.readOnlyHint === true &&
    tool.annotations.destructiveHint !== true
  const nativeObservation =
    nativeComputer && tool.name === "observe" && readOnly
  return {
    effect: nativeObservation ? "observe" : "opaque",
    // Even observation replaces the helper's current input ticket.
    supportsParallelToolCalls: !nativeComputer && readOnly,
    describeExecution(input) {
      return {
        type: "mcp_tool_call",
        server: serverName,
        tool: tool.name,
        arguments: input,
        ...(tool.annotations?.readOnlyHint === undefined
          ? {}
          : { readOnlyHint: readOnly }),
      }
    },
    approvalRequirement: nativeObservation
      ? { kind: "none" }
      : {
          kind: "approval",
          action: "mcp_tool",
          subject: `${serverName}/${tool.name}`,
          ...(tool.annotations?.destructiveHint === true
            ? { reason: destructiveMcpToolReason }
            : {}),
        },
  }
}

function runtimeTool(
  serverName: string,
  call: ReturnType<McpClient["bindTool"]>,
  tool: McpToolDescription,
  toolName: ToolName,
  markUsed: (context: ToolExecutionContext) => void,
  nativeComputer: boolean,
): RuntimeTool {
  return {
    toolName,
    exposure: "deferred",
    search: { source: serverName, searchText: `${serverName} ${tool.name}` },
    description: tool.description ?? `MCP tool ${serverName}/${tool.name}`,
    inputSchema: asJsonObject(tool.inputSchema),
    ...mcpToolPolicy(serverName, tool, nativeComputer),
    async execute(input, context) {
      markUsed(context)
      return call(asJsonValue(input), context.signal, context).then(
        (result) => {
          // A server name or a self-declared metadata flag alone cannot make
          // a third-party MCP result authoritative for its model projection.
          const structuredContentInText =
            nativeComputer &&
            (tool.name === "observe" || tool.name === "input") &&
            !result.isError &&
            result._meta?.["yakitori/structuredContentInText"] === true
          return mcpResult(
            asJsonValue(result),
            context,
            structuredContentInText,
          )
        },
        (error: unknown) => {
          if (!(error instanceof McpOutputSchemaError))
            return mcpResponseFailure(error)
          return {
            ok: false,
            code: "invalid_mcp_result",
            message: error.message,
            content: error.message,
          }
        },
      )
    },
  }
}

// Keep protocol names before filtering and provider-specific name allocation.
export function toolCatalog(
  descriptions: readonly McpToolDescription[],
  client?: McpClient,
): readonly McpToolSummary[] {
  const tools = new Map<string, McpToolSummary>()
  for (const { name, description, inputSchema } of descriptions) {
    const schemaBytes = Buffer.byteLength(
      JSON.stringify({
        name,
        ...(description ? { description } : {}),
        ...(inputSchema ? { inputSchema } : {}),
      }),
    )
    tools.set(name, {
      name,
      ...(description ? { description } : {}),
      estimatedTokens: Math.max(1, Math.ceil(schemaBytes / 4)),
    })
  }
  if (client?.hasResources())
    for (const name of resourceOperations)
      if (!tools.has(name)) tools.set(name, { name })
  return [...tools.values()]
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

// Canonical names must also fit providers with a 64-byte combined tool-name
// limit. Keep protocol identity separate from this multi-provider adaptation.
function modelName(raw: string): string {
  if (
    /^[A-Za-z0-9-](?:[A-Za-z0-9_-]*[A-Za-z0-9-])?$/.test(raw) &&
    !raw.includes("__") &&
    raw.length <= 30
  )
    return raw
  const base =
    raw
      .replace(/[^A-Za-z0-9_-]/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 19)
      .replace(/_+$/g, "") || "tool"
  return `${base}_${createHash("sha256").update(raw).digest("hex").slice(0, 10)}`
}

// Allocate against the final names, including legal names that happen to equal
// a generated hash name. Keep allocations stable while old Steps still use them.
function createModelNameAllocator(): (
  raw: string,
  identity?: string,
) => string {
  const assigned = new Map<string, string>()
  const used = new Set<string>()
  return (raw, identity) => {
    const key = JSON.stringify([
      identity === undefined ? "remote" : "host",
      identity ?? raw,
    ])
    const existing = assigned.get(key)
    if (existing !== undefined) return existing
    const base = modelName(raw)
    let name = base
    for (let attempt = 1; used.has(name); attempt++) {
      const hash = createHash("sha256")
        .update(`${key}:${attempt}`)
        .digest("hex")
        .slice(0, 10)
      name = `${base.slice(0, 19).replace(/_+$/, "")}_${hash}`
    }
    assigned.set(key, name)
    used.add(name)
    return name
  }
}

function makeTools(
  name: string,
  client: McpClient | undefined,
  descriptions: readonly McpToolDescription[],
  config: McpServerConfig,
  names: Readonly<{
    namespace: string
    tool: (raw: string, identity?: string) => string
  }>,
  markUsed: (context: ToolExecutionContext) => void,
  nativeComputer: boolean,
  bind: McpClient["bindTool"],
): readonly RuntimeTool[] {
  const seen = new Set<string>()
  const enabled = (rawName: string) => isMcpToolEnabled(config, rawName)
  const resourceTools = client
    ? mcpResourceTools(name, client, names, enabled, markUsed)
    : []
  const tools = descriptions.flatMap((tool) => {
    if (seen.has(tool.name) || !enabled(tool.name)) return []
    seen.add(tool.name)
    return [
      runtimeTool(
        name,
        bind(tool),
        tool,
        { namespace: names.namespace, name: names.tool(tool.name) },
        markUsed,
        nativeComputer,
      ),
    ]
  })
  return [...tools, ...resourceTools]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asJsonObject(value: unknown): JsonObject {
  if (!isRecord(value)) {
    throw new Error("Expected a JSON object.")
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, asJsonValue(entry)]),
  )
}

function asJsonValue(value: unknown): JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return value
  }
  if (Array.isArray(value)) return value.map(asJsonValue)
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, asJsonValue(entry)]),
    )
  }
  throw new Error("MCP value is not JSON-compatible.")
}
