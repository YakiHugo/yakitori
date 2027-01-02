import type {
  ApiErrorCode,
  ApiSessionDetail,
} from "../protocol/application.ts"
import type { ClientStateChangedNotification } from "../protocol/client-state.ts"
import type { ComputerUseStatus } from "../protocol/connections.ts"
import type { BrowserOwner } from "../protocol/desktop-browser.ts"
import type {
  EngineSessionChange,
  EngineSessionSummary,
} from "../protocol/engine.ts"
import type { AppSessionEventEnvelope } from "../protocol/events.ts"
import type { ContextTokens } from "../protocol/execution-view.ts"
import type { LiveSessionEvent } from "../protocol/live-events.ts"
import {
  type JsonRpcErrorObject,
  type JsonRpcMessage,
  JsonRpcParseError,
  parseJsonRpcMessage,
  type RequestId,
  SERVER_OVERLOADED,
} from "../protocol/rpc-messages.ts"
import type {
  BrowserOwnerChangedNotification,
  GoalChangedNotification,
  InitializeResponse,
  LiveSessionSnapshot,
  McpStatusChangedNotification,
  ProjectChangedNotification,
  RpcMethodParams,
  RpcMethodResponses,
  SessionAttentionNotification,
  SessionCompletedNotification,
  SessionEventNotification,
  SessionPermissionRequestParams,
  SessionPermissionRequestResult,
  SessionSubscriptionErrorNotification,
  SidebarChangedNotification,
} from "../protocol/rpc-methods.ts"
import {
  browserOwnerChangedMethod,
  clientStateChangedMethod,
  computerStatusChangedMethod,
  configChangedMethod,
  goalChangedMethod,
  mcpStatusChangedMethod,
  projectChangedMethod,
  providerConfigurationChangedMethod,
  sessionAttentionMethod,
  sessionCompletedMethod,
  sessionElicitationChangedMethod,
  sessionEventMethod,
  sessionPermissionRequestedMethod,
  sessionPermissionRequestMethod,
  sessionQueueChangedMethod,
  sessionSubscriptionErrorMethod,
  sessionsActivityMethod,
  sessionTransientMethod,
  sidebarChangedMethod,
  websocketRpcPath,
  weixinChangedMethod,
  mateChangedMethod,
} from "../protocol/rpc-wire.ts"
import type { SessionTurnSummary } from "../protocol/session-turns.ts"

export type SessionStreamSnapshot = Readonly<{
  session: ApiSessionDetail
  completedTurns: readonly SessionTurnSummary[]
  activeTurn?: NonNullable<LiveSessionSnapshot["activeTurn"]>
  historyBefore?: number
  contextTokens?: ContextTokens
}>

export type RpcTransportCloseInfo = Readonly<{
  code?: number
  reason?: string
  error?: unknown
}>

export type RpcTransport = Readonly<{
  readonly isOpen: boolean
  send(text: string): void
  close(): void
  onOpen(listener: () => void): void
  onMessage(listener: (text: string) => void): void
  onError(listener: (error: unknown) => void): void
  onClose(listener: (info?: RpcTransportCloseInfo) => void): void
}>

export class ApiRequestError extends Error {
  readonly code: ApiErrorCode | undefined
  readonly data: unknown
  readonly rpcCode: number | undefined
  readonly closeCode: number | undefined
  readonly closeReason: string | undefined

  constructor(
    message: string,
    code?: ApiErrorCode,
    data?: unknown,
    rpcCode?: number,
    options?: Readonly<{
      cause?: unknown
      closeCode?: number
      closeReason?: string
    }>,
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = "ApiRequestError"
    this.code = code
    this.data = data
    this.rpcCode = rpcCode
    this.closeCode = options?.closeCode
    this.closeReason = options?.closeReason
  }

  get overloaded(): boolean {
    return this.rpcCode === SERVER_OVERLOADED
  }
}

export function rpcUrl(apiBase: string): string {
  let url: URL
  try {
    url = new URL(apiBase)
  } catch (cause) {
    throw new ApiRequestError(
      `Invalid server URL: ${apiBase}`,
      undefined,
      undefined,
      undefined,
      { cause },
    )
  }
  if (url.protocol === "https:" || url.protocol === "wss:") {
    url.protocol = "wss:"
  } else if (url.protocol === "http:" || url.protocol === "ws:") {
    url.protocol = "ws:"
  } else {
    throw new ApiRequestError(
      `Unsupported server URL protocol "${url.protocol}". Expected http:, https:, ws:, or wss:.`,
    )
  }
  url.pathname = websocketRpcPath
  url.search = ""
  url.hash = ""
  return url.toString()
}

export function createWebSocketTransport(url: string): RpcTransport {
  const ws = new WebSocket(url)
  return {
    get isOpen() {
      return ws.readyState === WebSocket.OPEN
    },
    send(text) {
      ws.send(text)
    },
    close() {
      ws.close()
    },
    onOpen(listener) {
      ws.addEventListener("open", () => listener())
    },
    onMessage(listener) {
      ws.addEventListener("message", (event) => {
        listener(typeof event.data === "string" ? event.data : "")
      })
    },
    onError(listener) {
      ws.addEventListener("error", (event) => {
        const error =
          typeof event === "object" && event !== null && "error" in event
            ? (event as { error?: unknown }).error
            : event
        listener(error)
      })
    },
    onClose(listener) {
      ws.addEventListener("close", (event) => {
        const code =
          typeof event === "object" &&
          event !== null &&
          "code" in event &&
          typeof (event as { code?: unknown }).code === "number"
            ? (event as { code: number }).code
            : undefined
        const reason =
          typeof event === "object" &&
          event !== null &&
          "reason" in event &&
          typeof (event as { reason?: unknown }).reason === "string" &&
          (event as { reason: string }).reason.length > 0
            ? (event as { reason: string }).reason
            : undefined
        listener({
          ...(code === undefined ? {} : { code }),
          ...(reason === undefined ? {} : { reason }),
        })
      })
    },
  }
}

export type SessionStreamHandlers = {
  readonly onSnapshot: (response: SessionStreamSnapshot) => void
  readonly onEvent: (event: AppSessionEventEnvelope) => void
  readonly onTransient: (event: LiveSessionEvent) => void
  readonly onReady: () => void
  readonly onHistoryReset?: () => void
  // The stream stays registered and will be re-subscribed after reconnect.
  readonly onDisconnected?: (error: unknown) => void
  // Terminal subscription failure (e.g. the Session is gone after a
  // reconnect); the stream is closed before this fires.
  readonly onError?: (error: unknown) => void
}

export type SessionStream = {
  readonly sessionId: string
  close(): void
}

type AppMethod = Exclude<
  keyof RpcMethodParams & keyof RpcMethodResponses,
  "initialize"
>

export type AppRpcClient = {
  readonly serverInfo: InitializeResponse | undefined
  connect(): Promise<InitializeResponse>
  watchBrowserOwner(
    tabId: string,
    listener: (owner: BrowserOwner | null) => void,
  ): () => void
  subscribeToEngineEvents(
    listener: (change: EngineSessionChange) => void,
  ): () => void
  subscribeToEngineSummaries(
    listener: (session: EngineSessionSummary) => void,
  ): () => void
  subscribeToEngineSessionChanges(
    listener: (sessionId: string | undefined, listChanged?: boolean) => void,
  ): () => void
  subscribeToProviderChanges(listener: () => void): () => void
  subscribeToWeixinChanges(listener: () => void): () => void
  subscribeToMateChanges(listener: () => void): () => void
  subscribeToConfigChanges(listener: () => void): () => void
  subscribeToClientStateChanges(
    listener: (notification: ClientStateChangedNotification | undefined) => void,
  ): () => void
  subscribeToGoalChanges(
    listener: (notification: GoalChangedNotification | undefined) => void,
  ): () => void
  subscribeToCompletions(
    listener: (notification: SessionCompletedNotification) => void,
  ): () => void
  subscribeToAttention(
    listener: (notification: SessionAttentionNotification | undefined) => void,
  ): () => void
  request<M extends AppMethod>(
    method: M,
    params: RpcMethodParams[M],
    options?: Readonly<{ readonly timeoutMs?: number }>,
  ): Promise<RpcMethodResponses[M]>
  openSessionStream(
    sessionId: string,
    after: number,
    handlers: SessionStreamHandlers,
  ): SessionStream
  subscribeToSidebarChanges(
    listener: (notification: SidebarChangedNotification) => void,
  ): () => void
  subscribeToProjectChanges(
    listener: (notification: ProjectChangedNotification) => void,
  ): () => void
  subscribeToMcpStatusChanges(
    listener: (notification: McpStatusChangedNotification) => void,
  ): () => void
  subscribeToComputerStatusChanges(
    listener: (status: ComputerUseStatus) => void,
  ): () => void
  subscribeToSessionActivity(
    listener: (activeSessionIds: readonly string[] | undefined) => void,
  ): () => void
  subscribeToQueueChanges(listener: (sessionId: string) => void): () => void
  subscribeToElicitationChanges(
    listener: (sessionId: string | undefined) => void,
  ): () => void
  subscribeToSessionHistoryChanges(
    listener: (sessionId: string | undefined) => void,
  ): () => void
  answerPermission(
    permissionRequestId: string,
    result: SessionPermissionRequestResult,
  ): void
  close(): void
}

export type AppRpcClientOptions = Readonly<{
  apiBase?: string
  openTransport?: () => RpcTransport
  version?: string
  clientName?: string
  experimentalApi?: boolean
  reconnect?: boolean
  maxReconnectAttempts?: number
  connectionTimeoutMs?: number
  requestTimeoutMs?: number
  heartbeat?: boolean
  unrefTimers?: boolean
  validateInitialize?: (response: InitializeResponse) => void
}>

type StreamRecord = {
  readonly handlers: SessionStreamHandlers
  readonly sessionId: string
  pending:
    | Array<
        | { kind: "durable"; event: AppSessionEventEnvelope }
        | { kind: "transient"; event: LiveSessionEvent }
      >
    | undefined
  lastSeq: number
  subscribeRevision: number
  snapshotRevision: number
  closed: boolean
}

const reconnectBaseDelayMs = 250
const reconnectMaxDelayMs = 5_000
// Local UI safety boundaries: a half-open WebSocket must not leave session
// hydration pending indefinitely. A 15s interval plus 10s reply window bounds
// detection to about 25s while allowing short local scheduling delays. The
// ping is local RPC work and must answer even while a model request is stuck.
const defaultConnectionTimeoutMs = 10_000
const heartbeatIntervalMs = 15_000
const heartbeatTimeoutMs = 10_000
// Bound acknowledgement waiting, not server execution. These operations carry
// stable request IDs; a timeout remains an unknown outcome, never a rejection.
const inputAcknowledgementTimeoutMs = 30_000

const defaultClientVersion = "0.0.0"

function scheduleTimer(
  fn: () => void,
  delayMs: number,
  unrefTimers: boolean,
): ReturnType<typeof setTimeout> {
  const timer = setTimeout(fn, delayMs)
  if (
    unrefTimers &&
    typeof timer === "object" &&
    timer !== null &&
    "unref" in timer &&
    typeof timer.unref === "function"
  ) {
    timer.unref()
  }
  return timer
}

export function createAppRpcClient(options: AppRpcClientOptions): AppRpcClient {
  const transportFactory =
    options.openTransport ??
    (() => {
      if (options.apiBase === undefined) {
        throw new ApiRequestError(
          "Either apiBase or openTransport is required.",
        )
      }
      return createWebSocketTransport(rpcUrl(options.apiBase))
    })
  // Validate apiBase eagerly when using the default WebSocket transport so
  // malformed URLs or unsupported schemes fail synchronously on creation.
  const validatedUrl =
    options.openTransport === undefined && options.apiBase !== undefined
      ? rpcUrl(options.apiBase)
      : undefined
  const openTransport =
    validatedUrl === undefined
      ? transportFactory
      : () => createWebSocketTransport(validatedUrl)
  const reconnectEnabled = options.reconnect ?? true
  const maxReconnectAttempts =
    options.maxReconnectAttempts ??
    (reconnectEnabled ? Number.POSITIVE_INFINITY : 0)
  const connectionTimeoutMs =
    options.connectionTimeoutMs ?? defaultConnectionTimeoutMs
  const heartbeatEnabled = options.heartbeat ?? true
  const unrefTimers = options.unrefTimers ?? false

  let transport: RpcTransport | undefined
  let ready = false
  let initializedOnce = false
  let lastInitializeResponse: InitializeResponse | undefined
  let closed = false
  let connecting: Promise<InitializeResponse> | undefined
  let reconnectAttempt = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let heartbeatTimer: ReturnType<typeof setTimeout> | undefined
  let heartbeatDeadline: ReturnType<typeof setTimeout> | undefined
  let nextId = 1
  const inflight = new Map<
    number,
    { resolve(value: unknown): void; reject(reason: unknown): void }
  >()
  const browserOwners = new Map<string, BrowserOwner>()
  const browserOwnerListeners = new Set<
    (change: BrowserOwnerChangedNotification) => void
  >()
  const engineEvents = new Set<(change: EngineSessionChange) => void>()
  const engineSummaries = new Set<(summary: EngineSessionSummary) => void>()
  const streams = new Map<string, StreamRecord>()
  const permissionResponders = new Map<string, { readonly id: RequestId }>()
  const sidebarChangeListeners = new Set<
    (notification: SidebarChangedNotification) => void
  >()
  const goalChangeListeners = new Set<
    (notification: GoalChangedNotification | undefined) => void
  >()
  const projectChangeListeners = new Set<
    (notification: ProjectChangedNotification) => void
  >()
  const mcpStatusChangedListeners = new Set<
    (notification: McpStatusChangedNotification) => void
  >()
  const computerStatusChangedListeners = new Set<
    (status: ComputerUseStatus) => void
  >()
  const providerChangeListeners = new Set<() => void>()
  const weixinChangeListeners = new Set<() => void>()
  const mateChangeListeners = new Set<() => void>()
  const configChangeListeners = new Set<() => void>()
  const clientStateChangeListeners = new Set<
    (notification: ClientStateChangedNotification | undefined) => void
  >()
  const sessionActivityListeners = new Set<
    (activeSessionIds: readonly string[] | undefined) => void
  >()
  const queueChangeListeners = new Set<(sessionId: string) => void>()
  const elicitationChangeListeners = new Set<
    (sessionId: string | undefined) => void
  >()
  const sessionHistoryListeners = new Set<
    (sessionId: string | undefined) => void
  >()
  const engineSessionListeners = new Set<
    (sessionId: string | undefined, listChanged?: boolean) => void
  >()
  const completionListeners = new Set<
    (notification: SessionCompletedNotification) => void
  >()
  const attentionListeners = new Set<
    (notification: SessionAttentionNotification | undefined) => void
  >()

  function send(frame: unknown): void {
    transport?.send(JSON.stringify(frame))
  }

  function clearBrowserOwners(): void {
    for (const tabId of browserOwners.keys()) {
      browserOwners.delete(tabId)
      for (const listener of browserOwnerListeners)
        listener({ tabId, owner: null })
    }
  }

  function ensureConnection(): Promise<InitializeResponse> {
    if (closed) {
      return Promise.reject(new ApiRequestError("The client is closed."))
    }
    if (ready && lastInitializeResponse !== undefined) {
      return Promise.resolve(lastInitializeResponse)
    }
    connecting ??= open()
    return connecting
  }

  function open(): Promise<InitializeResponse> {
    return new Promise<InitializeResponse>((resolve, reject) => {
      let current: RpcTransport
      try {
        current = openTransport()
      } catch (cause) {
        connecting = undefined
        reject(
          cause instanceof Error
            ? cause
            : new ApiRequestError(
                "Could not connect to the server.",
                undefined,
                undefined,
                undefined,
                { cause },
              ),
        )
        return
      }
      transport = current
      let settled = false
      let lastError: unknown
      const connectionDeadline = scheduleTimer(
        () => {
          fail(new ApiRequestError("The connection to the server timed out."))
          dropTransport(current)
        },
        connectionTimeoutMs,
        unrefTimers,
      )
      const fail = (error: unknown, info?: RpcTransportCloseInfo): void => {
        if (settled) return
        settled = true
        clearTimeout(connectionDeadline)
        connecting = undefined
        const cause = error ?? info?.error ?? lastError
        if (error instanceof ApiRequestError) {
          reject(error)
          return
        }
        if (error instanceof Error) {
          reject(
            new ApiRequestError(
              error.message,
              undefined,
              undefined,
              undefined,
              {
                cause: error,
                ...(info?.code === undefined ? {} : { closeCode: info.code }),
                ...(info?.reason === undefined
                  ? {}
                  : { closeReason: info.reason }),
              },
            ),
          )
          return
        }
        const detail =
          info?.reason !== undefined
            ? ` (${info.reason})`
            : info?.code !== undefined
              ? ` (code ${info.code})`
              : ""
        reject(
          new ApiRequestError(
            `Could not connect to the server.${detail}`,
            undefined,
            undefined,
            undefined,
            {
              ...(cause === undefined ? {} : { cause }),
              ...(info?.code === undefined ? {} : { closeCode: info.code }),
              ...(info?.reason === undefined
                ? {}
                : { closeReason: info.reason }),
            },
          ),
        )
      }
      let opened = false
      const handleOpen = (): void => {
        if (opened || transport !== current) return
        opened = true
        sendInitialize(
          current,
          (response) => {
            settled = true
            clearTimeout(connectionDeadline)
            resolve(response)
          },
          fail,
          () => settled,
        )
      }
      current.onOpen(handleOpen)
      current.onError((error) => {
        lastError = error
        fail(error)
        dropTransport(current, { error })
      })
      current.onClose((info) => {
        fail(undefined, info)
        onTransportClosed(current, info)
      })
      current.onMessage((text) => {
        if (transport !== current) return
        onMessage(text)
      })
      if (current.isOpen) {
        queueMicrotask(handleOpen)
      }
    })
  }

  function sendInitialize(
    current: RpcTransport,
    resolve: (response: InitializeResponse) => void,
    fail: (error: unknown) => void,
    settled: () => boolean,
  ): void {
    const id = 0
    inflight.set(id, {
      resolve: (raw) => {
        if (settled()) return
        const response = raw as InitializeResponse
        try {
          options.validateInitialize?.(response)
        } catch (error) {
          inflight.delete(id)
          fail(error)
          dropTransport(current, { error })
          return
        }
        ready = true
        lastInitializeResponse = response
        reconnectAttempt = 0
        connecting = undefined
        inflight.delete(id)
        if (initializedOnce) {
          const previousStreams = [...streams.values()]
          for (const listener of sessionHistoryListeners) listener(undefined)
          for (const record of previousStreams) resetStreamHistory(record)
          for (const listener of providerChangeListeners) listener()
          for (const listener of weixinChangeListeners) listener()
          for (const listener of mateChangeListeners) listener()
          for (const listener of configChangeListeners) listener()
          for (const listener of clientStateChangeListeners) listener(undefined)
          for (const listener of goalChangeListeners) listener(undefined)
          for (const listener of elicitationChangeListeners) listener(undefined)
          for (const listener of sidebarChangeListeners) listener({})
          for (const listener of sessionActivityListeners) listener(undefined)
          for (const listener of engineSessionListeners) listener(undefined)
        } else resubscribeAll()
        initializedOnce = true
        if (heartbeatEnabled) scheduleHeartbeat(current)
        resolve(response)
      },
      reject: (error) => {
        fail(error)
        dropTransport(current, { error })
      },
    })
    current.send(
      JSON.stringify({
        id,
        method: "initialize",
        params: {
          clientInfo: {
            name: options.clientName ?? "yakitori-gui",
            version: options.version ?? defaultClientVersion,
          },
          capabilities: options.experimentalApi
            ? { experimentalApi: true }
            : {},
        },
      }),
    )
  }

  function onTransportClosed(
    current: RpcTransport,
    info?: RpcTransportCloseInfo,
  ): void {
    if (transport !== current) return
    transport = undefined
    ready = false
    // A restarted server can reuse RPC ids. session/open replays the answer
    // channels for approvals that are still pending on the new connection.
    permissionResponders.clear()
    clearBrowserOwners()
    // Pending requests can settle while disconnected. Never replay their alerts.
    for (const listener of attentionListeners) listener(undefined)
    if (heartbeatTimer !== undefined) clearTimeout(heartbeatTimer)
    if (heartbeatDeadline !== undefined) clearTimeout(heartbeatDeadline)
    heartbeatTimer = undefined
    heartbeatDeadline = undefined
    const lost = new ApiRequestError(
      "The connection to the server was lost.",
      undefined,
      undefined,
      undefined,
      {
        ...(info?.error === undefined ? {} : { cause: info.error }),
        ...(info?.code === undefined ? {} : { closeCode: info.code }),
        ...(info?.reason === undefined ? {} : { closeReason: info.reason }),
      },
    )
    for (const [id, pending] of inflight) {
      inflight.delete(id)
      pending.reject(lost)
    }
    if (closed) return
    const canReconnect =
      reconnectEnabled && reconnectAttempt < maxReconnectAttempts
    for (const record of streams.values()) {
      if (!record.closed) {
        record.handlers.onDisconnected?.(lost)
        if (!canReconnect) {
          streams.delete(record.sessionId)
          record.closed = true
          record.handlers.onError?.(lost)
        }
      }
    }
    if (!canReconnect) return
    const delay = Math.min(
      reconnectBaseDelayMs * 2 ** reconnectAttempt,
      reconnectMaxDelayMs,
    )
    reconnectAttempt += 1
    reconnectTimer = scheduleTimer(
      () => {
        reconnectTimer = undefined
        void ensureConnection().catch(() => {})
      },
      delay,
      unrefTimers,
    )
  }

  function dropTransport(
    current: RpcTransport,
    info?: RpcTransportCloseInfo,
  ): void {
    if (transport !== current) return
    onTransportClosed(current, info)
    current.close()
  }

  function scheduleHeartbeat(current: RpcTransport): void {
    heartbeatTimer = scheduleTimer(
      () => {
        heartbeatTimer = undefined
        if (transport !== current || !ready) return
        heartbeatDeadline = scheduleTimer(
          () => dropTransport(current),
          heartbeatTimeoutMs,
          unrefTimers,
        )
        const answered = () => {
          if (transport !== current) return
          if (heartbeatDeadline !== undefined) clearTimeout(heartbeatDeadline)
          heartbeatDeadline = undefined
          scheduleHeartbeat(current)
        }
        void requestInternal("server/ping", {}).then(
          answered,
          (error: unknown) => {
            // A busy server still answered. Keep existing requests on this socket.
            if (error instanceof ApiRequestError && error.overloaded) answered()
            else dropTransport(current, { error })
          },
        )
      },
      heartbeatIntervalMs,
      unrefTimers,
    )
  }

  function onMessage(text: string): void {
    let message: JsonRpcMessage
    try {
      message = parseJsonRpcMessage(text)
    } catch (error) {
      if (error instanceof JsonRpcParseError) return
      throw error
    }
    if ("method" in message && "id" in message) {
      onServerRequest(message)
      return
    }
    if ("method" in message) {
      onNotification(message)
      return
    }
    const id = message.id
    if (typeof id !== "number") return
    const pending = inflight.get(id)
    if (pending === undefined) return
    inflight.delete(id)
    if ("error" in message) {
      pending.reject(toApiRequestError(message.error))
      return
    }
    pending.resolve(message.result)
  }

  function onServerRequest(message: {
    id: RequestId
    method: string
    params?: unknown
  }): void {
    if (message.method !== sessionPermissionRequestMethod) {
      send({
        id: message.id,
        error: { code: -32601, message: `Unknown method: ${message.method}` },
      })
      return
    }
    const params = message.params as SessionPermissionRequestParams | undefined
    if (
      params === undefined ||
      typeof params.permissionRequestId !== "string"
    ) {
      send({
        id: message.id,
        error: { code: -32602, message: "Invalid permission request." },
      })
      return
    }
    permissionResponders.set(params.permissionRequestId, { id: message.id })
  }

  function onNotification(message: { method: string; params?: unknown }): void {
    if (message.method === browserOwnerChangedMethod) {
      const change = message.params as BrowserOwnerChangedNotification
      if (change.owner) browserOwners.set(change.tabId, change.owner)
      else browserOwners.delete(change.tabId)
      for (const listener of browserOwnerListeners) listener(change)
      return
    }
    if (message.method === "session/historyReset") {
      const { sessionId } = message.params as { sessionId: string }
      resetSessionHistory(sessionId)
      return
    }
    if (message.method === goalChangedMethod) {
      const params = message.params as GoalChangedNotification
      for (const listener of goalChangeListeners) listener(params)
      return
    }
    if (message.method === sessionCompletedMethod) {
      const params = message.params as SessionCompletedNotification
      for (const listener of completionListeners) listener(params)
      return
    }
    if (message.method === sessionAttentionMethod) {
      const params = message.params as SessionAttentionNotification
      for (const listener of attentionListeners) listener(params)
      return
    }
    if (message.method === "engineSession/event") {
      for (const listener of engineEvents)
        listener(message.params as EngineSessionChange)
      return
    }
    if (message.method === "engineSession/summaryChanged") {
      const { session } = message.params as { session: EngineSessionSummary }
      for (const listener of engineSummaries) listener(session)
      return
    }
    if (message.method === "engineSession/changed") {
      const params = message.params as {
        sessionId?: string
        listChanged?: boolean
      }
      for (const listener of engineSessionListeners)
        listener(params.sessionId, params.listChanged)
      return
    }
    if (message.method === sessionEventMethod) {
      const params = message.params as SessionEventNotification
      const record = streams.get(params.sessionId)
      if (
        record === undefined ||
        record.closed ||
        record.snapshotRevision !== record.subscribeRevision
      )
        return
      record.lastSeq = Math.max(record.lastSeq, params.seq)
      if (record.pending !== undefined)
        record.pending.push({ kind: "durable", event: params.event })
      else record.handlers.onEvent(params.event)
      return
    }
    if (message.method === sessionTransientMethod) {
      dispatchTransient(message.params as LiveSessionEvent)
      return
    }
    if (message.method === sessionPermissionRequestedMethod) {
      const params = message.params as SessionPermissionRequestParams
      dispatchTransient({ type: "permission.requested", ...params })
      return
    }
    if (message.method === sessionSubscriptionErrorMethod) {
      const params = message.params as SessionSubscriptionErrorNotification
      const record = streams.get(params.sessionId)
      if (
        record === undefined ||
        record.closed ||
        record.snapshotRevision !== record.subscribeRevision
      )
        return
      streams.delete(params.sessionId)
      record.closed = true
      record.handlers.onError?.(new ApiRequestError(params.message))
      return
    }
    if (message.method === sidebarChangedMethod) {
      const notification = (message.params ?? {}) as SidebarChangedNotification
      for (const listener of sidebarChangeListeners) listener(notification)
    }
    if (message.method === providerConfigurationChangedMethod) {
      for (const listener of providerChangeListeners) listener()
    }
    if (message.method === weixinChangedMethod) {
      for (const listener of weixinChangeListeners) listener()
    }
    if (message.method === mateChangedMethod) {
      for (const listener of mateChangeListeners) listener()
    }
    if (message.method === configChangedMethod) {
      for (const listener of configChangeListeners) listener()
    }
    if (message.method === clientStateChangedMethod) {
      const params = message.params as
        | ClientStateChangedNotification
        | undefined
      for (const listener of clientStateChangeListeners) listener(params)
    }
    if (message.method === sessionsActivityMethod) {
      const params: unknown = message.params
      const ids =
        typeof params === "object" &&
        params !== null &&
        Array.isArray(
          (params as { activeSessionIds?: unknown }).activeSessionIds,
        )
          ? ((
              params as { activeSessionIds: unknown[] }
            ).activeSessionIds.filter(
              (id): id is string => typeof id === "string",
            ) as readonly string[])
          : []
      for (const listener of sessionActivityListeners) listener(ids)
    }
    if (message.method === sessionElicitationChangedMethod) {
      const sessionId = (message.params as { sessionId?: unknown } | undefined)
        ?.sessionId
      if (typeof sessionId === "string")
        for (const listener of elicitationChangeListeners) listener(sessionId)
    }
    if (message.method === sessionQueueChangedMethod) {
      const sessionId = (message.params as { sessionId?: unknown } | undefined)
        ?.sessionId
      if (typeof sessionId === "string")
        for (const listener of queueChangeListeners) listener(sessionId)
    }
    if (message.method === projectChangedMethod) {
      const params = message.params as ProjectChangedNotification
      for (const listener of projectChangeListeners) listener(params)
    }
    if (message.method === mcpStatusChangedMethod) {
      const params = message.params as McpStatusChangedNotification
      for (const listener of mcpStatusChangedListeners) listener(params)
    }
    if (message.method === computerStatusChangedMethod) {
      const status = message.params as ComputerUseStatus
      for (const listener of computerStatusChangedListeners) listener(status)
    }
  }

  function dispatchTransient(event: LiveSessionEvent): void {
    if (event.type === "permission.resolved")
      permissionResponders.delete(event.permissionRequestId)
    const record = streams.get(event.sessionId)
    if (
      record === undefined ||
      record.closed ||
      record.snapshotRevision !== record.subscribeRevision
    )
      return
    if (record.pending !== undefined)
      record.pending.push({ kind: "transient", event })
    else record.handlers.onTransient(event)
  }

  function resetSessionHistory(sessionId: string): void {
    const record = streams.get(sessionId)
    for (const listener of sessionHistoryListeners) listener(sessionId)
    if (record !== undefined) resetStreamHistory(record)
  }

  function resetStreamHistory(record: StreamRecord): void {
    if (record.closed || streams.get(record.sessionId) !== record) return
    record.lastSeq = 0
    record.subscribeRevision += 1
    record.handlers.onHistoryReset?.()
    if (!record.closed && streams.get(record.sessionId) === record)
      void subscribe(record)
  }

  function resubscribeAll(): void {
    for (const record of streams.values()) {
      if (!record.closed) void subscribe(record)
    }
  }

  async function subscribe(record: StreamRecord): Promise<void> {
    const revision = ++record.subscribeRevision
    const after = record.lastSeq
    const isCurrent = () =>
      !record.closed &&
      streams.get(record.sessionId) === record &&
      record.subscribeRevision === revision
    record.pending = []
    try {
      const response = await requestInternal(
        "session/open",
        { sessionId: record.sessionId },
        () => {
          if (isCurrent()) record.snapshotRevision = revision
        },
      )
      if (!isCurrent()) return
      if (response.session.seq < after) {
        resetSessionHistory(record.sessionId)
        return
      }
      const { watermarkSeq: watermark, history } = response
      const pending = record.pending ?? []
      record.pending = undefined
      record.lastSeq = Math.max(record.lastSeq, watermark)
      record.handlers.onSnapshot({
        session: {
          ...response.session,
          ...(history.currentModel === undefined
            ? {}
            : { currentModel: history.currentModel }),
          ...(history.cacheExpiry === undefined
            ? {}
            : { cacheExpiry: history.cacheExpiry }),
        },
        completedTurns: history.turns,
        ...(response.activeTurn === undefined
          ? {}
          : { activeTurn: response.activeTurn }),
        ...(history.nextBefore === undefined
          ? {}
          : { historyBefore: history.nextBefore }),
        ...(history.contextTokens === undefined
          ? {}
          : { contextTokens: history.contextTokens }),
      })
      for (const delivery of pending) {
        if (!isCurrent()) return
        if (delivery.kind === "durable") record.handlers.onEvent(delivery.event)
        else record.handlers.onTransient(delivery.event)
      }
      if (isCurrent()) record.handlers.onReady()
    } catch (error) {
      if (!isCurrent()) return
      if (!ready) return
      streams.delete(record.sessionId)
      record.closed = true
      if (record.snapshotRevision === revision)
        void requestInternal("session/unsubscribe", {
          sessionId: record.sessionId,
        }).catch(() => {})
      record.handlers.onError?.(error)
    }
  }

  async function requestInternal<M extends AppMethod>(
    method: M,
    params: RpcMethodParams[M],
    onResponse?: () => void,
    callOptions?: Readonly<{ readonly timeoutMs?: number }>,
  ): Promise<RpcMethodResponses[M]> {
    await ensureConnection()
    const current = transport
    if (!ready || current === undefined || !current.isOpen) {
      throw new ApiRequestError("The connection to the server was lost.")
    }
    const id = nextId++
    const isInputAck =
      method === "session/input" ||
      method === "session/input/queue" ||
      method === "session/input/steer" ||
      method === "session/question/answer"
    const timeoutMs =
      callOptions?.timeoutMs ??
      (isInputAck ? inputAcknowledgementTimeoutMs : options.requestTimeoutMs)
    return new Promise<RpcMethodResponses[M]>((resolve, reject) => {
      const deadline =
        timeoutMs === undefined
          ? undefined
          : scheduleTimer(
              () => {
                inflight.delete(id)
                reject(
                  new ApiRequestError(
                    isInputAck
                      ? "Input acknowledgement timed out; delivery is unknown."
                      : `RPC request ${method} timed out after ${timeoutMs}ms.`,
                  ),
                )
              },
              timeoutMs,
              unrefTimers,
            )
      inflight.set(id, {
        resolve: (value) => {
          clearTimeout(deadline)
          onResponse?.()
          resolve(value as RpcMethodResponses[M])
        },
        reject: (error) => {
          clearTimeout(deadline)
          reject(error)
        },
      })
      try {
        current.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        clearTimeout(deadline)
        inflight.delete(id)
        reject(error)
        dropTransport(current, { error })
      }
    })
  }

  return {
    get serverInfo() {
      return lastInitializeResponse
    },
    connect: ensureConnection,
    request(method, params, callOptions) {
      return requestInternal(method, params, undefined, callOptions)
    },
    watchBrowserOwner(tabId, listener) {
      const update = (change: BrowserOwnerChangedNotification) => {
        if (change.tabId === tabId) listener(change.owner)
      }
      browserOwnerListeners.add(update)
      listener(browserOwners.get(tabId) ?? null)
      return () => browserOwnerListeners.delete(update)
    },
    subscribeToGoalChanges(listener) {
      goalChangeListeners.add(listener)
      return () => {
        goalChangeListeners.delete(listener)
      }
    },
    subscribeToCompletions(listener) {
      completionListeners.add(listener)
      return () => {
        completionListeners.delete(listener)
      }
    },
    subscribeToAttention(listener) {
      attentionListeners.add(listener)
      return () => {
        attentionListeners.delete(listener)
      }
    },
    subscribeToSidebarChanges(listener) {
      sidebarChangeListeners.add(listener)
      return () => {
        sidebarChangeListeners.delete(listener)
      }
    },
    subscribeToProjectChanges(listener) {
      projectChangeListeners.add(listener)
      return () => {
        projectChangeListeners.delete(listener)
      }
    },
    subscribeToMcpStatusChanges(listener) {
      mcpStatusChangedListeners.add(listener)
      return () => {
        mcpStatusChangedListeners.delete(listener)
      }
    },
    subscribeToComputerStatusChanges(listener) {
      computerStatusChangedListeners.add(listener)
      return () => {
        computerStatusChangedListeners.delete(listener)
      }
    },
    subscribeToProviderChanges(listener) {
      providerChangeListeners.add(listener)
      return () => providerChangeListeners.delete(listener)
    },
    subscribeToWeixinChanges(listener) {
      weixinChangeListeners.add(listener)
      return () => weixinChangeListeners.delete(listener)
    },
    subscribeToMateChanges(listener) {
      mateChangeListeners.add(listener)
      return () => mateChangeListeners.delete(listener)
    },
    subscribeToConfigChanges(listener) {
      configChangeListeners.add(listener)
      return () => configChangeListeners.delete(listener)
    },
    subscribeToClientStateChanges(listener) {
      clientStateChangeListeners.add(listener)
      return () => clientStateChangeListeners.delete(listener)
    },
    subscribeToSessionActivity(listener) {
      sessionActivityListeners.add(listener)
      return () => {
        sessionActivityListeners.delete(listener)
      }
    },
    subscribeToQueueChanges(listener) {
      queueChangeListeners.add(listener)
      return () => queueChangeListeners.delete(listener)
    },
    subscribeToElicitationChanges(listener) {
      elicitationChangeListeners.add(listener)
      return () => elicitationChangeListeners.delete(listener)
    },
    subscribeToSessionHistoryChanges(listener) {
      sessionHistoryListeners.add(listener)
      return () => sessionHistoryListeners.delete(listener)
    },
    subscribeToEngineEvents(listener) {
      engineEvents.add(listener)
      return () => {
        engineEvents.delete(listener)
      }
    },
    subscribeToEngineSummaries(listener) {
      engineSummaries.add(listener)
      return () => {
        engineSummaries.delete(listener)
      }
    },
    subscribeToEngineSessionChanges(listener) {
      engineSessionListeners.add(listener)
      return () => {
        engineSessionListeners.delete(listener)
      }
    },
    openSessionStream(sessionId, after, handlers) {
      const record: StreamRecord = {
        sessionId,
        handlers,
        pending: undefined,
        lastSeq: after,
        subscribeRevision: 0,
        snapshotRevision: -1,
        closed: false,
      }
      streams.set(sessionId, record)
      if (ready) {
        void subscribe(record)
      } else {
        void ensureConnection().catch((error: unknown) => {
          if (
            !reconnectEnabled &&
            !record.closed &&
            streams.get(sessionId) === record
          ) {
            streams.delete(sessionId)
            record.closed = true
            record.handlers.onError?.(error)
          }
        })
      }
      return {
        sessionId,
        close() {
          record.closed = true
          if (streams.get(sessionId) !== record) return
          streams.delete(sessionId)
          if (!ready) return
          void requestInternal("session/unsubscribe", { sessionId }).catch(
            () => {},
          )
        },
      }
    },
    answerPermission(permissionRequestId, result) {
      const responder = permissionResponders.get(permissionRequestId)
      if (responder === undefined) {
        throw new ApiRequestError(
          "The permission request is no longer pending.",
        )
      }
      if (!ready) {
        throw new ApiRequestError("Not connected to the server.")
      }
      permissionResponders.delete(permissionRequestId)
      send({ id: responder.id, result })
    },
    close() {
      closed = true
      permissionResponders.clear()
      clearBrowserOwners()
      for (const listener of attentionListeners) listener(undefined)
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer)
      if (heartbeatTimer !== undefined) clearTimeout(heartbeatTimer)
      if (heartbeatDeadline !== undefined) clearTimeout(heartbeatDeadline)
      reconnectTimer = undefined
      heartbeatTimer = undefined
      heartbeatDeadline = undefined
      const current = transport
      transport = undefined
      current?.close()
      for (const [id, pending] of inflight) {
        inflight.delete(id)
        pending.reject(new ApiRequestError("The client is closed."))
      }
    },
  }
}

function toApiRequestError(error: JsonRpcErrorObject): ApiRequestError {
  const data = error.data
  const code =
    typeof data === "object" && data !== null && "code" in data
      ? (data.code as ApiErrorCode)
      : undefined
  return new ApiRequestError(error.message, code, data, error.code)
}
