import type { ResponseItemEnvelope } from "../core/rollout.ts"
import type { RolloutAssets } from "../core/rollout-assets.ts"
import type { ModelMessage } from "./models/model.ts"
import {
  completeToolCallHistory,
  historyMessageForRequest,
} from "./models/model-history.ts"
import { prepareModelMedia } from "./models/model-media.ts"
import {
  estimateHistoryTokens,
  estimateModelRequestBudget,
} from "./models/model-request-budget.ts"
import type { StepContext } from "./tools/spec-plan.ts"

export function stepMediaOptions(
  step: StepContext,
  rolloutAssets: RolloutAssets | undefined,
  signal: AbortSignal,
) {
  return {
    target: step.target,
    imageCapabilities: step.modelInfo,
    nativeVideo:
      step.modelInfo.nativeVideo?.mode === "hosted" &&
      (step.toolRouter.modelDefinitions.length > 0 ||
        step.modelInfo.toolPolicy === "chat_only")
        ? undefined
        : step.modelInfo.nativeVideo,
    deferImagePreparation: step.deferImagePreparation,
    rolloutAssets,
    documentReading: step.documentReading,
    userDocumentReading: step.userDocumentReading,
    signal,
  }
}

export async function estimateCheckpointTokens(
  history: readonly ResponseItemEnvelope[],
  step: StepContext,
  assets: RolloutAssets | undefined,
  signal: AbortSignal,
): Promise<number> {
  const messages = await prepareModelMedia(
    completeToolCallHistory(
      history.map(historyMessageForRequest),
      step.toolRouter.exposes,
    ),
    stepMediaOptions(step, assets, signal),
  )
  return estimateModelRequestBudget(
    {
      target: step.target,
      system: [step.configuration.baseInstructions],
      messages,
      tools: step.toolRouter.modelDefinitions,
      toolWireProtocol: step.toolWireProtocol,
    },
    step.imageTokenEstimator,
  ).estimatedInputTokens
}

export function assessModelRequest(
  input: Readonly<{
    history: readonly ResponseItemEnvelope[]
    messages: readonly ModelMessage[]
    activeContextTokens: number | undefined
    autoCompactPrefillTokens: number | undefined
    historyAnchorItemId: string | undefined
    baselineProvider: string | undefined
    baselineModel: string | undefined
    step: StepContext
  }>,
): Readonly<{
  shouldCompact: boolean
  activeTokens: number
  remainingTokens: number
}> {
  const anchorIndex =
    input.historyAnchorItemId === undefined
      ? -1
      : input.history.findIndex((item) => item.id === input.historyAnchorItemId)
  const hasAnchoredMeasurement =
    input.activeContextTokens !== undefined &&
    anchorIndex >= 0 &&
    input.messages.length === input.history.length
  const baselineMatches =
    hasAnchoredMeasurement &&
    input.baselineProvider === input.step.target.provider &&
    input.baselineModel === input.step.target.model
  const anchoredTokens = hasAnchoredMeasurement
    ? input.activeContextTokens +
      estimateHistoryTokens(
        input.messages.slice(anchorIndex + 1),
        input.step.imageTokenEstimator,
        "prepared",
      )
    : undefined
  // A foreign model's measurement is not a calibrated prefix for the target
  // tokenizer, but it remains a conservative high-water mark for downshifts.
  const requestTokens =
    baselineMatches && anchoredTokens !== undefined
      ? anchoredTokens
      : Math.max(
          estimateHistoryTokens(
            input.messages,
            input.step.imageTokenEstimator,
            "prepared",
          ),
          anchoredTokens ?? 0,
        )
  const fullContextLimit =
    input.step.configuration.modelCapacity?.inputContextLimitTokens
  const scopeTokens =
    input.step.configuration.autoCompact.scope === "body_after_prefix"
      ? baselineMatches && input.autoCompactPrefillTokens !== undefined
        ? Math.max(0, requestTokens - input.autoCompactPrefillTokens)
        : 0
      : requestTokens
  const autoCompactLimit = input.step.configuration.autoCompact.limitTokens
  const remainingTokens = Math.min(
    (autoCompactLimit ?? Infinity) - scopeTokens,
    (fullContextLimit ?? Infinity) - requestTokens,
  )
  return {
    activeTokens: requestTokens,
    remainingTokens,
    shouldCompact: remainingTokens <= 0,
  }
}
