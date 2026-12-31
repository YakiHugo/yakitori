import type { ModelRoutePreviewer } from "../../protocol/model-routing.ts"
import type { ApplicationResult } from "../application-result.ts"
import type { AssetAccessService } from "../asset-access.ts"
import type { BrowserControl } from "../browser-control.ts"
import type { ChatGPTConnections } from "../chatgpt-connections.ts"
import type { ClientStateStore } from "../client-state-store.ts"
import type { ComputerControl } from "../computer-control.ts"
import type { ComputerPreviewService } from "../computer-preview.ts"
import type { EngineRegistry } from "../engine-registry.ts"
import type { McpService } from "../mcp-service.ts"
import type { MemoryService } from "../memory-service.ts"
import {
  ApiErrorCode,
  type ApiListProvidersResponse,
  type ApiReadSubscriptionResponse,
  type ApiServerDiagnostics,
  type ApiSubscriptionProvider,
} from "../protocol.ts"
import type { ProviderService } from "../provider-service.ts"
import type { SessionGoalService } from "../session-goal-handlers.ts"
import type { SpeechService } from "../speech/service.ts"
import type { ServerHandlers } from "../session-handler-contract.ts"
import type { ProjectStore } from "../sqlite-project-store.ts"
import type { UserConfigStore } from "../user-config.ts"
import type { SessionInteractions } from "../user-interactions.ts"
import type { WeixinService } from "../weixin/weixin-service.ts"
import { INTERNAL_ERROR, INVALID_PARAMS } from "./messages.ts"
import type { RequestSerializationScope } from "./serialization.ts"
import type { SessionSubscriptions } from "./subscriptions.ts"

export type RpcMethodOutcome = Readonly<{
  result: unknown
  // Runs after the response frame is sent, detached from the connection gate
  // and the serialization queue: session/open uses it so the snapshot
  // response precedes the replay notification chain on the wire, and a slow
  // multi-page replay must not hold the session queue (it honors the
  // subscription's closed flag instead).
  afterResponse?: () => Promise<void>
}>

export type RpcMethodContext = Readonly<{
  assetAccess?: AssetAccessService
  computerControl?: ComputerControl
  browserControl?: BrowserControl
  computerPreview?: ComputerPreviewService
  speech?: SpeechService
  mcp?: McpService
  memory?: MemoryService
  providerConfiguration?: ProviderService
  chatgpt?: ChatGPTConnections
  weixin?: WeixinService
  interactions?: SessionInteractions
  engines?: EngineRegistry
  goals?: SessionGoalService
  engineSubscriptions: Map<string, () => void>
  notify(method: string, params: unknown): void
  connectionId: number
  handlers: ServerHandlers
  subscriptions: SessionSubscriptions
  projectStore: ProjectStore | undefined
  providers: (() => Promise<ApiListProvidersResponse>) | undefined
  previewModel?: ModelRoutePreviewer | undefined
  subscriptionUsage:
    | ((
        provider: ApiSubscriptionProvider,
        refresh?: boolean,
      ) => Promise<ApiReadSubscriptionResponse>)
    | undefined
  userConfig: UserConfigStore | undefined
  clientState: ClientStateStore | undefined
  availableProviders: readonly string[] | undefined
  diagnostics(): Pick<ApiServerDiagnostics, "gauges" | "rpc">
  // Emits a server→client notification to every initialized connection.
  broadcastNotification(method: string, params: unknown): void
}>

export type RpcMethodDefinition = Readonly<{
  method: string
  experimental?: boolean
  // Existing-turn replies and connection/control maintenance are not new work.
  // They remain available while process admission is closed and turns drain.
  shutdownContinuation?: boolean
  // An undefined scope means the method is unserialized (Codex
  // serialization: None): it still runs under the connection gate but skips
  // the serialization queues entirely.
  scope(params: unknown): RequestSerializationScope | undefined
  invoke(params: unknown, context: RpcMethodContext): Promise<RpcMethodOutcome>
}>

// Error path for method invocation: carries the JSON-RPC error the client
// receives; for handler failures `data.code` preserves the ApiErrorCode.
export class RpcMethodError extends Error {
  readonly rpcCode: number
  readonly data?: unknown

  constructor(rpcCode: number, message: string, data?: unknown) {
    super(message)
    this.name = "RpcMethodError"
    this.rpcCode = rpcCode
    if (data !== undefined) this.data = data
  }
}

export function adaptHandlerResult<T>(result: ApplicationResult<T>): T {
  if (result.ok) return result.value
  const { error } = result
  const rpcCode =
    error.code === ApiErrorCode.InvalidInput ||
    error.code === ApiErrorCode.InvalidCursor
      ? INVALID_PARAMS
      : INTERNAL_ERROR
  throw new RpcMethodError(rpcCode, error.message, {
    code: error.code,
    ...(error.details === undefined ? {} : { details: error.details }),
  })
}

export function requireParamsRecord(
  params: unknown,
  method: string,
): Record<string, unknown> {
  if (isRecord(params)) return params
  throw invalidParams(`${method} params must be an object.`)
}

export function invalidParams(message: string): RpcMethodError {
  return new RpcMethodError(INVALID_PARAMS, message, {
    code: ApiErrorCode.InvalidInput,
  })
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
