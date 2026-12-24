import type { ResponseItemEnvelope } from "../core/rollout.ts"
import { retainDesktopFailuresInCheckpoint } from "../core/context-manager.ts"
import { estimateHistoryTokens } from "./models/model-request-budget.ts"
import type { Session } from "../core/session.ts"
import {
  type ExecutionContext,
  settleTaskResources,
  TaskCleanupError,
} from "../core/session-task.ts"
import type { ModelTransportPolicy } from "../kernel/events.ts"
import { buildCompactionRequest, isContextOverflowError } from "./compaction.ts"
import { withCheckpointResources } from "./compaction-media.ts"
import { isAbortError, ModelFailureError } from "./errors.ts"
import { consumeModelStream, throwIfAborted } from "./model-stream-consumer.ts"
import { readAssetSource } from "./models/asset-media.ts"
import { ModelNotConfiguredError } from "./models/configured-models-manager.ts"
import { createCompactionReplacementHistory } from "./models/model-context.ts"
import { envelope } from "./models/model-history.ts"
import type { ModelClientSession } from "./models/model-provider.ts"
import {
  type ModelRequest,
  ModelStopReason,
  type ModelUsage,
  type StreamFn,
} from "./models/model.ts"
import {
  resolveModelRequestPolicy,
  toolHistoryOutputBudget,
} from "./session-configuration.ts"
import type { StepContext } from "./tools/spec-plan.ts"
import {
  reportOperationalFailure,
  type TurnLoopOptions,
} from "./turn-loop-options.ts"

type PreparationInput = Readonly<{
  session: Session
  execution: ExecutionContext
  options: Pick<
    TurnLoopOptions,
    "rolloutAssets" | "assetUrl" | "modelClient" | "onOperationalFailure"
  >
  transport: ModelTransportPolicy | undefined
  step: StepContext
  modelSession: ModelClientSession | undefined
  stream: StreamFn
  messages: ModelRequest["messages"]
  recordUsage: (usage: ModelUsage) => Promise<void>
  onTiming: (durationMs: number, timeToFirstTokenMs: number | undefined) => void
}>

export type BackgroundCompaction = Readonly<{
  replacement: readonly ResponseItemEnvelope[]
  summary: string
}>

// At most one preparation belongs to a Turn. Observe failures immediately,
// even while the next sampling step or a tool is still running.
export class CompactionPreparation {
  readonly #controller = new AbortController()
  readonly #stopObserving: () => void
  readonly usage: ModelUsage[] = []
  readonly startedAt = Date.now()
  finishedAt?: number
  toolsDrainedAt?: number
  #failure?: { cause: unknown }
  #result?: BackgroundCompaction
  readonly #work: Promise<void>
  readonly epoch: string
  readonly prefix: readonly ResponseItemEnvelope[]

  constructor(
    epoch: string,
    prefix: readonly ResponseItemEnvelope[],
    input: PreparationInput,
  ) {
    this.epoch = epoch
    this.prefix = prefix
    // The result remains speculative after generation, up to its handoff.
    this.#stopObserving = input.session.observeSteering(input.execution, () =>
      this.#controller.abort(),
    )
    this.#work = this.#prepare(input)
      .then(
        (result) => {
          if (result) this.#result = result
        },
        (cause: unknown) => {
          this.#failure = { cause }
        },
      )
      .finally(() => {
        this.finishedAt = Date.now()
      })
  }

  get cancelled() {
    return this.#controller.signal.aborted
  }

  get failed() {
    return this.#failure !== undefined
  }

  async #prepare(
    input: PreparationInput,
  ): Promise<BackgroundCompaction | undefined> {
    const { step, modelSession } = input
    const configuration = step.configuration
    const wireApi = modelSession?.wireApi
    const signal = AbortSignal.any([
      input.execution.signal,
      this.#controller.signal,
    ])
    let firstTokenAt: number | undefined
    let requestStartedAt: number | undefined
    let channel: ModelClientSession | undefined
    let closing: Promise<void> | undefined
    let closeStream: (() => Promise<void>) | undefined
    const closeChannel = () =>
      (closing ??= settleTaskResources(() =>
        channel === modelSession ? undefined : channel?.close(),
      ))
    const interrupt = () => {
      // Some providers release pending reads only when the transport
      // closes. Both cleanup promises are joined by their owners below.
      void Promise.allSettled([closeStream?.(), closeChannel()])
    }
    try {
      throwIfAborted(signal)
      // Never share the foreground iterator, socket or retry state.
      channel = input.options.modelClient?.startTurn(
        step.target.provider,
        resolveModelRequestPolicy(input.transport, step.target.provider),
      )
      if (
        channel &&
        (channel === modelSession ||
          channel.continuationScope !== modelSession?.continuationScope ||
          channel.wireApi !== wireApi ||
          channel.serviceId !== modelSession?.serviceId ||
          channel.compactionStrategy !== undefined)
      )
        return
      signal.addEventListener("abort", interrupt, { once: true })
      requestStartedAt = Date.now()
      const result = await consumeModelStream({
        toolPolicy: step.modelInfo.toolPolicy,
        request: buildCompactionRequest({
          assets: {
            read: (source, signal) =>
              readAssetSource(source, input.options.rolloutAssets, signal),
            ...(input.options.assetUrl === undefined
              ? {}
              : { url: input.options.assetUrl }),
          },
          source: [{ messages: input.messages }],
          target: step.target,
          baseInstructions: configuration.baseInstructions,
          cacheKey: configuration.promptCacheKey,
          ...(configuration.maxOutputTokens === undefined
            ? {}
            : { maxOutputTokens: configuration.maxOutputTokens }),
          signal,
        }),
        stream: channel?.stream ?? input.stream,
        recordModelAttempt: (attempt) =>
          input.session.recordModelAttempt(input.execution, attempt),
        ...(wireApi === undefined ? {} : { wireApi }),
        emitWarning: (message, diagnostic) =>
          input.session.emitWarning(input.execution, message, diagnostic),
        onOperationalFailure: input.options.onOperationalFailure,
        onFirstToken() {
          firstTokenAt ??= Date.now()
        },
        onUsage: (usage) => {
          this.usage.push(usage)
          return input.recordUsage(usage)
        },
        setStreamCleanup(close) {
          closeStream = close
        },
      })
      if (
        result.stopReason !== ModelStopReason.EndTurn ||
        result.incompleteToolCalls ||
        result.content.some(
          (block) => block.type !== "text" && block.type !== "reasoning",
        )
      )
        return
      const text = result.content
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("")
        .trim()
      if (text.length === 0 || signal.aborted) return
      const { summary, resources } = withCheckpointResources(
        text,
        this.prefix,
        input.options.rolloutAssets,
        input.session.executionMetadata(input.execution).rolloutId,
        toolHistoryOutputBudget(configuration).maxBytes,
      )
      const checkpoint = createCompactionReplacementHistory({
        summary,
      })[0]
      if (checkpoint === undefined) return
      return createBackgroundCompaction({
        prefix: this.prefix,
        summary,
        checkpoint: {
          ...envelope(input.execution.input.submissionId, checkpoint),
          ...(resources ? { checkpointResources: resources } : {}),
        },
      })
    } catch (error) {
      if (error instanceof TaskCleanupError) throw error
      if (!signal.aborted && !isAbortError(error)) {
        if (
          error instanceof ModelFailureError ||
          error instanceof ModelNotConfiguredError ||
          isContextOverflowError(error)
        ) {
          // Operational provider failures leave the source untouched;
          // ordinary foreground compaction can retry at the checkpoint.
          reportOperationalFailure(input.options.onOperationalFailure, {
            operation: "compact",
            cause: error,
          })
        } else {
          // Persistence and invariant failures must not be hidden by the
          // optimization. Capture immediately to avoid an unhandled
          // rejection while tools drain, then fail at the safe boundary.
          throw error
        }
      }
    } finally {
      signal.removeEventListener("abort", interrupt)
      if (requestStartedAt !== undefined)
        input.onTiming(
          Date.now() - requestStartedAt,
          firstTokenAt === undefined
            ? undefined
            : firstTokenAt - requestStartedAt,
        )
      await closeChannel()
    }
  }

  async settle(cancel: boolean) {
    try {
      if (cancel) this.#controller.abort()
      await this.#work
      if (this.#failure) throw this.#failure.cause
      if (!this.cancelled) return this.#result
    } finally {
      this.#stopObserving()
    }
  }
}

// Only a closed prefix may be summarized. The current response and all of its
// tool results stay in the append-only tail, byte-for-byte, until checkpoint.
export function canCompactPrefix(
  prefix: readonly ResponseItemEnvelope[],
  purpose: "speculative" | "foreground" = "speculative",
): boolean {
  const pending = new Set<string>()
  let hasWork = false
  for (const { item, frozenParent } of prefix) {
    if (purpose === "foreground" && frozenParent) hasWork = true
    if (item.role === "compaction" && item.mode === "opaque") return false
    if (item.role === "assistant") {
      for (const block of item.content) {
        // A required summary can consume earlier answers on their own.
        // Plain conversation still must not trigger a speculative request.
        if (purpose === "foreground" && block.type === "text" && block.text)
          hasWork = true
        if (block.type === "tool_call") {
          if (pending.has(block.id)) return false
          pending.add(block.id)
        }
      }
    } else if (item.role === "tool") {
      if (!pending.delete(item.toolCallId)) return false
      hasWork = true
    }
  }
  return hasWork && pending.size === 0
}

export function createBackgroundCompaction(
  input: Readonly<{
    prefix: readonly ResponseItemEnvelope[]
    checkpoint: ResponseItemEnvelope
    summary: string
  }>,
): BackgroundCompaction | undefined {
  // Unlike foreground emergency compaction, speculative work never truncates
  // user constraints or developer instructions to obtain a smaller checkpoint.
  const replacement = retainDesktopFailuresInCheckpoint(
    input.prefix,
    [
      ...input.prefix.filter(
        ({ item, frozenParent }) =>
          !frozenParent && (item.role === "user" || item.role === "developer"),
      ),
      input.checkpoint,
    ],
    input.checkpoint,
  )
  if (
    estimateHistoryTokens(replacement.map(({ item }) => item)) >=
    estimateHistoryTokens(input.prefix.map(({ item }) => item))
  )
    return undefined
  return {
    replacement,
    summary: input.summary,
  }
}
