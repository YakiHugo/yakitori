import type { Session } from "../core/session.ts"
import {
  type ExecutionContext,
  settleTaskResources,
  TaskCleanupError,
} from "../core/session-task.ts"
import { throwIfAborted } from "./model-stream-consumer.ts"
import type { ModelToolCallBlock } from "./models/model.ts"
import type { RepeatedToolCalls } from "./repeated-tool-calls.ts"
import { executeToolCalls, type ToolExecutionScope } from "./tool-execution.ts"
import { ToolResultBatch } from "./tool-result-batch.ts"

type ToolBindings = Omit<
  ToolExecutionScope,
  | "startSignal"
  | "recordToolStarted"
  | "recordNestedToolResult"
  | "publishPermissionEvent"
  | "publishToolOutput"
>

// A sample can stream calls in several chunks and retry from a committed
// prefix. Calls keep their identity across retries, output budgets do not.
export function createModelStepTools({
  session,
  execution,
  repeatedTools,
  onToolStart,
}: Readonly<{
  session: Session
  execution: ExecutionContext
  repeatedTools: RepeatedToolCalls
  onToolStart(): void
}>) {
  const sampling = new AbortController()
  const dispatchedIds = new Set<string>()
  const outcomes: Promise<PromiseSettledResult<void>>[] = []
  let scheduled = Promise.resolve()
  let drained = Promise.resolve()
  let batch = new ToolResultBatch()
  let pending = 0
  let calls = 0
  let durationMs = 0

  function start(
    chunk: readonly ModelToolCallBlock[],
    modelCallId: string,
    bind: () => ToolBindings,
  ) {
    if (!chunk.length) return
    throwIfAborted(sampling.signal)
    for (const call of chunk) {
      if (dispatchedIds.has(call.id))
        throw new Error("Model repeated an executed tool call id.")
      dispatchedIds.add(call.id)
    }
    // The next chunk may start as soon as reservations are established. Its
    // results must still wait for all earlier chunks to finish committing.
    const ready = Promise.withResolvers<void>()
    const previousSchedule = scheduled
    const previousResults = drained
    scheduled = ready.promise
    pending++
    const work = previousSchedule.then(async () => {
      const startedAt = Date.now()
      const scope = bind()
      const results = executeToolCalls({
        ...scope,
        calls: chunk,
        startSignal: sampling.signal,
        onScheduled: ready.resolve,
        recordToolStarted: async (item) => {
          onToolStart()
          await session.recordToolStarted(execution, { ...item, modelCallId })
        },
        publishToolOutput: (itemId, delta) =>
          session.emitToolOutput(execution, itemId, delta),
        recordNestedToolResult: (completion) =>
          session.recordNestedToolResult(execution, {
            ...completion,
            modelCallId,
          }),
        publishPermissionEvent: (event) =>
          session.emitPermissionEvent(execution, event),
      })
      calls += chunk.length
      for await (const completed of results) {
        await previousResults
        const { item, result } = completed
        const projected = await batch
          .record(
            scope,
            completed,
            modelCallId,
            (current, completion, previous) =>
              session.recordToolResult(
                execution,
                current,
                completion,
                previous,
              ),
          )
          .catch((error: unknown) => {
            // Stop queued starts before the iterator waits for in-flight effects.
            sampling.abort()
            throw error
          })
        repeatedTools.observe(
          item.name,
          item.input,
          scope.toolPlan.get(item.name)?.effect,
          result,
          projected.item,
        )
      }
      durationMs += Date.now() - startedAt
    })
    const outcome = work
      .then(
        () => ({ status: "fulfilled" as const, value: undefined }),
        (reason: unknown) => {
          sampling.abort()
          return { status: "rejected" as const, reason }
        },
      )
      .finally(() => {
        pending--
        ready.resolve()
      })
    outcomes.push(outcome)
    drained = outcome.then(() => {})
  }

  async function drain() {
    for (const outcome of await Promise.all(outcomes)) {
      if (outcome.status === "rejected") throw outcome.reason
    }
  }

  return {
    start,
    drain,
    get pending() {
      return pending > 0
    },
    get dispatched() {
      return dispatchedIds.size > 0
    },
    signal: sampling.signal,
    // Steering stops sampling and queued starts. Running tools use the turn signal.
    stopSampling: () => sampling.abort(),
    async prepareRetry() {
      await drain()
      batch = new ToolResultBatch()
    },
    async release(plan: ToolExecutionScope["toolPlan"] | undefined) {
      const stopped = await Promise.all(outcomes)
      await settleTaskResources(async () => {
        await plan?.release()
        for (const outcome of stopped) {
          if (
            outcome.status === "rejected" &&
            outcome.reason instanceof TaskCleanupError
          )
            throw outcome.reason
        }
      })
      return { calls, durationMs }
    },
  }
}
