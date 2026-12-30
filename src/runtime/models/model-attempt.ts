import type {
  ModelAttemptRecord,
  ModelAttemptTiming,
} from "../../core/rollout.ts"
import { kernelErrorFromUnknown } from "../../kernel/errors.ts"
import { ModelFailureError } from "../errors.ts"
import type {
  ModelRequestTimingEvent,
  ModelResponseOrigin,
  ModelStreamEvent,
  ModelTarget,
  ModelWireApi,
} from "./model.ts"

export function createModelAttemptTracker(
  record: (attempt: ModelAttemptRecord) => Promise<void>,
  target: ModelTarget,
  wireApi: ModelWireApi = "unknown",
) {
  let origin: ModelResponseOrigin = {
    callId: `model_call_${globalThis.crypto.randomUUID()}`,
    attemptId: `model_attempt_${globalThis.crypto.randomUUID()}`,
    attempt: 1,
    provider: target.provider,
    model: target.model,
  }
  let ended = false
  let startedAt = performance.now()
  let timing: {
    -readonly [K in keyof ModelAttemptTiming]?: ModelAttemptTiming[K]
  } = {}
  const elapsed = () => Math.round(performance.now() - startedAt)
  const finishTiming = (cancelled: boolean): ModelAttemptTiming => {
    // Cancellation during backoff never starts another physical request.
    if (cancelled && origin.attempt > 1 && timing.retryWaitMs === undefined)
      return { retryWaitMs: elapsed(), durationMs: 0 }
    return { ...timing, durationMs: elapsed() }
  }
  return {
    get origin() {
      return origin
    },
    observe(event: ModelRequestTimingEvent) {
      if (ended) return
      if (event === "attemptStart") {
        // A retry is announced before the sleep. Keep that wait separate
        // from the time spent preparing and streaming its next request.
        if (origin.attempt > 1) {
          timing.retryWaitMs = elapsed()
          startedAt = performance.now()
        }
      } else if (event === "headers") timing.headersMs ??= elapsed()
      else if (event === "firstEvent") timing.firstEventMs ??= elapsed()
      else if (event === "terminal") timing.terminalMs ??= elapsed()
      else if ("requestedServiceTier" in event) {
        timing.requestReadyMs ??= elapsed()
        if (event.requestedServiceTier)
          timing.requestedServiceTier = event.requestedServiceTier
      } else {
        timing.dispatchMs ??= elapsed()
        timing.sendCount = (timing.sendCount ?? 0) + 1
        timing.requestBytes = event.requestBytes
        timing.sentBytes = (timing.sentBytes ?? 0) + event.sentBytes
        if (event.compressionMs !== undefined)
          timing.compressionMs =
            (timing.compressionMs ?? 0) + event.compressionMs
      }
    },
    observeOutput() {
      timing.firstOutputMs ??= elapsed()
    },
    async end(
      event: Extract<
        ModelStreamEvent,
        { type: "response" | "retry" | "failure" | "cancelled" }
      >,
    ) {
      if (ended) throw new Error("Model attempt ended more than once.")
      ended = true
      const response = event.type === "response" ? event.response : undefined
      const failure =
        event.type === "failure" || event.type === "retry"
          ? event.failure
          : undefined
      const providerRequestId =
        response?.providerRequestId ?? failure?.providerRequestId
      const providerResponseId =
        response?.providerResponseId ?? failure?.providerResponseId
      const usage =
        response?.usage ?? (event.type === "response" ? undefined : event.usage)
      const tier = response?.nativeMetadata?.value.service_tier
      if (typeof tier === "string" && wireApi === "openai_responses")
        timing.responseServiceTier = tier
      if (event.type === "retry")
        timing.retryDelayMs = Math.round(event.delayMs)
      await record({
        origin,
        wireApi,
        timing: finishTiming(event.type === "cancelled"),
        outcome:
          event.type === "response"
            ? "completed"
            : event.type === "failure"
              ? "failed"
              : event.type,
        ...(providerResponseId === undefined ? {} : { providerResponseId }),
        ...(providerRequestId === undefined ? {} : { providerRequestId }),
        ...(response?.nativeMetadata === undefined
          ? {}
          : { responseMetadata: response.nativeMetadata }),
        ...(response === undefined
          ? {}
          : {
              stopReason: response.stopReason,
              ...(response.rawStopReason === undefined
                ? {}
                : { rawStopReason: response.rawStopReason }),
              ...(response.lengthReason === undefined
                ? {}
                : { lengthReason: response.lengthReason }),
              ...(response.incompleteToolCalls === undefined
                ? {}
                : { incompleteToolCalls: response.incompleteToolCalls }),
            }),
        ...(usage === undefined ? {} : { usage }),
        ...(failure === undefined
          ? {}
          : { error: kernelErrorFromUnknown(new ModelFailureError(failure)) }),
      })
    },
    retry(nextAttempt: number) {
      if (!ended || nextAttempt !== origin.attempt + 1)
        throw new Error("Invalid model attempt transition.")
      origin = {
        ...origin,
        attempt: nextAttempt,
        attemptId: `model_attempt_${globalThis.crypto.randomUUID()}`,
      }
      ended = false
      startedAt = performance.now()
      timing = {}
    },
    async fail(
      error: unknown,
      cancelled: boolean,
      usage?: ModelAttemptRecord["usage"],
    ) {
      if (ended) return
      ended = true
      await record({
        origin,
        wireApi,
        timing: finishTiming(cancelled),
        outcome: cancelled ? "cancelled" : "failed",
        ...(usage === undefined ? {} : { usage }),
        ...(cancelled ? {} : { error: kernelErrorFromUnknown(error) }),
      })
    },
  }
}
