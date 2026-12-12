import type { AuxiliaryUsageSource } from "../core/rollout.ts"
import type { ThreadStore } from "../core/thread-store.ts"
import { createRequestId } from "../kernel/ids.ts"
import type { ModelUsage } from "../runtime/models/model.ts"

// Auxiliary requests can use a different account from the conversation. Keep
// each provider-reported sample separate from the main turn's token counters.
export async function recordAuxiliaryUsage(
  store: ThreadStore,
  sessionId: string,
  source: AuxiliaryUsageSource,
  target: Readonly<{ provider: string; model: string }>,
  usage: ModelUsage,
): Promise<void> {
  await store.appendItems(sessionId, [
    {
      type: "auxiliary_usage",
      source,
      occurredAt: new Date().toISOString(),
      requestId: createRequestId(),
      provider: target.provider,
      model: target.model,
      usage: {
        inputTokens: usage.inputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
        ...(usage.cacheReadInputTokens === undefined
          ? {}
          : { cacheReadInputTokens: usage.cacheReadInputTokens }),
        ...(usage.cacheWriteInputTokens === undefined
          ? {}
          : { cacheWriteInputTokens: usage.cacheWriteInputTokens }),
      },
    },
  ])
  await store.flushThread(sessionId)
}
