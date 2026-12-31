import { InvalidImageDataError } from "../../kernel/image-metadata.ts"
import type { RolloutAssets } from "../../core/rollout-assets.ts"
import { formatPromptMentionContext } from "../../shared/prompt-mentions.ts"
import { formatInputContext } from "../../shared/input-context.ts"
import type {
  ModelImageBlock,
  ModelMessage,
  ModelTarget,
  ModelUserContentBlock,
} from "./model.ts"
import type { ModelCapabilities, ResolvedModel } from "./model-catalog.ts"
import { adaptImagesForModel } from "./model-images.ts"
import type { DocumentReadingCapabilities } from "./prepare-model-document.ts"
import { prepareModelImage, validateModelImage } from "./prepare-model-image.ts"

export async function prepareModelMedia(
  messages: readonly ModelMessage[],
  input: Readonly<{
    deferImagePreparation?: boolean
    target: ModelTarget
    nativeVideo?: ResolvedModel["nativeVideo"]
    imageCapabilities: Pick<
      ModelCapabilities,
      "imageDetailModes" | "inputModalities"
    >
    rolloutAssets: RolloutAssets | undefined
    documentReading: DocumentReadingCapabilities
    userDocumentReading: DocumentReadingCapabilities
    onSharedPdfLimit?: () => void
    signal?: AbortSignal
  }>,
): Promise<readonly ModelMessage[]> {
  const adapted = adaptImagesForModel(
    messages,
    input.target,
    input.imageCapabilities,
    input.nativeVideo,
  ).messages
  const { createNativePdfBudget, prepareModelDocuments } = await import(
    "./prepare-model-document.ts"
  )
  const nativePdfBudget = createNativePdfBudget(
    input.userDocumentReading.nativePdfLimits ??
      input.documentReading.nativePdfLimits,
    // Images and PDF pages share Anthropic's allowance. Reserve all ordinary
    // image occurrences first, including later messages, so an earlier PDF
    // cannot displace them. History/cache reuse does not deduplicate the wire.
    adapted.reduce(
      (count, message) =>
        count +
        (message.role === "user" || message.role === "tool"
          ? message.content.filter((block) => block.type === "image").length
          : 0),
      0,
    ),
    input.onSharedPdfLimit,
  )
  const delegateImages = input.deferImagePreparation === true
  const resolved: ModelMessage[] = []
  // Project messages in order so a history full of PDFs cannot launch one
  // rasterization worker per message concurrently.
  for (const [messageIndex, message] of adapted.entries()) {
    if (message.role !== "user" && message.role !== "tool") {
      resolved.push(message)
      continue
    }
    const resolveImage = async (image: ModelImageBlock) => {
      if ("data" in image && image.data !== undefined) {
        if (delegateImages) {
          await validateModelImage(
            Buffer.from(image.data, "base64"),
            input.signal,
          )
          return image
        }
        return prepareModelImage(
          Buffer.from(image.data, "base64"),
          image.detail ?? "high",
          input.signal,
        )
      }
      return image
    }
    const content: ModelUserContentBlock[] = []
    // PDF raster/text fallback expands at its source slot, not after later text
    // or other assets. Keep the existing sequential PDF cache/budget boundary.
    for (const [contentIndex, block] of message.content.entries()) {
      if (block.type === "image") {
        try {
          content.push(await resolveImage(block))
        } catch (cause) {
          if (cause instanceof InvalidImageDataError)
            throw new InvalidImageDataError(
              `Image in ${message.role} message ${messageIndex + 1}, part ${contentIndex + 1}: ${cause.message}`,
              { cause },
            )
          throw cause
        }
      } else if (block.type === "video" || block.type === "text")
        content.push(block)
      else {
        const projected = await prepareModelDocuments(
          [block],
          input.rolloutAssets,
          message.role === "user"
            ? input.userDocumentReading
            : input.documentReading,
          input.signal,
          nativePdfBudget,
        )
        if (projected.content !== "")
          content.push({ type: "text", text: projected.content })
        content.push(...projected.images, ...projected.documents)
      }
    }
    if (message.role === "user") {
      const { contextAttachments, ...user } = message
      const userText = content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n")
      const mentionContext = formatPromptMentionContext(userText)
      if (mentionContext !== undefined)
        content.push({ type: "text", text: mentionContext })
      if (contextAttachments?.length)
        content.push({
          type: "text",
          text: formatInputContext(contextAttachments),
        })
      resolved.push({ ...user, content })
    } else if (content.every((block) => block.type !== "video"))
      resolved.push({ ...message, content })
    else throw new Error("Tool results cannot contain video attachments.")
  }
  return resolved
}
