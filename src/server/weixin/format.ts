import {
  WeixinMessageItemType,
  type WeixinMessage,
  type WeixinMessageItem,
} from "./ilink-client.ts"

export const WEIXIN_TEXT_CHUNK_LIMIT = 4000

const CJK_RE = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]/

export type ExtractedWeixinInbound = Readonly<{
  text: string
  hasTextContent: boolean
  unsupportedLabels: readonly string[]
}>

function describeRefItem(item: WeixinMessageItem | undefined): string {
  if (!item) return ""
  if (item.type === WeixinMessageItemType.TEXT) {
    return item.text_item?.text?.trim() ?? ""
  }
  if (item.type === WeixinMessageItemType.VOICE) {
    return item.voice_item?.text?.trim() || "[Voice]"
  }
  if (item.type === WeixinMessageItemType.IMAGE) return "[Image]"
  if (item.type === WeixinMessageItemType.FILE) {
    return item.file_item?.file_name
      ? `[File: ${item.file_item.file_name}]`
      : "[File]"
  }
  if (item.type === WeixinMessageItemType.VIDEO) return "[Video]"
  return ""
}

/**
 * Extract normalized text from a Weixin user message.
 * Uses WeChat's official voice-to-text transcript when present and reports
 * unsupported media types without silently dropping context.
 */
export function extractInboundText(
  message: WeixinMessage,
): ExtractedWeixinInbound {
  const parts: string[] = []
  const unsupportedLabels: string[] = []
  let hasTextContent = false

  for (const item of message.item_list ?? []) {
    if (item.type === WeixinMessageItemType.TEXT) {
      const body = item.text_item?.text?.trim() ?? ""
      if (item.ref_msg) {
        const quoted =
          item.ref_msg.title?.trim() ||
          describeRefItem(item.ref_msg.message_item)
        if (quoted) {
          parts.push(`> ${quoted}`)
        }
      }
      if (body) {
        parts.push(body)
        hasTextContent = true
      }
      continue
    }
    if (item.type === WeixinMessageItemType.VOICE) {
      const transcript = item.voice_item?.text?.trim()
      if (transcript) {
        parts.push(transcript)
        hasTextContent = true
      } else {
        unsupportedLabels.push("Voice")
      }
      continue
    }
    if (item.type === WeixinMessageItemType.IMAGE) {
      unsupportedLabels.push("Image")
      continue
    }
    if (item.type === WeixinMessageItemType.FILE) {
      unsupportedLabels.push(
        item.file_item?.file_name
          ? `File (${item.file_item.file_name})`
          : "File",
      )
      continue
    }
    if (item.type === WeixinMessageItemType.VIDEO) {
      unsupportedLabels.push("Video")
    }
  }

  return {
    text: parts.join("\n").trim(),
    hasTextContent,
    unsupportedLabels,
  }
}

/**
 * Strip markdown syntax known to render poorly in WeChat ClawBot while
 * preserving fenced code blocks, inline code, tables, horizontal rules and bold.
 */
export function filterWeixinMarkdown(input: string): string {
  const lines = input.split("\n")
  const out: string[] = []
  let inFence = false

  for (const line of lines) {
    if (line.trimStart().startsWith("```")) {
      inFence = !inFence
      out.push(line)
      continue
    }
    if (inFence) {
      out.push(line)
      continue
    }

    let next = line
    // Strip H5/H6 heading markers (keep text)
    next = next.replace(/^#{5,6}\s+/, "")
    // Remove markdown image embeds ![alt](url)
    next = next.replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    // Strip bold-italic wrapping CJK characters (***中文*** / ___中文___)
    next = next.replace(/\*\*\*([^*\n]+)\*\*\*/g, (full, inner: string) =>
      CJK_RE.test(inner) ? inner : full,
    )
    next = next.replace(/___([^_\n]+)___/g, (full, inner: string) =>
      CJK_RE.test(inner) ? inner : full,
    )
    // Strip single-marker italic wrapping CJK characters (*中文* / _中文_)
    next = next.replace(
      /(?<!\*)\*(?!\*)([^*\n]+?)(?<!\*)\*(?!\*)/g,
      (full, inner: string) => (CJK_RE.test(inner) ? inner : full),
    )
    next = next.replace(
      /(?<!_)_(?!_)([^_\n]+?)(?<!_)_(?!_)/g,
      (full, inner: string) => (CJK_RE.test(inner) ? inner : full),
    )
    out.push(next)
  }

  return out.join("\n").trim()
}

/** Split outbound WeChat text into chunks no longer than `maxChars`. */
export function chunkWeixinText(
  input: string,
  maxChars = WEIXIN_TEXT_CHUNK_LIMIT,
): string[] {
  const text = input.trim()
  if (!text) return []
  if (text.length <= maxChars) return [text]

  const chunks: string[] = []
  let remaining = text
  while (remaining.length > maxChars) {
    const slice = remaining.slice(0, maxChars)
    let splitAt = slice.lastIndexOf("\n\n")
    if (splitAt < Math.floor(maxChars * 0.4)) {
      splitAt = slice.lastIndexOf("\n")
    }
    if (splitAt < Math.floor(maxChars * 0.3)) {
      splitAt = slice.lastIndexOf(" ")
    }
    if (splitAt <= 0) {
      splitAt = maxChars
    }
    const piece = remaining.slice(0, splitAt).trim()
    if (piece) chunks.push(piece)
    remaining = remaining.slice(splitAt).trimStart()
  }
  if (remaining) chunks.push(remaining)
  return chunks
}
