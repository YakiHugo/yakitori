import type {
  ModelMessage,
  ModelTarget,
  ModelUserContentBlock,
  ModelToolContentBlock,
  ModelImageBlock,
  ModelTextBlock,
} from "./model.ts"
import {
  catalogModelCapabilities,
  type ModelCapabilities,
  type ResolvedModel,
} from "./model-catalog.ts"
import { videoFrameDescription } from "../../shared/video-frames.ts"

export type ModelImageAdaptation = Readonly<{
  messages: readonly ModelMessage[]
  omittedImageCount: number
  downgradedOriginalCount: number
}>

export function adaptImagesForModel(
  messages: readonly ModelMessage[],
  target: ModelTarget,
  capabilities: Pick<
    ModelCapabilities,
    "imageDetailModes" | "inputModalities"
  > = catalogModelCapabilities(target),
  nativeVideo?: ResolvedModel["nativeVideo"],
): ModelImageAdaptation {
  const supportsImages = capabilities.inputModalities.includes("image")
  const supportsOriginal = capabilities.imageDetailModes.includes("original")
  const shouldDowngradeOriginal = supportsImages && !supportsOriginal
  let omittedImageCount = 0
  let downgradedOriginalCount = 0
  let remainingVideoBytes =
    nativeVideo?.mode === "inline" ? nativeVideo.maxRequestBytes : Infinity
  // Adapt each image independently. New results must not move a cutoff
  // through the already sampled prefix or hide part of their own batch.
  const adaptContent = <
    T extends ModelUserContentBlock | ModelToolContentBlock,
  >(
    blocks: readonly T[],
  ): readonly (T | ModelImageBlock | ModelTextBlock)[] => {
    let changed = false
    let downgradedOriginal = false
    const content = blocks.map((block) => {
      if (block.type !== "image") return block
      if (!supportsImages) {
        omittedImageCount += 1
        changed = true
        return {
          type: "text" as const,
          text: `[Attached image was not sent because ${target.provider}/${target.model} does not have image input enabled. The user should select a verified vision-capable model if visual inspection is required.]`,
        }
      }
      if (!shouldDowngradeOriginal || block.detail !== "original") return block
      downgradedOriginalCount += 1
      changed = true
      downgradedOriginal = true
      return { ...block, detail: "high" as const }
    })
    if (!changed) return blocks
    return downgradedOriginal
      ? [
          ...content,
          {
            type: "text",
            text: `[Original image detail is not available for ${target.provider}/${target.model}; the image was sent using high detail.]`,
          },
        ]
      : content
  }
  const adaptMessage = (message: ModelMessage): ModelMessage => {
    if (message.role === "user") {
      const blocks = message.content.some((part) => part.type === "video")
        ? message.content.flatMap((part): ModelUserContentBlock[] => {
            if (part.type !== "video") return [part]
            if (!supportsImages) {
              omittedImageCount++
              return [
                {
                  type: "text",
                  text: `[Video ${JSON.stringify(part.name)} omitted. This model does not accept images.]`,
                },
              ]
            }
            const encodedBytes = 4 * Math.ceil(part.sizeBytes / 3)
            if (
              nativeVideo &&
              part.originalFor === target.provider &&
              encodedBytes < remainingVideoBytes
            ) {
              remainingVideoBytes -= encodedBytes
              return [part]
            }
            return [
              { type: "text", text: videoFrameDescription(part) },
              { type: "image", ...part.storyboard },
            ]
          })
        : message.content
      const content = adaptContent(blocks)
      return content === message.content ? message : { ...message, content }
    }
    if (message.role === "tool") {
      const content = adaptContent(message.content)
      return content === message.content ? message : { ...message, content }
    }
    return message
  }

  // Reserve inline space for the current prompt before older videos, while
  // keeping messages and parts in their original order on the wire.
  const adapted = [...messages]
  for (let index = adapted.length - 1; index >= 0; index--) {
    const message = adapted[index]
    if (message) adapted[index] = adaptMessage(message)
  }
  return {
    messages: adapted,
    omittedImageCount,
    downgradedOriginalCount,
  }
}
