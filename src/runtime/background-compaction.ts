import type { ResponseItemEnvelope } from "../core/rollout.ts"
import { retainDesktopFailuresInCheckpoint } from "../core/context-manager.ts"
import { estimateHistoryTokens } from "./models/model-request-budget.ts"
import type { ModelUsage } from "./models/model.ts"

export type BackgroundCompaction = Readonly<{
  epoch: string
  prefix: readonly ResponseItemEnvelope[]
  replacement: readonly ResponseItemEnvelope[]
  summary: string
}>

// At most one preparation belongs to a Turn. Observe failures immediately,
// even while the next sampling step or a tool is still running.
export class CompactionPreparation {
  readonly controller = new AbortController()
  readonly usage: ModelUsage[] = []
  readonly startedAt = Date.now()
  finishedAt?: number
  toolsDrainedAt?: number
  failure?: { cause: unknown }
  result?: BackgroundCompaction
  readonly work: Promise<void>
  readonly epoch: string
  readonly prefix: readonly ResponseItemEnvelope[]

  constructor(
    epoch: string,
    prefix: readonly ResponseItemEnvelope[],
    prepare: (
      job: CompactionPreparation,
    ) => Promise<BackgroundCompaction | undefined>,
  ) {
    this.epoch = epoch
    this.prefix = prefix
    this.work = prepare(this)
      .then(
        (result) => {
          if (result) this.result = result
        },
        (cause: unknown) => {
          this.failure = { cause }
        },
      )
      .finally(() => {
        this.finishedAt = Date.now()
      })
  }

  async settle(cancel: boolean) {
    if (cancel) this.controller.abort()
    await this.work
    if (this.failure) throw this.failure.cause
    if (!this.controller.signal.aborted) return this.result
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
  for (const { item } of prefix) {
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
    epoch: string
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
        ({ item }) => item.role === "user" || item.role === "developer",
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
    epoch: input.epoch,
    prefix: input.prefix,
    replacement,
    summary: input.summary,
  }
}
