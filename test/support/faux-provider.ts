import type { AssetSource } from "../../src/protocol/asset-types.ts"
import type {
  ModelContentBlock,
  ModelFailure,
  ModelRequest,
  ModelResponse,
  ModelStopReason,
  ModelStreamEvent,
  StreamFn,
} from "../../src/runtime/models/model.ts"
import { ModelStopReason as StopReason } from "../../src/runtime/models/model.ts"

export type FauxRequestAssertion = (
  request: ModelRequest,
) => void | Promise<void>

export type FauxScriptedResponse = {
  readonly snapshots?: readonly string[]
  readonly reasoningSnapshots?: readonly string[]
  readonly content?: readonly ModelContentBlock[]
  readonly stopReason?: ModelStopReason
  readonly failure?: ModelFailure
  readonly usage?: ModelResponse["usage"]
  readonly providerRequestId?: string
  readonly throwBefore?: unknown
  readonly throwDuring?: unknown
  readonly endWithoutResponse?: boolean
  readonly waitForAbort?: boolean
  readonly assertRequest?: FauxRequestAssertion
}

export type FauxProvider = {
  readonly stream: StreamFn
  readonly requests: readonly ModelRequest[]
  readonly callCount: number
}

export function createFauxProvider(
  script: readonly FauxScriptedResponse[],
): FauxProvider {
  const requests: ModelRequest[] = []
  let callCount = 0

  return {
    get requests() {
      return requests.map(cloneRequest)
    },
    get callCount() {
      return callCount
    },
    stream(request) {
      const index = callCount
      callCount += 1
      requests.push(cloneRequest(request))

      const step = script[index]
      if (step === undefined) {
        throw new Error(
          `Faux provider has no scripted response for model call ${index + 1}.`,
        )
      }

      return streamScriptedResponse(step, request)
    },
  }
}

async function* streamScriptedResponse(
  step: FauxScriptedResponse,
  request: ModelRequest,
): AsyncGenerator<ModelStreamEvent> {
  await step.assertRequest?.(request)

  if (step.throwBefore !== undefined) throw step.throwBefore

  if (step.waitForAbort) {
    await waitForAbort(request.signal)
  }

  let previousReasoning = ""
  for (const text of step.reasoningSnapshots ?? []) {
    if (request.signal?.aborted) {
      yield { type: "cancelled" }
      return
    }
    if (!text.startsWith(previousReasoning))
      throw new Error(
        "Scripted reasoning snapshots must extend the previous snapshot.",
      )
    yield {
      type: "reasoning_delta",
      text: text.slice(previousReasoning.length),
    }
    previousReasoning = text
  }

  let previousText = ""
  for (const text of step.snapshots ?? []) {
    if (request.signal?.aborted) {
      yield { type: "cancelled" }
      return
    }
    if (!text.startsWith(previousText))
      throw new Error("Scripted snapshots must extend the previous snapshot.")
    yield { type: "delta", text: text.slice(previousText.length) }
    previousText = text
  }

  if (step.throwDuring !== undefined) throw step.throwDuring

  if (step.endWithoutResponse) return

  if (request.signal?.aborted) {
    yield { type: "cancelled" }
    return
  }

  if (step.failure !== undefined) {
    yield {
      type: "failure",
      failure: step.failure,
      ...(step.usage === undefined ? {} : { usage: step.usage }),
    }
    return
  }

  yield {
    type: "response",
    response: {
      stopReason: step.stopReason ?? StopReason.EndTurn,
      content: step.content ?? [],
      ...(step.usage === undefined ? {} : { usage: step.usage }),
      ...(step.providerRequestId === undefined
        ? {}
        : { providerRequestId: step.providerRequestId }),
    },
  }
}

function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) {
    return Promise.reject(
      new Error("Faux provider waitForAbort requires an AbortSignal."),
    )
  }
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true })
  })
}

function cloneRequest(request: ModelRequest): ModelRequest {
  return {
    target: structuredClone(request.target),
    ...(request.assets === undefined ? {} : { assets: request.assets }),
    ...(request.cacheKey === undefined ? {} : { cacheKey: request.cacheKey }),
    system: structuredClone(request.system),
    messages: structuredClone(request.messages),
    tools: structuredClone(request.tools),
    toolWireProtocol: request.toolWireProtocol,
    ...(request.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: request.maxOutputTokens }),
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  }
}

// Harness requests carry access to portable media. Consume it while the Session
// lease is live; request snapshots do not retain bytes after their owner closes.
export function readRequestAsset(
  request: ModelRequest | undefined,
  source: AssetSource | undefined,
): Promise<Buffer> {
  if (!request?.assets || source === undefined)
    throw new Error("Missing request asset access.")
  return request.assets.read(source)
}
