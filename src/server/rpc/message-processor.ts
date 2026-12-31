import type { ModelRoutePreviewer } from "../../protocol/model-routing.ts"
import {
  CURRENT_RPC_PROTOCOL_VERSION,
  type InitializeParams,
  type InitializeResponse,
  type ServerCapabilities,
} from "../../protocol/rpc-methods.ts"
import type { AssetAccessService } from "../asset-access.ts"
import type { BrowserControl } from "../browser-control.ts"
import { browserOwnerChangedMethod } from "../../protocol/rpc-wire.ts"
import type { ChatGPTConnections } from "../chatgpt-connections.ts"
import type { ClientStateStore } from "../client-state-store.ts"
import type { ComputerControl } from "../computer-control.ts"
// Injection mirrors createYakitoriHttpServer so the production wiring stage
// stays mechanical.
import type { ComputerPreviewService } from "../computer-preview.ts"
import { ConfigurationError } from "../config-errors.ts"
import type { EngineRegistry } from "../engine-registry.ts"
import { createSessionEventHub, type SessionEventHub } from "../event-hub.ts"
import type { McpService } from "../mcp-service.ts"
import type { MemoryService } from "../memory-service.ts"
import {
  consoleOperationalFailureReporter,
  type OperationalFailureReporter,
  reportOperationalFailure,
} from "../operational-errors.ts"
import {
  ApiErrorCode,
  type ApiListProvidersResponse,
  type ApiReadSubscriptionResponse,
  type ApiSubscriptionProvider,
} from "../protocol.ts"
import type { ProviderService } from "../provider-service.ts"
import { createRequestGate, type RequestGate } from "../request-gate.ts"
import type { SessionGoalService } from "../session-goal-handlers.ts"
import type { SpeechService } from "../speech/service.ts"
import type { ServerHandlers } from "../session-handler-contract.ts"
import type { ProjectStore } from "../sqlite-project-store.ts"
import {
  ConfigVersionConflictError,
  type UserConfigStore,
} from "../user-config.ts"
import type { SessionInteractions } from "../user-interactions.ts"
import type { WeixinService } from "../weixin/weixin-service.ts"
import { RpcConnectionState } from "./connection.ts"
import { ConnectionRpcGate } from "./connection-gate.ts"
import { parseInitializeParams } from "./initialize.ts"
import {
  errorResponse,
  INTERNAL_ERROR,
  INVALID_PARAMS,
  INVALID_REQUEST,
  type JsonRpcErrorResponse,
  type JsonRpcMessage,
  JsonRpcParseError,
  type JsonRpcRequest,
  type JsonRpcResponse,
  METHOD_NOT_FOUND,
  parseJsonRpcMessage,
  type RequestId,
  resultResponse,
  SERVER_OVERLOADED,
  serializeJsonRpcMessage,
} from "./messages.ts"
import {
  type RpcMethodContext,
  type RpcMethodDefinition,
  RpcMethodError,
  type RpcMethodOutcome,
} from "./method-types.ts"
import { rpcMethods } from "./methods.ts"
import {
  type PendingServerRequest,
  PendingServerRequests,
} from "./pending-requests.ts"
import { RequestSerializationQueues } from "./serialization.ts"
import {
  createSessionSubscriptions,
  type SessionSubscriptions,
} from "./subscriptions.ts"
import { RpcTraffic } from "./traffic.ts"

type Reply = (message: JsonRpcResponse | JsonRpcErrorResponse) => void

export type MessageProcessorOptions = Readonly<{
  assetAccess?: AssetAccessService
  computerControl?: ComputerControl
  browserControl?: BrowserControl
  computerPreview?: ComputerPreviewService
  speech?: SpeechService
  chatgpt?: ChatGPTConnections
  weixin?: WeixinService
  providerConfiguration?: ProviderService
  mcp?: McpService
  memory?: MemoryService
  interactions?: SessionInteractions
  engines?: EngineRegistry
  goals?: SessionGoalService
  handlers: ServerHandlers
  eventHub?: SessionEventHub
  projectStore?: ProjectStore
  providers?: () => Promise<ApiListProvidersResponse>
  previewModel?: ModelRoutePreviewer
  subscriptionUsage?: (
    provider: ApiSubscriptionProvider,
    refresh?: boolean,
  ) => Promise<ApiReadSubscriptionResponse>
  userConfig?: UserConfigStore
  clientState?: ClientStateStore
  availableProviders?: readonly string[]
  reportOperationalFailure?: OperationalFailureReporter
  userAgent?: string
  instanceId?: string
  protocolVersion?: number
  capabilities?: ServerCapabilities
  drainTimeoutMs?: number
  requestGate?: RequestGate
  diagnostics?: () => Readonly<Record<string, number>>
}>

export type ConnectionHandle = Readonly<{
  id: number
  send(text: string): void
  onMessage(listener: (text: string) => void): void
}>

type ConnectionRecord = {
  engineSubscriptions: Map<string, () => void>
  readonly state: RpcConnectionState
  readonly gate: ConnectionRpcGate
  readonly listeners: Set<(text: string) => void>
}

const defaultDrainTimeoutMs = 30_000

// Implementation safety boundary, not a product quota: at most this many
// client requests may be admitted-or-queued process-wide before new requests
// are rejected with SERVER_OVERLOADED (mirrors Codex's CHANNEL_CAPACITY = 128
// at transport/mod.rs). Responses and notifications are never rejected.
const maxInflightClientRequests = 128

// In-process C8-D1 message processor: one process-wide pending-request
// registry and one serialization-queues instance, with per-connection
// handshake state and gates. The WebSocket stage wraps ConnectionHandle.
export class MessageProcessor {
  readonly pendingServerRequests = new PendingServerRequests()

  private readonly goals: SessionGoalService | undefined
  private readonly handlers: ServerHandlers
  private readonly engines: EngineRegistry | undefined
  private readonly interactions: SessionInteractions | undefined
  private readonly chatgpt: ChatGPTConnections | undefined
  private readonly weixin: WeixinService | undefined
  private readonly providerConfiguration: ProviderService | undefined
  private readonly mcp: McpService | undefined
  private readonly memory: MemoryService | undefined
  private readonly projectStore: ProjectStore | undefined
  private readonly previewModel: ModelRoutePreviewer | undefined
  private readonly providers:
    | (() => Promise<ApiListProvidersResponse>)
    | undefined
  private readonly subscriptionUsage:
    | ((
        provider: ApiSubscriptionProvider,
        refresh?: boolean,
      ) => Promise<ApiReadSubscriptionResponse>)
    | undefined
  private readonly userConfig: UserConfigStore | undefined
  private readonly clientState: ClientStateStore | undefined
  private readonly computerControl: ComputerControl | undefined
  private readonly browserControl: BrowserControl | undefined
  private readonly computerPreview: ComputerPreviewService | undefined
  private readonly speech: SpeechService | undefined
  private readonly availableProviders: readonly string[] | undefined
  private readonly assetAccess: AssetAccessService | undefined
  private readonly reporter: OperationalFailureReporter
  private readonly userAgent: string
  private readonly instanceId: string | undefined
  private readonly protocolVersion: number
  private readonly capabilities: ServerCapabilities | undefined
  private readonly drainTimeoutMs: number
  private readonly requestGate: RequestGate
  private readonly diagnosticsSource: () => Readonly<Record<string, number>>
  private readonly serializationQueues = new RequestSerializationQueues()
  private readonly subscriptions: SessionSubscriptions
  private readonly methods: ReadonlyMap<string, RpcMethodDefinition>
  private readonly connections = new Map<number, ConnectionRecord>()
  private nextConnectionId = 1
  private admittedRequests = 0
  private inflightClientRequests = 0
  private peakInflightClientRequests = 0
  private readonly traffic = new RpcTraffic()

  constructor(options: MessageProcessorOptions) {
    this.goals = options.goals
    this.handlers = options.handlers
    this.engines = options.engines
    this.interactions = options.interactions
    this.providerConfiguration = options.providerConfiguration
    this.chatgpt = options.chatgpt
    this.weixin = options.weixin
    this.mcp = options.mcp
    this.memory = options.memory
    this.projectStore = options.projectStore
    this.previewModel = options.previewModel
    this.providers = options.providers
    this.subscriptionUsage = options.subscriptionUsage
    this.userConfig = options.userConfig
    this.clientState = options.clientState
    this.computerControl = options.computerControl
    this.browserControl = options.browserControl
    this.computerPreview = options.computerPreview
    this.speech = options.speech
    this.assetAccess = options.assetAccess
    this.availableProviders = options.availableProviders
    this.reporter =
      options.reportOperationalFailure ?? consoleOperationalFailureReporter
    this.userAgent = options.userAgent ?? "yakitori"
    this.instanceId = options.instanceId
    this.protocolVersion =
      options.protocolVersion ?? CURRENT_RPC_PROTOCOL_VERSION
    this.capabilities = options.capabilities
    this.drainTimeoutMs = options.drainTimeoutMs ?? defaultDrainTimeoutMs
    this.requestGate = options.requestGate ?? createRequestGate()
    this.diagnosticsSource = options.diagnostics ?? (() => ({}))
    const eventHub =
      options.eventHub ??
      createSessionEventHub({ reportOperationalFailure: this.reporter })
    this.subscriptions = createSessionSubscriptions({
      handlers: options.handlers,
      eventHub,
      notify: (connectionId, method, params) =>
        this.notify(connectionId, method, params),
      sendRequest: (connectionId, request) =>
        this.sendServerRequest(connectionId, request),
      pendingRequests: this.pendingServerRequests,
      reportOperationalFailure: this.reporter,
    })
    this.methods = new Map(rpcMethods.map((entry) => [entry.method, entry]))
  }

  openConnection(): ConnectionHandle {
    const id = this.nextConnectionId++
    const record: ConnectionRecord = {
      engineSubscriptions: new Map(),
      state: new RpcConnectionState(),
      gate: new ConnectionRpcGate(),
      listeners: new Set(),
    }
    this.connections.set(id, record)
    return {
      id,
      send: (text) => this.receive(id, text),
      onMessage: (listener) => {
        record.listeners.add(listener)
      },
    }
  }

  // Closes the gate, releases queued work without polling it, removes the
  // connection's subscriptions, then drains admitted requests. The
  // subscription sweep runs again after the drain: a subscribe admitted just
  // before the gate closed can register its hub subscriber during the drain,
  // after the first sweep, and would otherwise leak (the removal is
  // idempotent).
  async closeConnection(id: number): Promise<"drained" | "timedOut"> {
    const connection = this.connections.get(id)
    if (connection === undefined) return "drained"
    this.subscriptions.removeConnection(id)
    const drain = connection.gate.shutdown(this.drainTimeoutMs)
    this.serializationQueues.discardClosed()
    const [drained, preview] = await Promise.allSettled([
      drain,
      this.computerPreview?.stopConnection(id),
    ])
    this.subscriptions.removeConnection(id)
    for (const close of connection.engineSubscriptions.values()) close()
    connection.engineSubscriptions.clear()
    this.connections.delete(id)
    if (preview.status === "rejected") throw preview.reason
    if (drained.status === "rejected") throw drained.reason
    return drained.value
  }

  private receive(connectionId: number, text: string): void {
    const connection = this.connections.get(connectionId)
    if (connection === undefined) return
    const receivedAt = performance.now()
    let message: JsonRpcMessage
    try {
      message = parseJsonRpcMessage(text)
    } catch (error) {
      if (error instanceof JsonRpcParseError) {
        // The id is unknowable on malformed input; JSON-RPC reports it as null.
        const response = JSON.stringify({
          id: null,
          error: { code: error.code, message: error.message },
        })
        this.traffic.receive(text)
        this.traffic.send(response)
        this.emit(connection, response)
        return
      }
      throw error
    }
    if ("method" in message && "id" in message) {
      this.dispatchRequest(connectionId, connection, message, receivedAt, text)
      return
    }
    this.traffic.receive(text)
    // Client notifications need no answer. Unknown notifications are ignored.
    if ("method" in message) return
    // Responses resolve process-wide pending server→client requests; any
    // connection may answer.
    if ("error" in message) {
      this.pendingServerRequests.reject(message.id, message.error)
      return
    }
    this.pendingServerRequests.resolve(message.id, message.result)
  }

  private dispatchRequest(
    connectionId: number,
    connection: ConnectionRecord,
    request: JsonRpcRequest,
    receivedAt: number,
    raw: string,
  ): void {
    const entry = this.methods.get(request.method)
    // Only registered method names may enter telemetry. Diagnostic reads
    // share admission limits but must not create their own dashboard traffic.
    const name =
      request.method === "initialize"
        ? "initialize"
        : (entry?.method ?? "(unknown)")
    const traffic =
      name === "server/diagnostics"
        ? undefined
        : this.traffic.receive(raw, name)
    const reply: Reply = (message) => {
      const text = serializeJsonRpcMessage(message)
      if (traffic) {
        this.traffic.respond(
          traffic,
          text,
          performance.now() - receivedAt,
          "error" in message ? message.error.code : undefined,
        )
      }
      this.emit(connection, text)
    }
    // A request counts until its handler settles or queued work is discarded.
    // Past the bound, new requests are rejected immediately so a flood cannot
    // queue without limit.
    if (this.admittedRequests >= maxInflightClientRequests) {
      reply(
        errorResponse(
          request.id,
          SERVER_OVERLOADED,
          "Server overloaded; retry later.",
        ),
      )
      return
    }
    this.admittedRequests++
    if (traffic) {
      this.inflightClientRequests++
      this.peakInflightClientRequests = Math.max(
        this.peakInflightClientRequests,
        this.inflightClientRequests,
      )
    }
    const settle = (): void => {
      this.admittedRequests--
      if (traffic) this.inflightClientRequests--
    }
    const discard = (): void => {
      if (traffic) traffic.discarded++
      settle()
    }
    if (request.method === "initialize") {
      this.handleInitialize(connectionId, connection, request, reply)
      settle()
      return
    }
    if (!connection.state.initialized) {
      reply(errorResponse(request.id, INVALID_REQUEST, "Not initialized"))
      settle()
      return
    }
    if (entry === undefined) {
      reply(
        errorResponse(
          request.id,
          METHOD_NOT_FOUND,
          `Unknown method: ${request.method}`,
        ),
      )
      settle()
      return
    }
    if (
      entry.experimental === true &&
      connection.state.capabilities?.experimentalApi !== true
    ) {
      reply(
        errorResponse(
          request.id,
          INVALID_REQUEST,
          `${request.method} requires the experimental API capability.`,
        ),
      )
      settle()
      return
    }
    const context: RpcMethodContext = {
      ...(this.engines === undefined ? {} : { engines: this.engines }),
      ...(this.interactions === undefined
        ? {}
        : { interactions: this.interactions }),
      ...(this.mcp === undefined ? {} : { mcp: this.mcp }),
      ...(this.memory === undefined ? {} : { memory: this.memory }),
      ...(this.chatgpt === undefined ? {} : { chatgpt: this.chatgpt }),
      ...(this.weixin === undefined ? {} : { weixin: this.weixin }),
      ...(this.providerConfiguration === undefined
        ? {}
        : { providerConfiguration: this.providerConfiguration }),
      connectionId,
      engineSubscriptions: connection.engineSubscriptions,
      notify: (method, params) => this.notify(connectionId, method, params),
      ...(this.goals && { goals: this.goals }),
      handlers: this.handlers,
      subscriptions: this.subscriptions,
      projectStore: this.projectStore,
      providers: this.providers,
      previewModel: this.previewModel,
      subscriptionUsage: this.subscriptionUsage,
      userConfig: this.userConfig,
      clientState: this.clientState,
      ...(this.computerControl === undefined
        ? {}
        : { computerControl: this.computerControl }),
      ...(this.browserControl === undefined
        ? {}
        : { browserControl: this.browserControl }),
      ...(this.computerPreview === undefined
        ? {}
        : { computerPreview: this.computerPreview }),
      ...(this.speech === undefined ? {} : { speech: this.speech }),
      ...(this.assetAccess === undefined
        ? {}
        : { assetAccess: this.assetAccess }),
      availableProviders: this.availableProviders,
      diagnostics: () => ({
        gauges: {
          ...this.diagnosticsSource(),
          rpc_connections: this.connections.size,
          rpc_inflight_requests: this.inflightClientRequests,
          rpc_peak_inflight_requests: this.peakInflightClientRequests,
          rpc_inflight_limit: maxInflightClientRequests,
          rpc_queued_requests: this.serializationQueues.pendingCount,
          pending_server_requests: this.pendingServerRequests.size,
        },
        rpc: this.traffic.snapshot(),
      }),
      broadcastNotification: (method, params) =>
        this.broadcastNotification(method, params),
    }
    const queuedAt = performance.now()
    const runUnderGate = async (): Promise<void> => {
      traffic?.start(performance.now() - queuedAt)
      try {
        if (entry.shutdownContinuation && !this.requestGate.accepting) {
          // Still owned and drained by the connection gate below. Closing new
          // work must not prevent an admitted Turn from receiving its replies.
          await this.invoke(entry, request, context, reply)
          return
        }
        const admitted = await this.requestGate.run(() =>
          this.invoke(entry, request, context, reply),
        )
        if (!admitted.accepted)
          reply(
            errorResponse(
              request.id,
              INTERNAL_ERROR,
              "Server is shutting down.",
            ),
          )
      } finally {
        settle()
      }
    }
    const scope = entry.scope(request.params)
    if (scope === undefined) {
      // Unserialized methods spawn directly under the connection gate
      // (Codex's message_processor: no scope, no queue).
      if (!connection.gate.submit(runUnderGate)) discard()
      return
    }
    // The gate admits the request when the serialization queue polls it:
    // queued work of a closed connection is skipped, while admitted work runs
    // to completion so closeConnection drains it.
    this.serializationQueues.enqueue(
      scope,
      () =>
        new Promise<void>((resolve) => {
          const admitted = connection.gate.submit(async () => {
            try {
              await runUnderGate()
            } finally {
              resolve()
            }
          })
          if (!admitted) {
            discard()
            resolve()
          }
        }),
      connection.gate,
      // Rust drops the queued future's request guard without polling it.
      // JavaScript needs an explicit release for the same ownership boundary.
      discard,
    )
  }

  private async invoke(
    entry: RpcMethodDefinition,
    request: JsonRpcRequest,
    context: RpcMethodContext,
    reply: Reply,
  ): Promise<void> {
    let outcome: RpcMethodOutcome
    try {
      outcome = await entry.invoke(request.params, context)
    } catch (error) {
      reply(this.errorMessageFor(request.id, request.method, error))
      return
    }
    reply(resultResponse(request.id, outcome.result))
    if (outcome.afterResponse === undefined) return
    // The replay chain runs detached from the gate and the serialization
    // queue: a multi-page replay must not block same-session methods behind
    // the subscribe, and keeping it outside the gate keeps closeConnection
    // bounded. The response precedes replay notifications because the emit
    // above is synchronous; the subscription's closed flag (set by
    // closeConnection's subscription sweep) stops a replay whose connection
    // went away.
    void outcome.afterResponse().then(undefined, (error: unknown) => {
      reportOperationalFailure(this.reporter, {
        component: "message-processor",
        operation: `${request.method}:after-response`,
        cause: error,
      })
    })
  }

  private handleInitialize(
    connectionId: number,
    connection: ConnectionRecord,
    request: JsonRpcRequest,
    reply: Reply,
  ): void {
    if (connection.state.initialized) {
      reply(errorResponse(request.id, INVALID_REQUEST, "Already initialized"))
      return
    }
    let params: InitializeParams
    try {
      params = parseInitializeParams(request.params)
    } catch (error) {
      if (error instanceof RpcMethodError) {
        reply(
          errorResponse(request.id, error.rpcCode, error.message, error.data),
        )
        return
      }
      throw error
    }
    connection.state.markInitialized({
      experimentalApi: params.capabilities?.experimentalApi ?? false,
      optOutNotificationMethods: new Set(
        params.capabilities?.optOutNotificationMethods ?? [],
      ),
    })
    reply(
      resultResponse(request.id, {
        userAgent: this.userAgent,
        platformFamily: process.platform === "win32" ? "windows" : "unix",
        platformOs: process.platform,
        protocolVersion: this.protocolVersion,
        ...(this.instanceId === undefined
          ? {}
          : { instanceId: this.instanceId }),
        ...(this.capabilities === undefined
          ? {}
          : { capabilities: this.capabilities }),
      } satisfies InitializeResponse),
    )
    if (this.browserControl)
      for (const change of this.browserControl.owners())
        this.notify(connectionId, browserOwnerChangedMethod, change)
  }

  private errorMessageFor(
    id: RequestId,
    method: string,
    error: unknown,
  ): ReturnType<typeof errorResponse> {
    if (error instanceof RpcMethodError) {
      return errorResponse(id, error.rpcCode, error.message, error.data)
    }
    if (error instanceof ConfigVersionConflictError) {
      return errorResponse(id, -32009, error.message, {
        code: ApiErrorCode.Conflict,
      })
    }
    if (error instanceof ConfigurationError) {
      return errorResponse(id, INVALID_PARAMS, error.message, {
        code: ApiErrorCode.InvalidInput,
        configurationError: error.code,
        ...(error.path === undefined ? {} : { path: error.path }),
        ...(error.range === undefined ? {} : { range: error.range }),
      })
    }
    reportOperationalFailure(this.reporter, {
      component: "message-processor",
      operation: method,
      cause: error,
    })
    return errorResponse(id, INTERNAL_ERROR, "Unexpected server error.", {
      code: ApiErrorCode.InternalError,
    })
  }

  private notify(connectionId: number, method: string, params: unknown): void {
    const connection = this.connections.get(connectionId)
    if (connection === undefined) return
    if (connection.state.capabilities?.optOutNotificationMethods.has(method)) {
      return
    }
    this.emitMessage(connection, { method, params })
  }

  // Resource-wide notifications (project/changed) go to every initialized
  // connection, honoring each connection's notification opt-outs.
  broadcastNotification(method: string, params: unknown): void {
    for (const [connectionId, connection] of this.connections) {
      if (!connection.state.initialized) continue
      this.notify(connectionId, method, params)
    }
  }

  // Server→client requests are not notifications: they bypass the opt-out
  // list so an approval prompt always reaches subscribed clients.
  private sendServerRequest(
    connectionId: number,
    request: PendingServerRequest,
  ): void {
    const connection = this.connections.get(connectionId)
    if (connection === undefined) return
    this.emitMessage(connection, {
      id: request.id,
      method: request.method,
      ...(request.params === undefined ? {} : { params: request.params }),
    })
  }

  private emitMessage(
    connection: ConnectionRecord,
    message: Extract<JsonRpcMessage, { method: string }>,
  ): void {
    const text = serializeJsonRpcMessage(message)
    this.traffic.send(text, message.method)
    this.emit(connection, text)
  }

  private emit(connection: ConnectionRecord, text: string): void {
    for (const listener of connection.listeners) listener(text)
  }
}
