import type { EngineTurnUsageEvent } from "../../../protocol/engine.ts"
import { isJsonObject } from "../../../protocol/json.ts"

// session/prompt reports one prompt, including when several prompts steer a
// single host turn. A usage_update notification describes the context window.
export function acpPromptUsage(
  response: Record<string, unknown>,
  antigravity: boolean,
): EngineTurnUsageEvent["usage"] | undefined {
  const usage = isJsonObject(response.usage) ? response.usage : {}
  const cost = response.cost ?? usage.cost
  const usd =
    isJsonObject(cost) && cost.currency === "USD" ? cost.amount : undefined
  const reportedCostUsd =
    typeof usd === "number" && Number.isFinite(usd) && usd >= 0
      ? usd
      : undefined
  const input = tokenCount(usage.inputTokens)
  const output = tokenCount(usage.outputTokens)
  if (input === undefined || output === undefined) {
    if (reportedCostUsd === undefined) return undefined
    return {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 0,
      reportedCostUsd,
    }
  }
  const cacheReadInputTokens = tokenCount(usage.cachedReadTokens) ?? 0
  const cacheWriteInputTokens = tokenCount(usage.cachedWriteTokens) ?? 0
  const cache = cacheReadInputTokens + cacheWriteInputTokens
  const thought = tokenCount(usage.thoughtTokens) ?? 0
  const total = tokenCount(usage.totalTokens)
  // Engines may break out cache/reasoning from their reported input/output.
  // Reconcile with the reported total before adding an already-included subset.
  const extra = total === undefined ? undefined : total - input - output
  const separateCache =
    extra === cache ||
    extra === cache + thought ||
    (extra !== 0 && (cache > input || (extra === undefined && antigravity)))
  const inputTokens = input + (separateCache ? cache : 0)
  const outputTokens =
    output +
    (total === inputTokens + output + thought ||
    (total === undefined && thought > output)
      ? thought
      : 0)
  if (cache > inputTokens || !Number.isSafeInteger(inputTokens + outputTokens))
    return undefined
  return {
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheWriteInputTokens,
    ...(reportedCostUsd === undefined ? {} : { reportedCostUsd }),
  }
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined
}
