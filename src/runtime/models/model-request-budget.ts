import { readImageDimensions } from "../../kernel/image-metadata.ts"
import { nativeDeferredToolProtocol } from "../deferred-tool-loading.ts"
import type { ModelImageBlock, ModelMessage, ModelRequest } from "./model.ts"
import type { ImageTokenEstimator } from "../providers/openai-image-budget.ts"

const HIGH_DETAIL_IMAGE_TOKENS = 2_000
const ORIGINAL_IMAGE_PATCH_SIZE = 32
const ORIGINAL_IMAGE_MAX_PATCHES = 10_000
const APPROX_BYTES_PER_TOKEN = 4

export type ModelRequestBudget = Readonly<{
  envelopeTokens: number
  systemTokens: number
  messageTokens: number
  toolTokens: number
  imageTokens: number
  estimatedInputTokens: number
  outputReserveTokens: number
  requiredContextTokens: number
}>

export function estimateModelRequestBudget(
  request: ModelRequest,
  imageTokenEstimator: ImageTokenEstimator = estimateImageTokens,
  imageStage: "history" | "prepared" = "prepared",
): ModelRequestBudget {
  const envelopeTokens = estimateTextTokens(
    JSON.stringify({
      target: request.target,
      cacheKey: request.cacheKey,
      maxOutputTokens: request.maxOutputTokens,
      toolChoice: request.toolChoice,
      parallelToolCalls: request.parallelToolCalls,
      outputFormat: request.outputFormat,
      providerOptions:
        request.providerOptions === undefined
          ? undefined
          : {
              ...request.providerOptions,
              body: { ...request.providerOptions.body, tools: undefined },
            },
    }),
  )
  const systemTokens = estimateTextTokens(JSON.stringify(request.system))
  const messageTokens = request.messages.reduce(
    (total, message) => total + estimateMessageTextTokens(message),
    0,
  )
  const budgetedTools =
    nativeDeferredToolProtocol(request) === undefined
      ? request.tools
      : request.tools.filter((tool) => tool.deferLoading !== true)
  const toolTokens =
    estimateTextTokens(JSON.stringify(budgetedTools)) +
    (request.providerOptions?.body.tools === undefined
      ? 0
      : estimateTextTokens(JSON.stringify(request.providerOptions.body.tools)))
  const imageTokens = request.messages.reduce(
    (total, message) =>
      total + estimateVisualTokens(message, imageTokenEstimator, imageStage),
    0,
  )
  const estimatedInputTokens =
    envelopeTokens + systemTokens + messageTokens + toolTokens + imageTokens
  const outputReserveTokens = request.maxOutputTokens ?? 0
  return {
    envelopeTokens,
    systemTokens,
    messageTokens,
    toolTokens,
    imageTokens,
    estimatedInputTokens,
    outputReserveTokens,
    requiredContextTokens: estimatedInputTokens + outputReserveTokens,
  }
}

function estimateTextTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, "utf8") / APPROX_BYTES_PER_TOKEN)
}

// Only history added since the provider's last measured response needs a
// local estimate. Image payload bytes are transport data, not text tokens.
export function estimateHistoryTokens(
  messages: readonly ModelMessage[],
  imageTokenEstimator: ImageTokenEstimator = estimateImageTokens,
  imageStage: "history" | "prepared" = "history",
): number {
  return messages.reduce(
    (total, message) =>
      total +
      estimateMessageTextTokens(message) +
      estimateVisualTokens(message, imageTokenEstimator, imageStage),
    0,
  )
}

function estimateVisualTokens(
  message: ModelMessage,
  estimate: ImageTokenEstimator,
  stage: "history" | "prepared",
): number {
  if (message.role !== "user" && message.role !== "tool") return 0
  return message.content.reduce((total, block) => {
    // Use the same local proxy as history until measured usage is available.
    if (block.type === "video")
      return total + estimate({ type: "image", ...block.storyboard }, stage)
    return block.type === "image" ? total + estimate(block, stage) : total
  }, 0)
}

function estimateMessageTextTokens(message: ModelMessage): number {
  if (message.role === "compaction")
    return message.mode === "opaque"
      ? message.estimatedTokens
      : estimateTextTokens(message.text)
  if (message.role !== "assistant")
    return (
      estimateTextTokens(JSON.stringify(message, omitImagePayload)) +
      (message.role === "tool" || message.role === "user"
        ? message.content.reduce(
            (total, block) =>
              total +
              (block.type === "document"
                ? Math.ceil(block.sizeBytes / APPROX_BYTES_PER_TOKEN)
                : 0),
            0,
          )
        : 0)
    )
  return estimateTextTokens(JSON.stringify(message))
}

function omitImagePayload(_key: string, value: unknown): unknown {
  if (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    (value.type === "image" ||
      value.type === "document" ||
      value.type === "video") &&
    "data" in value &&
    typeof value.data === "string"
  ) {
    return { ...value, data: "" }
  }
  return value
}

// Legacy cross-provider heuristic, not a verified model limit or upper bound.
// Callers with captured native model facts supply a provider-specific estimator.
export function estimateImageTokens(image: ModelImageBlock): number {
  if ((image.detail ?? "high") !== "original") {
    return HIGH_DETAIL_IMAGE_TOKENS
  }
  const bytes = "data" in image ? Buffer.from(image.data, "base64") : undefined
  const dimensions =
    bytes === undefined
      ? undefined
      : readImageDimensions(bytes, image.mediaType)
  if (dimensions === undefined) return HIGH_DETAIL_IMAGE_TOKENS
  const patchesWide = Math.ceil(dimensions.width / ORIGINAL_IMAGE_PATCH_SIZE)
  const patchesHigh = Math.ceil(dimensions.height / ORIGINAL_IMAGE_PATCH_SIZE)
  return Math.min(patchesWide * patchesHigh, ORIGINAL_IMAGE_MAX_PATCHES)
}
