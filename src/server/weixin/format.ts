import type { RuntimePermissionRequest } from "../../protocol/permissions.ts"
import type { ExternalPermission } from "./external-turn.ts"
import {
  type WeixinMessage,
  type WeixinMessageItem,
  WeixinMessageItemType,
} from "./ilink-client.ts"

export const WEIXIN_TEXT_CHUNK_LIMIT = 4000

export function weixinPermissionPrompt(
  code: string,
  request: RuntimePermissionRequest | ExternalPermission,
): Readonly<{ text: string; canApprove: boolean }> {
  const details = [
    `Super Agent 需要确认 · ${request.action}`,
    request.workingDirectory,
    request.subject,
    request.reason,
  ]
    .filter(Boolean)
    .join("\n")
  const external = "external" in request ? request : undefined
  const deny = !external || external.denyOptionId ? `\n拒绝 /deny ${code}` : ""
  const text = `${details}\n\n仅本次允许 /allow ${code}${deny}`
  // Never ask someone to approve a truncated command or relay a likely secret.
  const sensitive =
    /(?:bearer\s+\S+|(?:password|token|api[_-]?key|secret)["']?\s*[:=]|-----BEGIN .*PRIVATE KEY|(?:sk-|gh[pousr]_)[\w-]{16,})/i
  if (
    (external && !external.allowOptionId) ||
    text.length > WEIXIN_TEXT_CHUNK_LIMIT ||
    sensitive.test(details)
  ) {
    return {
      text: `请在桌面端查看并确认 ${request.action}。${deny}`,
      canApprove: false,
    }
  }
  return { text, canApprove: true }
}

const CJK_RE = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]/

export type ExtractedWeixinInbound = Readonly<{
  text: string
  mediaItems: readonly WeixinMessageItem[]
  missingTranscript: boolean
}>

// Only run these shortcuts on a complete message typed by the owner. In
// particular, "不要取消任务" must remain ordinary input.
export function weixinCommand(text: string): string | undefined {
  if (/^(?:\/|\/menu|菜单|帮助|命令)$/i.test(text)) return "/help"
  if (
    /^(?:\/tasks|进度|查看进度|任务状态|任务列表|你在干嘛[？?]?)$/i.test(text)
  )
    return "/status"
  if (/^(?:\/stop|停止任务|取消任务)$/i.test(text)) return "/cancel"
  if (/^(?:新会话|新建会话|新开会话)$/.test(text)) return "/new"
  if (/^(?:项目|项目列表|查看项目)$/.test(text)) return "/project"
  if (/^(?:会话|会话列表|查看会话)$/.test(text)) return "/session"
  if (/^继续(?:昨天的任务|「[^」\n]+」)[。！!？?]?$/.test(text))
    return "/resume"
  if (/^切换项目\s/.test(text)) return text.replace(/^切换项目/, "/project")
  if (/^(?:切换会话|继续会话)\s/.test(text))
    return text.replace(/^(?:切换会话|继续会话)/, "/session")
  if (/^发送文件(?:\s|$)/.test(text)) return text.replace(/^发送文件/, "/send")
  return /^\/[\w-]+(?:\s|$)/.test(text) ? text : undefined
}

function describeRefItem(item: WeixinMessageItem | undefined): string {
  if (!item) return ""
  if (item.type === WeixinMessageItemType.TEXT) {
    return item.text_item?.text?.trim() ?? ""
  }
  if (item.type === WeixinMessageItemType.VOICE) {
    return item.voice_item?.text?.trim() || "[Voice]"
  }
  if (item.type === WeixinMessageItemType.IMAGE) return "[Image]"
  if (item.type === WeixinMessageItemType.FILE) return "[File]"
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
  const mediaItems: WeixinMessageItem[] = []
  let missingTranscript = false

  for (const item of message.item_list ?? []) {
    if (item.type === WeixinMessageItemType.TEXT) {
      const body = item.text_item?.text?.trim() ?? ""
      if (body && item.ref_msg) {
        const quoted =
          item.ref_msg.title?.trim() ||
          describeRefItem(item.ref_msg.message_item)
        if (quoted) {
          parts.push(`> ${quoted.replace(/\n/g, "\n> ")}`)
        }
      }
      if (body) parts.push(body)
      continue
    }
    if (item.type === WeixinMessageItemType.VOICE) {
      const transcript = item.voice_item?.text?.trim()
      if (transcript) parts.push(transcript)
      else missingTranscript = true
      continue
    }
    if (
      item.type === WeixinMessageItemType.IMAGE ||
      item.type === WeixinMessageItemType.FILE ||
      item.type === WeixinMessageItemType.VIDEO
    ) {
      mediaItems.push(item)
    }
  }

  return {
    text: parts.join("\n").trim(),
    mediaItems,
    missingTranscript,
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
