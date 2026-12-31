import type { ModelRequestPolicy } from "../../kernel/index.ts"
import {
  type ModelFailure,
  type ModelRequest,
  ModelStopReason,
  type ModelStreamEvent,
  type ModelUsage,
  type ModelWireApi,
  type StreamFn,
} from "./model.ts"
import { modelFailureFromUnknown } from "./model-failure.ts"

export type { ModelRequestPolicy } from "../../kernel/index.ts"

// Node timers overflow above a signed 32-bit millisecond delay and otherwise
// run almost immediately. This is an implementation safety boundary, not a
// provider or product quota.
export const MAX_TIMER_DELAY_MS = 2_147_483_647

const DEFAULT_MAX_ATTEMPTS = 8
const DEFAULT_BASE_DELAY_MS = 500
// Iterator teardown can ignore cancellation indefinitely. This host safety
// boundary reports unresolved ownership; it never treats expiry as release.
const DEFAULT_STREAM_CLEANUP_TIMEOUT_MS = 1_000

export class ModelStreamCleanupError extends Error {
  constructor(cause: unknown) {
    super("Model stream resource cleanup failed.", { cause })
  }
}

export type ModelRequestOptions = ModelRequestPolicy &
  Readonly<{
    wireApi: ModelWireApi
    streamCleanupTimeoutMs?: number
    baseDelayMs?: number
    maxDelayMs?: number
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
    random?: () => number
  }>

type ResolvedModelRequestOptions = Required<
  Omit<ModelRequestOptions, "sleep" | "random">
> & {
  readonly sleep: NonNullable<ModelRequestOptions["sleep"]>
  readonly random: NonNullable<ModelRequestOptions["random"]>
}

// The provider supplies a continuation scope bound to its endpoint and owner,
// or an instance UUID. Only active connectivity waits are shared across Turns.
type ResumeConnection = (delayMs: number) => void
type ConnectionWaits = Map<string, Set<ResumeConnection>>
const scopedConnectionWaits: ConnectionWaits = new Map()

export function createModelRequestStream(
  stream: StreamFn,
  options: ModelRequestOptions,
): StreamFn {
  const resolved: ResolvedModelRequestOptions = {
    wireApi: options.wireApi,
    maxAttempts: options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    rateLimitMaxAttempts:
      options.rateLimitMaxAttempts ??
      options.maxAttempts ??
      DEFAULT_MAX_ATTEMPTS,
    baseDelayMs: options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS,
    maxDelayMs: options.maxDelayMs ?? 8_000,
    streamIdleTimeoutMs: options.streamIdleTimeoutMs ?? 300_000,
    streamCleanupTimeoutMs:
      options.streamCleanupTimeoutMs ?? DEFAULT_STREAM_CLEANUP_TIMEOUT_MS,
    sleep: options.sleep ?? realSleep,
    random: options.random ?? Math.random,
  }
  validateOptions(resolved)
  const localWaits: ConnectionWaits = new Map()
  return (request) =>
    runModelRequest(
      stream,
      request,
      resolved,
      request.continuationScope === undefined
        ? localWaits
        : scopedConnectionWaits,
    )
}

async function* runModelRequest(
  stream: StreamFn,
  request: ModelRequest,
  options: ResolvedModelRequestOptions,
  connectionWaits: ConnectionWaits,
): AsyncGenerator<ModelStreamEvent> {
  const connectionKey = JSON.stringify([
    request.target.provider,
    options.wireApi,
    request.continuationScope,
  ])
  let previousFailure: ModelFailure | undefined
  let budgetUsed = 0
  let connectionRetries = 0
  let wokeEarly = false
  for (let attempt = 1; ; attempt += 1) {
    let observedUsage: ModelUsage | undefined
    const usageFields = () =>
      observedUsage === undefined ? {} : { usage: observedUsage }
    let outputObserved = false
    let committedOutput = false
    let compactionTruncated = false
    if (request.signal?.aborted) {
      yield { type: "cancelled", ...usageFields() }
      return
    }
    request.onRequestTiming?.("attemptStart")

    const attemptController = new AbortController()
    const signal = request.signal
      ? AbortSignal.any([request.signal, attemptController.signal])
      : attemptController.signal
    let connected = false
    const markConnected = () => {
      if (connected || signal.aborted) return
      connected = true
      const waits = connectionWaits.get(connectionKey)
      if (!waits) return
      connectionWaits.delete(connectionKey)
      // Release in arrival order, spaced by the ordinary first retry delay.
      let delayMs = DEFAULT_BASE_DELAY_MS
      for (const resume of waits) {
        resume(delayMs)
        delayMs += DEFAULT_BASE_DELAY_MS
      }
    }
    let iterator: AsyncIterator<ModelStreamEvent> | undefined
    let stage: "connect" | "response_body" = "connect"
    let exhausted = false
    let closeStarted = false
    let pendingNext: Promise<IteratorResult<ModelStreamEvent>> | undefined
    let terminalEvent:
      | Extract<ModelStreamEvent, { readonly type: "response" }>
      | undefined
    let failureEvent:
      | Extract<ModelStreamEvent, { readonly type: "failure" }>
      | undefined
    try {
      try {
        const {
          rebuildMessagesAfterOutput: _rebuild,
          waitForConnection: _wait,
          ...providerRequest
        } = request
        iterator = stream({
          ...providerRequest,
          onRequestTiming(event) {
            if (signal.aborted) return
            if (event === "headers") markConnected()
            request.onRequestTiming?.(event)
          },
          attempt: {
            number: attempt,
            maxAttempts: attempt + options.maxAttempts - budgetUsed - 1,
            ...(previousFailure === undefined ? {} : { previousFailure }),
          },
          signal,
          onUsageSnapshot(usage) {
            observedUsage = { ...observedUsage, ...usage }
            request.onUsageSnapshot?.(usage)
          },
        })[Symbol.asyncIterator]()
        stage = "response_body"
        for (;;) {
          const pending = iterator.next()
          const next = await nextWithDeadline(
            pending,
            options.streamIdleTimeoutMs,
            request.signal,
          )
          if (next === cancelled) {
            pendingNext = pending
            yield { type: "cancelled", ...usageFields() }
            return
          }
          if (next === idleTimeout) {
            pendingNext = pending
            attemptController.abort()
            failureEvent =
              terminalEvent === undefined
                ? {
                    type: "failure",
                    failure: modelFailureFromUnknown(undefined, {
                      provider: request.target.provider,
                      wireApi: options.wireApi,
                      stage: "response_body",
                      kind: "idle_timeout",
                      fallbackMessage: "Model stream timed out.",
                    }),
                  }
                : protocolFailureEvent(request, options)
            break
          }
          if (next.done) {
            exhausted = true
            if (terminalEvent !== undefined) {
              const response = terminalEvent.response
              if (
                request.compaction !== undefined &&
                response.stopReason === ModelStopReason.Length
              ) {
                // Like Codex, compaction requires completed inference before
                // installing a checkpoint. Share the transport retry budget;
                // ordinary Length responses remain usable by the Turn loop.
                compactionTruncated = true
                failureEvent = {
                  type: "failure",
                  failure: {
                    kind: "provider_error",
                    stage: "model_event",
                    provider: request.target.provider,
                    wireApi: options.wireApi,
                    message: "Compaction was truncated by a generation limit.",
                    providerCode: response.rawStopReason ?? response.stopReason,
                    ...(response.providerRequestId === undefined
                      ? {}
                      : { providerRequestId: response.providerRequestId }),
                    details: {
                      stopReason: response.stopReason,
                      lengthReason: response.lengthReason ?? "unknown",
                    },
                  },
                  ...(response.usage === undefined
                    ? {}
                    : { usage: response.usage }),
                }
                break
              }
              markConnected()
              yield {
                ...terminalEvent,
                response: { ...response, ...usageFields() },
              }
              return
            }
            failureEvent = {
              type: "failure",
              failure: modelFailureFromUnknown(undefined, {
                provider: request.target.provider,
                wireApi: options.wireApi,
                stage: "response_body",
                kind: "stream_disconnected",
                fallbackMessage:
                  "Model stream ended without a terminal response.",
              }),
            }
            break
          }

          const event = next.value
          if (terminalEvent !== undefined) {
            failureEvent = protocolFailureEvent(request, options)
            break
          }
          const usage =
            event.type === "response"
              ? event.response.usage
              : "usage" in event
                ? event.usage
                : undefined
          if (usage !== undefined)
            observedUsage = { ...observedUsage, ...usage }
          if (
            event.type === "delta" ||
            event.type === "reasoning_delta" ||
            event.type === "hosted_tool" ||
            event.type === "output_item"
          ) {
            if (!outputObserved) markConnected()
            if (event.type === "output_item") committedOutput = true
            outputObserved = true
            yield event
            continue
          }
          if (event.type === "retry") {
            throw new Error("Provider stream emitted a retry event.")
          }
          if (event.type === "cancelled") {
            if (request.signal?.aborted) {
              yield { ...event, ...usageFields() }
              return
            }
            failureEvent = {
              type: "failure",
              failure: modelFailureFromUnknown(undefined, {
                provider: request.target.provider,
                wireApi: options.wireApi,
                stage: "model_event",
                fallbackMessage:
                  "Model provider cancelled the request without caller cancellation.",
              }),
            }
            break
          }
          if (event.type === "failure") {
            failureEvent = event
            break
          }
          terminalEvent = event
        }
      } catch (cause) {
        if (cause instanceof ModelStreamCleanupError) throw cause
        if (request.signal?.aborted) {
          yield { type: "cancelled", ...usageFields() }
          return
        }
        failureEvent =
          terminalEvent === undefined
            ? {
                type: "failure",
                failure: modelFailureFromUnknown(cause, {
                  provider: request.target.provider,
                  wireApi: options.wireApi,
                  stage,
                  fallbackMessage: "Model request failed.",
                }),
                cause,
              }
            : protocolFailureEvent(request, options, cause)
      }

      if (iterator !== undefined && !exhausted) {
        attemptController.abort()
        closeStarted = true
        await closeModelStream(
          iterator,
          pendingNext,
          options.streamCleanupTimeoutMs,
          failureEvent?.cause,
        )
      }
    } finally {
      if (iterator !== undefined && !exhausted && !closeStarted) {
        attemptController.abort()
        await closeModelStream(
          iterator,
          pendingNext,
          options.streamCleanupTimeoutMs,
        )
      }
    }

    if (failureEvent === undefined) {
      throw new Error("Model attempt ended without an outcome.")
    }
    const canRebuild =
      !committedOutput || request.rebuildMessagesAfterOutput !== undefined
    const waitingForConnection =
      canRebuild &&
      request.waitForConnection === true &&
      request.compaction === undefined &&
      failureEvent.failure.kind === "connection_failed" &&
      failureEvent.failure.status === undefined &&
      failureEvent.failure.serverShouldRetry !== false
    if (!waitingForConnection) budgetUsed += 1
    // Bedrock Converse has no resumable stream or idempotency key. A retry
    // after an unknown outcome may duplicate billable inference. This also
    // fences the local-compaction and interactive connection retry paths.
    const retry =
      options.wireApi !== "bedrock_converse" &&
      (waitingForConnection ||
        (canRebuild &&
          (compactionTruncated
            ? budgetUsed < options.maxAttempts
            : shouldRetry(failureEvent.failure, budgetUsed, options))))
    const budget =
      failureEvent.failure.kind === "rate_limited"
        ? Math.min(options.maxAttempts, options.rateLimitMaxAttempts)
        : options.maxAttempts
    const effectiveMaxAttempts = waitingForConnection
      ? undefined
      : attempt + Math.max(0, budget - budgetUsed)
    const failure = {
      ...failureEvent.failure,
      attempt,
      ...(effectiveMaxAttempts === undefined
        ? {}
        : { maxAttempts: effectiveMaxAttempts }),
      outputObserved,
      retryDecision: retry ? "retry" : "fail",
    } as const
    if (!retry) {
      yield { ...failureEvent, failure, ...usageFields() }
      return
    }
    if (committedOutput && request.rebuildMessagesAfterOutput !== undefined) {
      request = {
        ...request,
        messages: await request.rebuildMessagesAfterOutput(),
      }
    }
    // Connectivity waits leave the transient-error budget intact. The capped
    // interval avoids hammering an offline host while remaining cancellable.
    connectionRetries = waitingForConnection ? connectionRetries + 1 : 0
    const retryAfterMs = failure.retryAfterMs
    const delayMs = waitingForConnection
      ? Math.max(
          // As in the OpenAI SDK, jitter up to 25% to spread offline retries.
          Math.ceil(
            Math.min(60_000, 5_000 * 2 ** Math.min(connectionRetries - 1, 4)) *
              (0.75 + 0.25 * options.random()),
          ),
          retryAfterMs !== undefined &&
            Number.isFinite(retryAfterMs) &&
            retryAfterMs >= 0
            ? Math.min(retryAfterMs, MAX_TIMER_DELAY_MS)
            : 0,
        )
      : retryDelay(failure, budgetUsed, options)
    yield {
      type: "retry",
      ...(committedOutput ? { committedOutput: true } : {}),
      attempt,
      nextAttempt: attempt + 1,
      ...(effectiveMaxAttempts === undefined
        ? {}
        : { maxAttempts: effectiveMaxAttempts }),
      delayMs,
      failure,
      ...usageFields(),
    }
    previousFailure = failure
    // A partial outage can leave one request failing while peers are healthy.
    // After a failed early reconnect, require a full backoff before rearming.
    if (waitingForConnection && retryAfterMs === undefined && !wokeEarly) {
      wokeEarly = await sleepUntilConnected(
        connectionWaits,
        connectionKey,
        options.sleep,
        delayMs,
        request.signal,
      )
    } else {
      wokeEarly = false
      await options.sleep(delayMs, request.signal)
    }
  }
}

async function sleepUntilConnected(
  connectionWaits: ConnectionWaits,
  key: string,
  sleep: ResolvedModelRequestOptions["sleep"],
  delayMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const waits = connectionWaits.get(key) ?? new Set<ResumeConnection>()
  const wake = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const resume = (inMs: number) => {
    // Keep the original deadline running so recovery can only shorten a wait.
    if (inMs < delayMs) timer = setTimeout(() => wake.abort(), inMs)
  }
  waits.add(resume)
  connectionWaits.set(key, waits)
  try {
    await sleep(
      delayMs,
      signal ? AbortSignal.any([signal, wake.signal]) : wake.signal,
    )
    return wake.signal.aborted
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    waits.delete(resume)
    if (!waits.size && connectionWaits.get(key) === waits)
      connectionWaits.delete(key)
  }
}

async function closeModelStream(
  iterator: AsyncIterator<ModelStreamEvent>,
  pendingNext: Promise<IteratorResult<ModelStreamEvent>> | undefined,
  timeoutMs: number,
  failure?: unknown,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const closing = Promise.allSettled([
      Promise.resolve().then(() => iterator.return?.()),
      ...(pendingNext === undefined ? [] : [pendingNext]),
    ]).then((results) => {
      const errors = [
        ...new Set(
          results.flatMap((result, index) => {
            if (result.status !== "rejected") return []
            // Abort rejects the outstanding read normally; return() still has to
            // confirm cleanup. Other late read failures cannot be silently lost.
            if (
              index === 1 &&
              result.reason instanceof Error &&
              ["AbortError", "APIUserAbortError"].includes(result.reason.name)
            )
              return []
            return [result.reason]
          }),
        ),
      ]
      if (errors.length === 1) throw errors[0]
      if (errors.length > 1)
        throw new AggregateError(errors, "Model stream teardown failed.")
    })
    await Promise.race([
      closing,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                "Model stream did not settle after cancellation; resource ownership is unresolved.",
              ),
            ),
          timeoutMs,
        )
      }),
    ])
  } catch (cause) {
    if (cause instanceof ModelStreamCleanupError) throw cause
    throw new ModelStreamCleanupError(
      failure === undefined
        ? cause
        : new AggregateError(
            [failure, cause],
            "Model attempt and cleanup both failed.",
            { cause: failure },
          ),
    )
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function protocolFailureEvent(
  request: ModelRequest,
  options: ResolvedModelRequestOptions,
  cause?: unknown,
): Extract<ModelStreamEvent, { readonly type: "failure" }> {
  return {
    type: "failure",
    failure: modelFailureFromUnknown(cause, {
      provider: request.target.provider,
      wireApi: options.wireApi,
      stage: "model_event",
      kind: "protocol_error",
      fallbackMessage: "Model provider returned an invalid stream sequence.",
      serverShouldRetry: false,
    }),
    ...(cause === undefined ? {} : { cause }),
  }
}

function shouldRetry(
  failure: ModelFailure,
  attempt: number,
  options: ResolvedModelRequestOptions,
): boolean {
  if (failure.serverShouldRetry === false) return false
  if (attempt >= options.maxAttempts) return false
  if (
    failure.kind === "rate_limited" &&
    attempt >= options.rateLimitMaxAttempts
  ) {
    return false
  }
  return (
    failure.kind === "connection_failed" ||
    failure.kind === "rate_limited" ||
    failure.kind === "server_error" ||
    failure.kind === "stream_disconnected" ||
    failure.kind === "idle_timeout"
  )
}

function retryDelay(
  failure: ModelFailure,
  attempt: number,
  options: ResolvedModelRequestOptions,
): number {
  if (
    failure.retryAfterMs !== undefined &&
    Number.isFinite(failure.retryAfterMs) &&
    failure.retryAfterMs >= 0
  ) {
    const retryAfterMs = Math.min(failure.retryAfterMs, MAX_TIMER_DELAY_MS)
    return failure.kind === "rate_limited"
      ? retryAfterMs
      : Math.min(options.maxDelayMs, retryAfterMs)
  }
  return (
    Math.min(options.maxDelayMs, options.baseDelayMs * 2 ** (attempt - 1)) *
    options.random()
  )
}

function validateOptions(options: ResolvedModelRequestOptions): void {
  for (const [name, value] of [
    ["maxAttempts", options.maxAttempts],
    ["rateLimitMaxAttempts", options.rateLimitMaxAttempts],
    ["streamIdleTimeoutMs", options.streamIdleTimeoutMs],
    ["streamCleanupTimeoutMs", options.streamCleanupTimeoutMs],
  ] as const) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`${name} must be a positive integer.`)
    }
  }
  if (options.streamIdleTimeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(
      `streamIdleTimeoutMs must be at most ${String(MAX_TIMER_DELAY_MS)}.`,
    )
  }
  if (options.streamCleanupTimeoutMs > MAX_TIMER_DELAY_MS)
    throw new Error(
      `streamCleanupTimeoutMs must be at most ${String(MAX_TIMER_DELAY_MS)}.`,
    )
  if (
    !Number.isFinite(options.baseDelayMs) ||
    options.baseDelayMs < 0 ||
    options.baseDelayMs > MAX_TIMER_DELAY_MS ||
    !Number.isFinite(options.maxDelayMs) ||
    options.maxDelayMs < 0 ||
    options.maxDelayMs > MAX_TIMER_DELAY_MS
  ) {
    throw new Error(
      `Retry delays must be finite values between 0 and ${String(MAX_TIMER_DELAY_MS)} ms.`,
    )
  }
}

const idleTimeout = Symbol("idle_timeout")
const cancelled = Symbol("cancelled")

async function nextWithDeadline(
  pending: Promise<IteratorResult<ModelStreamEvent>>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<
  IteratorResult<ModelStreamEvent> | typeof idleTimeout | typeof cancelled
> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let removeAbortListener: (() => void) | undefined
  try {
    const waiting: Array<
      Promise<
        IteratorResult<ModelStreamEvent> | typeof idleTimeout | typeof cancelled
      >
    > = [
      pending,
      new Promise<typeof idleTimeout>((resolve) => {
        timer = setTimeout(() => resolve(idleTimeout), timeoutMs)
      }),
    ]
    if (signal !== undefined) {
      waiting.push(
        new Promise<typeof cancelled>((resolve) => {
          if (signal.aborted) {
            resolve(cancelled)
            return
          }
          const onAbort = () => resolve(cancelled)
          signal.addEventListener("abort", onAbort, { once: true })
          removeAbortListener = () =>
            signal.removeEventListener("abort", onAbort)
        }),
      )
    }
    return await Promise.race(waiting)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    removeAbortListener?.()
  }
}

function realSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}
