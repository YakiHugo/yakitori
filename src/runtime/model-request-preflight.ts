import type { ResponseItemEnvelope } from "../core/rollout.ts"
import { estimateHistoryTokens } from "./models/model-request-budget.ts"
import type { StepContext } from "./tools/spec-plan.ts"

export function assessModelRequest(input: {
  readonly history: readonly ResponseItemEnvelope[]
  readonly activeContextTokens: number | undefined
  readonly autoCompactPrefillTokens: number | undefined
  readonly historyAnchorItemId: string | undefined
  readonly baselineProvider: string | undefined
  readonly baselineModel: string | undefined
  readonly step: StepContext
}): Readonly<{ shouldCompact: boolean; activeTokens: number }> {
  const anchorIndex =
    input.historyAnchorItemId === undefined
      ? -1
      : input.history.findIndex((item) => item.id === input.historyAnchorItemId)
  const hasAnchoredMeasurement =
    input.activeContextTokens !== undefined && anchorIndex >= 0
  const baselineMatches =
    hasAnchoredMeasurement &&
    input.baselineProvider === input.step.target.provider &&
    input.baselineModel === input.step.target.model
  const estimatedHistoryTokens = estimateHistoryTokens(
    input.history.map(({ item }) => item),
    input.step.imageTokenEstimator,
  )
  const anchoredTokens = hasAnchoredMeasurement
    ? input.activeContextTokens +
      estimateHistoryTokens(
        input.history.slice(anchorIndex + 1).map(({ item }) => item),
        input.step.imageTokenEstimator,
      )
    : undefined
  // A foreign model's measurement is not a calibrated prefix for the target
  // tokenizer, but it remains a conservative high-water mark for downshifts.
  const requestTokens = baselineMatches
    ? (anchoredTokens ?? estimatedHistoryTokens)
    : Math.max(estimatedHistoryTokens, anchoredTokens ?? 0)
  const fullContextLimit =
    input.step.configuration.modelCapacity?.inputContextLimitTokens
  const scopeTokens =
    input.step.configuration.autoCompact.scope === "body_after_prefix"
      ? baselineMatches && input.autoCompactPrefillTokens !== undefined
        ? Math.max(0, requestTokens - input.autoCompactPrefillTokens)
        : 0
      : requestTokens
  const autoCompactLimit = input.step.configuration.autoCompact.limitTokens
  return {
    activeTokens: requestTokens,
    shouldCompact:
      (autoCompactLimit !== undefined && scopeTokens >= autoCompactLimit) ||
      (fullContextLimit !== undefined && requestTokens >= fullContextLimit),
  }
}
