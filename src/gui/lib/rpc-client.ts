import type { ClientStateChangedNotification } from "../../protocol/client-state.ts"
import type {
  EngineSessionChange,
  EngineSessionSummary,
} from "../../protocol/engine.ts"
import packageJson from "../../../package.json" with { type: "json" }
import type { ApiErrorCode } from "../../protocol/application.ts"
import type { ComputerUseStatus } from "../../protocol/connections.ts"
import type { BrowserOwner } from "../../protocol/desktop-browser.ts"
import type { AppSessionEventEnvelope } from "../../protocol/events.ts"
import type { LiveSessionEvent } from "../../protocol/live-events.ts"
import {
  type JsonRpcErrorObject,
  type JsonRpcMessage,
  JsonRpcParseError,
  parseJsonRpcMessage,
  type RequestId,
  SERVER_OVERLOADED,
} from "../../protocol/rpc-messages.ts"
import type {
  BrowserOwnerChangedNotification,
  GoalChangedNotification,
  McpStatusChangedNotification,
  ProjectChangedNotification,
  RpcMethodParams,
  RpcMethodResponses,
  SessionCompletedNotification,
  SessionEventNotification,
  SessionPermissionRequestParams,
  SessionPermissionRequestResult,
  SessionSubscriptionErrorNotification,
  SidebarChangedNotification,
} from "../../protocol/rpc-methods.ts"
import {
  browserOwnerChangedMethod,
  clientStateChangedMethod,
  computerStatusChangedMethod,
  configChangedMethod,
  goalChangedMethod,
  mcpStatusChangedMethod,
  projectChangedMethod,
  providerConfigurationChangedMethod,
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
} from "../../protocol/rpc-wire.ts"
import type { SessionStreamSnapshot } from "./session-turn-history.ts"

export class ApiRequestError extends Error {
  readonly code: ApiErrorCode | undefined
  readonly data: unknown
  readonly rpcCode: number | undefined

  constructor(
    message: string,
    code?: ApiErrorCode,
    data?: unknown,
    rpcCode?: number,
  ) {
    super(message)
    this.name = "ApiRequestError"
    this.code = code
    this.data = data
    this.rpcCode = rpcCode
  }

  get overloaded(): boolean {
    return this.rpcCode === SERVER_OVERLOADED
  }
}

export function rpcUrl(apiBase: string): string {
  const url = new URL(apiBase)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  url.pathname = websocketRpcPath
  url.search = ""
  url.hash = ""
  return url.toString()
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
  request<M extends AppMethod>(
    method: M,
    params: RpcMethodParams[M],
  ): Promise<RpcMethodResponses[M]>
  openSessionStream(
    sessionId: string,
    after: number,
    handlers: SessionStreamHandlers,
  ): SessionStream
  // Registers a listener for server-broadcast project/changed notifications;
  // returns the unsubscribe function.
  subscribeToSidebarChanges(
    listener: (notification: SidebarChangedNotification) => void,
  ): () => void
  subscribeToProjectChanges(
    listener: (notification: ProjectChangedNotification) => void,
  ): () => void
  // Server-broadcast MCP connection-state changes for a session; refetch
  // mcp/status to read the new state.
  subscribeToMcpStatusChanges(
    listener: (notification: McpStatusChangedNotification) => void,
  ): () => void
  subscribeToComputerStatusChanges(
    listener: (status: ComputerUseStatus) => void,
  ): () => void
  // Server-broadcast session activity. `undefined` means the connection
  // re-initialized and the current active set is unknown: refetch lists.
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
  // Answers the pending session/permission/request for this permission;
  // throws when no answer channel is open (e.g. already answered, or the
  // request pruned while disconnected).
  answerPermission(
    permissionRequestId: string,
    result: SessionPermissionRequestResult,
  ): void
  close(): void
}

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
const connectionTimeoutMs = 10_000
const heartbeatIntervalMs = 15_000
const heartbeatTimeoutMs = 10_000
// Bound acknowledgement waiting, not server execution. These operations carry
// stable request IDs; a timeout remains an unknown outcome, never a rejection.
const inputAcknowledgementTimeoutMs = 30_000

// One client per API origin: the store asks for the client on every action so
// tests can substitute a fake between runs without resetting module state.
const clients = new Map<string, AppRpcClient>()

export function getAppRpcClient(apiBase: string): AppRpcClient {
  const existing = clients.get(apiBase)
  if (existing !== undefined) return existing
  // The settings dashboard reads server/diagnostics on this same connection.
  const client = createAppRpcClient({ apiBase, experimentalApi: true })
  clients.set(apiBase, client)
  return client
}

export function createAppRpcClient(options: {
  readonly apiBase: string
  readonly version?: string
  readonly clientName?: string
  readonly experimentalApi?: boolean
}): AppRpcClient {
  const url = rpcUrl(options.apiBase)
  let socket: WebSocket | undefined
  let ready = false
  let initializedOnce = false
  let closed = false
  let connecting: Promise<void> | undefined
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
  // Answer channels for server→client permission requests, keyed by
  // permissionRequestId; ids are process-global on the server, so a responder
  // stays valid across reconnects until answered or pruned.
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

  function send(frame: unknown): void {
    socket?.send(JSON.stringify(frame))
  }

  function clearBrowserOwners(): void {
    for (const tabId of browserOwners.keys()) {
      browserOwners.delete(tabId)
      for (const listener of browserOwnerListeners)
        listener({ tabId, owner: null })
    }
  }

  function ensureConnection(): Promise<void> {
    if (closed) {
      return Promise.reject(new ApiRequestError("The client is closed."))
    }
    if (ready) return Promise.resolve()
    connecting ??= open()
    return connecting
  }

  function open(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url)
      socket = ws
      let settled = false
      const connectionDeadline = setTimeout(() => {
        fail(new ApiRequestError("The connection to the server timed out."))
        dropSocket(ws)
      }, connectionTimeoutMs)
      const fail = (error: unknown): void => {
        if (settled) return
        settled = true
        clearTimeout(connectionDeadline)
        connecting = undefined
        reject(
          error instanceof Error
            ? error
            : new ApiRequestError("Could not connect to the server."),
        )
      }
      ws.addEventListener("open", () => {
        if (socket !== ws) return
        // The handshake runs over the same correlation as every request.
        sendInitialize(
          ws,
          () => {
            settled = true
            clearTimeout(connectionDeadline)
            resolve()
          },
          fail,
          () => settled,
        )
      })
      ws.addEventListener("error", () => {
        fail(undefined)
        dropSocket(ws)
      })
      ws.addEventListener("close", () => {
        fail(undefined)
        onSocketClosed(ws)
      })
      ws.addEventListener("message", (event) => {
        if (socket !== ws) return
        onMessage(typeof event.data === "string" ? event.data : "")
      })
    })
  }

  function sendInitialize(
    ws: WebSocket,
    resolve: () => void,
    fail: (error: unknown) => void,
    settled: () => boolean,
  ): void {
    const id = 0
    inflight.set(id, {
      resolve: () => {
        if (settled()) return
        ready = true
        reconnectAttempt = 0
        connecting = undefined
        inflight.delete(id)
        if (initializedOnce) {
          const previousStreams = [...streams.values()]
          // A replacement rollout can outgrow the old sequence while offline.
          // Rebuild every cached history before resuming instead of guessing
          // whether an unseen reset occurred from its sequence watermark.
          for (const listener of sessionHistoryListeners) listener(undefined)
          for (const record of previousStreams) resetStreamHistory(record)
          for (const listener of providerChangeListeners) listener()
          for (const listener of configChangeListeners) listener()
          for (const listener of clientStateChangeListeners) listener(undefined)
          for (const listener of goalChangeListeners) listener(undefined)
          for (const listener of elicitationChangeListeners) listener(undefined)
          for (const listener of sidebarChangeListeners) listener({})
          for (const listener of sessionActivityListeners) listener(undefined)
          for (const listener of engineSessionListeners) listener(undefined)
        } else resubscribeAll()
        initializedOnce = true
        scheduleHeartbeat(ws)
        resolve()
      },
      reject: (error) => {
        fail(error)
        dropSocket(ws)
      },
    })
    ws.send(
      JSON.stringify({
        id,
        method: "initialize",
        params: {
          clientInfo: {
            name: options.clientName ?? "yakitori-gui",
            version: options.version ?? packageJson.version,
          },
          capabilities: options.experimentalApi
            ? { experimentalApi: true }
            : {},
        },
      }),
    )
  }

  function onSocketClosed(ws: WebSocket): void {
    if (socket !== ws) return
    socket = undefined
    ready = false
    clearBrowserOwners()
    if (heartbeatTimer !== undefined) clearTimeout(heartbeatTimer)
    if (heartbeatDeadline !== undefined) clearTimeout(heartbeatDeadline)
    heartbeatTimer = undefined
    heartbeatDeadline = undefined
    const lost = new ApiRequestError("The connection to the server was lost.")
    for (const [id, pending] of inflight) {
      inflight.delete(id)
      pending.reject(lost)
    }
    if (closed) return
    for (const record of streams.values()) {
      if (!record.closed) record.handlers.onDisconnected?.(lost)
    }
    // Bounded backoff: the delay growth is capped, attempts are not.
    const delay = Math.min(
      reconnectBaseDelayMs * 2 ** reconnectAttempt,
      reconnectMaxDelayMs,
    )
    reconnectAttempt += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      void ensureConnection().catch(() => {})
    }, delay)
  }

  function dropSocket(ws: WebSocket): void {
    if (socket !== ws) return
    onSocketClosed(ws)
    ws.close()
  }

  function scheduleHeartbeat(ws: WebSocket): void {
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = undefined
      if (socket !== ws || !ready) return
      heartbeatDeadline = setTimeout(() => dropSocket(ws), heartbeatTimeoutMs)
      const answered = () => {
        if (socket !== ws) return
        if (heartbeatDeadline !== undefined) clearTimeout(heartbeatDeadline)
        heartbeatDeadline = undefined
        scheduleHeartbeat(ws)
      }
      void request("server/ping", {}).then(answered, (error: unknown) => {
        // A busy server still answered. Keep existing requests on this socket.
        if (error instanceof ApiRequestError && error.overloaded) answered()
        else dropSocket(ws)
      })
    }, heartbeatIntervalMs)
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
    // The store learns about the permission through the permission.requested
    // transient; this frame only opens the answer channel.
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
      // The replay form of a still-pending permission; the store consumes it
      // as the same permission.requested transient the SSE stream produced.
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
    // A global listener may have replaced the stream with a new one. Only
    // reset the surviving subscription; a replacement already starts at 0.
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
      const response = await request(
        "session/open",
        { sessionId: record.sessionId },
        () => {
          // A second WebSocket frame can be delivered before the request's
          // promise continuation runs. Start buffering at the response frame.
          if (isCurrent()) record.snapshotRevision = revision
        },
      )
      if (!isCurrent()) return
      // A reset broadcast can be missed while disconnected. A cursor beyond
      // the authoritative snapshot proves that this history was replaced.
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
      // A dropped connection is not terminal: the stream stays registered and
      // the next successful handshake re-subscribes it.
      if (!ready) return
      streams.delete(record.sessionId)
      record.closed = true
      if (record.snapshotRevision === revision)
        void request("session/unsubscribe", {
          sessionId: record.sessionId,
        }).catch(() => {})
      record.handlers.onError?.(error)
    }
  }

  async function request<M extends AppMethod>(
    method: M,
    params: RpcMethodParams[M],
    onResponse?: () => void,
  ): Promise<RpcMethodResponses[M]> {
    await ensureConnection()
    // The connection may close between the awaited handshake and this
    // continuation. Registering a request after that close would leave it
    // pending forever because the close sweep has already run.
    const ws = socket
    if (!ready || ws?.readyState !== WebSocket.OPEN) {
      throw new ApiRequestError("The connection to the server was lost.")
    }
    const id = nextId++
    return new Promise<RpcMethodResponses[M]>((resolve, reject) => {
      const deadline =
        method === "session/input" ||
        method === "session/input/queue" ||
        method === "session/input/steer" ||
        method === "session/question/answer"
          ? setTimeout(() => {
              inflight.delete(id)
              reject(
                new ApiRequestError(
                  "Input acknowledgement timed out; delivery is unknown.",
                ),
              )
            }, inputAcknowledgementTimeoutMs)
          : undefined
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
        ws.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        clearTimeout(deadline)
        inflight.delete(id)
        reject(error)
        dropSocket(ws)
      }
    })
  }

  return {
    request,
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
      // When the socket is still connecting, the post-handshake
      // resubscribeAll picks the record up; subscribing here too would send
      // the session/open request twice.
      if (ready) {
        void subscribe(record)
      } else {
        void ensureConnection().catch(() => {})
      }
      return {
        sessionId,
        close() {
          record.closed = true
          if (streams.get(sessionId) !== record) return
          streams.delete(sessionId)
          if (!ready) return
          // Best-effort server-side teardown; the response is uninteresting.
          void request("session/unsubscribe", { sessionId }).catch(() => {})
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
      clearBrowserOwners()
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer)
      if (heartbeatTimer !== undefined) clearTimeout(heartbeatTimer)
      if (heartbeatDeadline !== undefined) clearTimeout(heartbeatDeadline)
      const current = socket
      socket = undefined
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
