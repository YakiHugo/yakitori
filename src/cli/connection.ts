import {
  readRuntimeLock,
  RuntimeLockHeldError,
  type RuntimeLockInfo,
} from "../kernel/runtime-lock.ts"
import {
  CURRENT_RPC_PROTOCOL_VERSION,
  type InitializeResponse,
} from "../protocol/rpc-methods.ts"
import { isLoopbackHost } from "../server/cors.ts"
import type { InProcessServerHost } from "../server/server-host.ts"
import {
  isProcessAlive,
  type PersistedServerState,
  readPersistedServerState,
} from "../server/server-state.ts"
import {
  type AppRpcClient,
  createAppRpcClient,
} from "../shared/rpc-client.ts"
import { CliError, EXIT_CONNECTION, EXIT_USAGE } from "./exit-codes.ts"
import { sessionStoreRootForHome } from "./home.ts"

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_STARTUP_WAIT_MS = 10_000
const STARTUP_POLL_INTERVAL_MS = 150

export type ResolveServerConnectionOptions = Readonly<{
  home: string
  server?: string
  standalone?: boolean
  allowAutostart: boolean
  clientName?: string
  connectionTimeoutMs?: number
  requestTimeoutMs?: number
  startupWaitMs?: number
  workspace?: string
}>

export type ResolvedServerConnection = Readonly<{
  readonly mode: "remote" | "attached" | "transient"
  readonly endpoint?: string
  readonly client: AppRpcClient
  readonly serverInfo: InitializeResponse
  readonly state?: PersistedServerState
  close(): Promise<void>
}>

export type UnavailableServerStatus = Readonly<{
  readonly kind: "unavailable"
  readonly reason: "stopped" | "starting" | "draining" | "private_busy"
  readonly lock?: RuntimeLockInfo
  readonly state?: PersistedServerState
}>

export type ServerProbeResult =
  | Readonly<{
      readonly kind: "connected"
      readonly connection: ResolvedServerConnection
    }>
  | UnavailableServerStatus

export async function probeServerConnection(
  options: ResolveServerConnectionOptions,
): Promise<ServerProbeResult> {
  if (options.server !== undefined && options.standalone) {
    throw new CliError(
      "--server and --standalone cannot be combined.",
      EXIT_USAGE,
      "invalid_arguments",
    )
  }
  const clientName = options.clientName ?? "yakitori-cli"
  const connectionTimeoutMs =
    options.connectionTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS

  if (options.server !== undefined) {
    validateLocalServerUrl(options.server)
    const connection = await connectWebsocket({
      endpoint: options.server,
      mode: "remote",
      clientName,
      connectionTimeoutMs,
      requestTimeoutMs,
    })
    return { kind: "connected", connection }
  }

  const storeRoot = sessionStoreRootForHome(options.home)
  if (options.standalone) {
    if (!options.allowAutostart) {
      throw new CliError(
        "--standalone is not supported by this command.",
        EXIT_USAGE,
        "invalid_arguments",
      )
    }
    const connection = await startTransientHost({
      home: options.home,
      ...(options.workspace === undefined
        ? {}
        : { workspace: options.workspace }),
      clientName,
      requestTimeoutMs,
    })
    return { kind: "connected", connection }
  }

  const attached = await tryAttachDiscoveredServer({
    storeRoot,
    clientName,
    connectionTimeoutMs,
    requestTimeoutMs,
  })
  if (attached !== undefined) {
    return { kind: "connected", connection: attached }
  }

  const lock = await readRuntimeLock(storeRoot)
  if (!options.allowAutostart) {
    const state = await readPersistedServerState(storeRoot)
    const reason = classifyUnavailableLock(lock)
    return {
      kind: "unavailable",
      reason,
      ...(lock === undefined ? {} : { lock }),
      ...(state === undefined ? {} : { state }),
    }
  }

  return startOrWaitForSharedHost({
    home: options.home,
    storeRoot,
    ...(options.workspace === undefined
      ? {}
      : { workspace: options.workspace }),
    clientName,
    connectionTimeoutMs,
    requestTimeoutMs,
    startupWaitMs: options.startupWaitMs ?? DEFAULT_STARTUP_WAIT_MS,
  })
}

export async function requireServerConnection(
  options: ResolveServerConnectionOptions,
): Promise<ResolvedServerConnection> {
  const result = await probeServerConnection(options)
  if (result.kind === "connected") return result.connection
  if (result.reason === "starting") {
    throw new CliError(
      `Yakitori server for ${options.home} is still starting.`,
      EXIT_CONNECTION,
      "server_starting",
    )
  }
  if (result.reason === "private_busy") {
    throw new CliError(
      `Another private Yakitori process currently owns ${options.home}.`,
      EXIT_CONNECTION,
      "home_busy",
    )
  }
  if (result.reason === "draining") {
    throw new CliError(
      `Yakitori server for ${options.home} is shutting down.`,
      EXIT_CONNECTION,
      "server_draining",
    )
  }
  throw new CliError(
    `No running Yakitori server was found for ${options.home}.`,
    EXIT_CONNECTION,
    "server_not_running",
  )
}

async function startOrWaitForSharedHost(input: {
  readonly home: string
  readonly storeRoot: string
  readonly workspace?: string
  readonly clientName: string
  readonly connectionTimeoutMs: number
  readonly requestTimeoutMs: number
  readonly startupWaitMs: number
}): Promise<ServerProbeResult> {
  const deadline = Date.now() + input.startupWaitMs
  for (;;) {
    try {
      const connection = await startTransientHost({
        home: input.home,
        ...(input.workspace === undefined
          ? {}
          : { workspace: input.workspace }),
        clientName: input.clientName,
        requestTimeoutMs: input.requestTimeoutMs,
      })
      return { kind: "connected", connection }
    } catch (error) {
      if (!(error instanceof CliError) || error.code !== "home_busy") {
        throw error
      }
      const lock = await readRuntimeLock(input.storeRoot)
      if (lock?.mode === "private") {
        throw new CliError(
          `Another private Yakitori CLI process currently owns ${input.home} (pid ${lock.ownerPid}).`,
          EXIT_CONNECTION,
          "home_busy",
        )
      }
      if (lock?.mode === "draining") {
        throw new CliError(
          `Yakitori server for ${input.home} is shutting down (pid ${lock.ownerPid}).`,
          EXIT_CONNECTION,
          "server_draining",
        )
      }
      const attached = await tryAttachDiscoveredServer({
        storeRoot: input.storeRoot,
        clientName: input.clientName,
        connectionTimeoutMs: input.connectionTimeoutMs,
        requestTimeoutMs: input.requestTimeoutMs,
      })
      if (attached !== undefined) {
        return { kind: "connected", connection: attached }
      }
      if (Date.now() >= deadline) {
        throw new CliError(
          `Timed out waiting for the Yakitori server owning ${input.home} to finish starting.`,
          EXIT_CONNECTION,
          "server_starting",
        )
      }
      await delay(STARTUP_POLL_INTERVAL_MS)
    }
  }
}

async function tryAttachDiscoveredServer(input: {
  readonly storeRoot: string
  readonly clientName: string
  readonly connectionTimeoutMs: number
  readonly requestTimeoutMs: number
}): Promise<ResolvedServerConnection | undefined> {
  const state = await readPersistedServerState(input.storeRoot)
  if (state === undefined || !isProcessAlive(state.pid)) return undefined
  if (state.protocolVersion !== CURRENT_RPC_PROTOCOL_VERSION) {
    throw new CliError(
      `Running Yakitori server uses protocol version ${state.protocolVersion}, expected ${CURRENT_RPC_PROTOCOL_VERSION}.`,
      EXIT_CONNECTION,
      "protocol_mismatch",
    )
  }
  try {
    return await connectWebsocket({
      endpoint: state.endpoint,
      mode: "attached",
      expectedInstanceId: state.instanceId,
      state,
      clientName: input.clientName,
      connectionTimeoutMs: input.connectionTimeoutMs,
      requestTimeoutMs: input.requestTimeoutMs,
    })
  } catch (error) {
    if (error instanceof CliError && error.code === "protocol_mismatch") {
      throw error
    }
    return undefined
  }
}

async function connectWebsocket(input: {
  readonly endpoint: string
  readonly mode: "remote" | "attached"
  readonly expectedInstanceId?: string
  readonly state?: PersistedServerState
  readonly clientName: string
  readonly connectionTimeoutMs: number
  readonly requestTimeoutMs: number
}): Promise<ResolvedServerConnection> {
  const client = createAppRpcClient({
    apiBase: input.endpoint,
    clientName: input.clientName,
    experimentalApi: true,
    reconnect: false,
    heartbeat: false,
    unrefTimers: true,
    connectionTimeoutMs: input.connectionTimeoutMs,
    requestTimeoutMs: input.requestTimeoutMs,
    validateInitialize(response) {
      if (
        response.protocolVersion !== undefined &&
        response.protocolVersion !== CURRENT_RPC_PROTOCOL_VERSION
      ) {
        throw new CliError(
          `Server protocol version ${response.protocolVersion} is incompatible with CLI protocol version ${CURRENT_RPC_PROTOCOL_VERSION}.`,
          EXIT_CONNECTION,
          "protocol_mismatch",
        )
      }
      if (
        input.expectedInstanceId !== undefined &&
        response.instanceId !== input.expectedInstanceId
      ) {
        throw new CliError(
          `Server at ${input.endpoint} did not match expected instance identity.`,
          EXIT_CONNECTION,
          "instance_mismatch",
        )
      }
    },
  })
  try {
    const serverInfo = await client.connect()
    return {
      mode: input.mode,
      endpoint: input.endpoint,
      client,
      serverInfo,
      ...(input.state === undefined ? {} : { state: input.state }),
      async close() {
        client.close()
      },
    }
  } catch (error) {
    client.close()
    if (error instanceof CliError) throw error
    throw new CliError(
      `Could not connect to Yakitori server at ${input.endpoint}: ${error instanceof Error ? error.message : String(error)}`,
      EXIT_CONNECTION,
      "connection_failed",
      error,
    )
  }
}

async function startTransientHost(input: {
  readonly home: string
  readonly workspace?: string
  readonly clientName: string
  readonly requestTimeoutMs: number
}): Promise<ResolvedServerConnection> {
  const { createInProcessServerHost } = await import("../server/server-host.ts")
  let host: InProcessServerHost
  try {
    host = await createInProcessServerHost({
      application: {
        rootDir: input.home,
        ...(input.workspace === undefined
          ? {}
          : { workspace: input.workspace }),
        registerWorkspaceProject: false,
      },
    })
  } catch (error) {
    if (error instanceof RuntimeLockHeldError) {
      throw new CliError(error.message, EXIT_CONNECTION, "home_busy", error)
    }
    throw error
  }
  const client = createAppRpcClient({
    openTransport: () => host.openTransport(),
    clientName: input.clientName,
    experimentalApi: true,
    reconnect: false,
    heartbeat: false,
    unrefTimers: true,
    requestTimeoutMs: input.requestTimeoutMs,
  })
  try {
    const serverInfo = await client.connect()
    return {
      mode: "transient",
      client,
      serverInfo,
      async close() {
        client.close()
        await host.close({ interruptActiveTurns: true })
      },
    }
  } catch (error) {
    client.close()
    await host.close({ interruptActiveTurns: true }).catch(() => {})
    throw error
  }
}

export function validateLocalServerUrl(urlText: string): URL {
  let url: URL
  try {
    url = new URL(urlText)
  } catch (cause) {
    throw new CliError(
      `Invalid --server URL: ${urlText}`,
      EXIT_USAGE,
      "invalid_arguments",
      cause,
    )
  }
  if (
    url.protocol !== "http:" &&
    url.protocol !== "https:" &&
    url.protocol !== "ws:" &&
    url.protocol !== "wss:"
  ) {
    throw new CliError(
      `Unsupported --server URL protocol "${url.protocol}".`,
      EXIT_USAGE,
      "invalid_arguments",
    )
  }
  if (!isLoopbackHost(url.hostname)) {
    throw new CliError(
      `Refusing to connect to non-loopback --server host "${url.hostname}": remote transport authentication is not yet enabled.`,
      EXIT_USAGE,
      "invalid_arguments",
    )
  }
  return url
}

function classifyUnavailableLock(
  lock: RuntimeLockInfo | undefined,
): UnavailableServerStatus["reason"] {
  if (lock === undefined || !isProcessAlive(lock.ownerPid)) return "stopped"
  if (lock.mode === "starting") return "starting"
  if (lock.mode === "draining") return "draining"
  if (lock.mode === "private") return "private_busy"
  return "stopped"
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref()
  })
}
