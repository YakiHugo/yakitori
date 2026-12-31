import { createHash } from "node:crypto"
import type {
  ModelRequest,
  ModelTarget,
  ModelWireApi,
  StreamFn,
  ToolWireProtocol,
} from "./model.ts"
import {
  createModelRequestStream,
  type ModelRequestOptions,
  type ModelRequestPolicy,
} from "./model-request.ts"
import type { ModelsManager } from "./models-manager.ts"
import { createStaticModelsManager } from "./models-manager.ts"

export type ProviderToolCapabilities = Readonly<{
  supportsCustomTools: boolean
  nativeDeferredProtocol?: Extract<
    ToolWireProtocol,
    "anthropic_deferred" | "openai_deferred" | "gemini_deferred"
  >
  eagerTools?: boolean
}>

export type ModelProviderCapabilities = Readonly<{
  compactionStrategy?: Readonly<{
    replacement: "native_window" | "checkpoint_only"
    maxAttempts?: number
  }>
  // Opt in only for an endpoint whose native PDF support is known.
  nativePdf?: boolean
  // Endpoint upper bound; model capabilities may only narrow it.
  tools?: ProviderToolCapabilities
}>

export type ModelProviderInfo = Readonly<{
  id: string
  serviceId?: string
  wireApi: ModelWireApi
  capabilities: ModelProviderCapabilities
  retry?: Omit<ModelRequestOptions, "wireApi" | "streamIdleTimeoutMs">
  streamIdleTimeoutMs?: number
}>

export type ModelClientSession = {
  // Captured with this Turn's transport and capabilities, including after reload.
  readonly models: ModelsManager
  readonly serviceId?: string
  readonly wireApi?: ModelWireApi
  readonly compactionStrategy?: ModelProviderCapabilities["compactionStrategy"]
  readonly continuationScope?: string
  readonly nativePdf?: boolean
  readonly toolCapabilities?: ProviderToolCapabilities
  readonly stream: StreamFn
  // Optional, non-generating request preparation. Caller accounts its usage.
  readonly warmup?: StreamFn
  close(): void | Promise<void>
}

// Session-scoped transport owner. Each startTurn call captures a provider and
// creates fresh Turn-scoped connection/retry state.
export type ModelClient = {
  hasProvider(provider: string): boolean
  models(provider: string): ModelsManager
  startTurn(provider: string, policy?: ModelRequestPolicy): ModelClientSession
  close(): void | Promise<void>
}

export type ModelProvider = {
  readonly info: ModelProviderInfo
  readonly models: ModelsManager
  startTurn(policy?: ModelRequestPolicy): ModelClientSession
  // Called after captured Turns and catalog operations settle. Join any
  // provider-owned background work before releasing shared resources.
  close?(): void | Promise<void>
}

export type ModelAttemptContext = NonNullable<ModelRequest["attempt"]>

// Stable opaque identity for continuation blobs valid for one endpoint and
// credential or authenticated account. Only the domain-separated digest enters
// durable metadata; callers capture owner identity with the matching credential.
export function createProviderContinuationScope(
  provider: string,
  baseURL: string,
  ownerIdentity: string,
): string {
  return `${provider}:${createHash("sha256")
    .update("yakitori-provider-continuation-v1\0")
    .update(provider)
    .update("\0")
    .update(baseURL)
    .update("\0")
    .update(ownerIdentity)
    .digest("hex")}`
}

export function createModelProvider(
  input: Readonly<{
    info: ModelProviderInfo
    models?: ModelsManager
    continuationScope?: string
    close?: () => void | Promise<void>
  }> &
    (
      | Readonly<{ stream: StreamFn }>
      | Readonly<{ createTurnStream: () => StreamFn }>
      | Readonly<{
          createTurnTransport: () => Pick<
            ModelClientSession,
            "stream" | "warmup" | "close"
          >
        }>
      | Readonly<{
          createAttemptStream: (attempt: ModelAttemptContext) => StreamFn
        }>
    ),
): ModelProvider {
  const models = input.models ?? createStaticModelsManager(input.info.id)
  // An opaque provider item must never cross backend/configuration identity.
  // A provider instance is the narrowest identity available for injected
  // transports. Production API-key providers pass a stable configuration
  // scope; providers with a stable account identity may replace it per request.
  const continuationScope =
    input.continuationScope ?? globalThis.crypto.randomUUID()
  if (models.provider !== input.info.id) {
    throw new Error(
      `Provider ${input.info.id} cannot use models manager for ${models.provider}.`,
    )
  }
  let closing: Promise<void> | undefined
  return {
    info: input.info,
    models,
    ...(input.close === undefined
      ? {}
      : {
          close() {
            closing ??= Promise.resolve().then(() => input.close?.())
            return closing
          },
        }),
    startTurn(policy) {
      if (closing !== undefined)
        throw new Error(`Provider ${input.info.id} is closed.`)
      const transport =
        "createTurnTransport" in input ? input.createTurnTransport() : undefined
      const warmupStream = transport?.warmup
      const providerStream: StreamFn =
        transport !== undefined
          ? transport.stream
          : "createTurnStream" in input
            ? input.createTurnStream()
            : "createAttemptStream" in input
              ? (request) =>
                  input.createAttemptStream(
                    request.attempt ?? { number: 1, maxAttempts: 1 },
                  )(request)
              : "stream" in input
                ? input.stream
                : (() => {
                    throw new Error("Missing Turn transport.")
                  })()
      // Text deltas remain provisional. A completed output item commits
      // history and may start tools, so retries must rebuild from that history.
      const stream = createModelRequestStream(providerStream, {
        wireApi: input.info.wireApi,
        ...(input.info.streamIdleTimeoutMs === undefined
          ? {}
          : { streamIdleTimeoutMs: input.info.streamIdleTimeoutMs }),
        ...input.info.retry,
        ...policy,
      })
      const strategy = input.info.capabilities.compactionStrategy
      const maxAttempts = strategy?.maxAttempts
      const compactStream =
        maxAttempts === undefined
          ? stream
          : createModelRequestStream(providerStream, {
              wireApi: input.info.wireApi,
              ...(input.info.streamIdleTimeoutMs === undefined
                ? {}
                : { streamIdleTimeoutMs: input.info.streamIdleTimeoutMs }),
              ...input.info.retry,
              ...policy,
              maxAttempts: Math.min(
                policy?.maxAttempts ?? input.info.retry?.maxAttempts ?? 4,
                maxAttempts,
              ),
              rateLimitMaxAttempts: Math.min(
                policy?.rateLimitMaxAttempts ??
                  input.info.retry?.rateLimitMaxAttempts ??
                  2,
                maxAttempts,
              ),
            })
      return {
        models,
        ...(input.info.serviceId === undefined
          ? {}
          : { serviceId: input.info.serviceId }),
        wireApi: input.info.wireApi,
        ...(strategy === undefined ? {} : { compactionStrategy: strategy }),
        continuationScope,
        nativePdf: input.info.capabilities.nativePdf === true,
        ...(input.info.capabilities.tools === undefined
          ? {}
          : { toolCapabilities: input.info.capabilities.tools }),
        stream(request) {
          requireTargetProvider(input.info.id, request.target)
          if (request.compaction === "provider" && strategy === undefined) {
            throw new Error(
              `Provider ${input.info.id} does not support remote compaction.`,
            )
          }
          return (request.compaction === "provider" ? compactStream : stream)({
            ...request,
            continuationScope,
          })
        },
        ...(warmupStream === undefined
          ? {}
          : {
              warmup: ((request) => {
                requireTargetProvider(input.info.id, request.target)
                return warmupStream({ ...request, continuationScope })
              }) as StreamFn,
            }),
        close() {
          return transport?.close()
        },
      }
    },
  }
}

export function createInjectedModelProvider(
  id: string,
  stream: StreamFn,
): ModelProvider {
  return createModelProvider({
    info: {
      id,
      wireApi: "unknown",
      capabilities: {},
      // An injected stream owns its own retry behavior unless the injector
      // supplies a real ModelProvider with an explicit policy.
      retry: { maxAttempts: 1 },
    },
    stream,
  })
}

function requireTargetProvider(provider: string, target: ModelTarget): void {
  if (target.provider !== provider) {
    throw new Error(
      `Provider client ${provider} cannot start target ${target.provider}/${target.model}.`,
    )
  }
}
