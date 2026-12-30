import {
  defaultPreferences,
  type Preferences,
} from "../protocol/preferences.ts"
import type {
  SessionAttentionNotification,
  SessionCompletedNotification,
} from "../protocol/rpc-methods.ts"
import {
  sessionAttentionMethod,
  sessionCompletedMethod,
} from "../protocol/rpc-wire.ts"
import { markdownVisibleText } from "../shared/markdown-visible-text.ts"

// Cap both the streaming ACP buffer and the input to the Markdown parser
// at 16 KiB of UTF-16 text, regardless of the size of the final answer.
export const notificationScanLimit = 8192

function excerpt(
  raw: string | undefined,
  markdown = false,
): string | undefined {
  if (!raw) return
  const prefix = raw.slice(0, notificationScanLimit)
  const text = (
    markdown
      ? markdownVisibleText(prefix, undefined, { proseOnly: true })
      : prefix
  )
    .replace(/\p{Bidi_Control}/gu, "")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim()
  // Keep obvious credentials, signed URLs, and authorization headers out
  // of OS banners, including when they appear in a provider error.
  if (
    !text ||
    /(?:bearer\s+|(?:token|password|secret|api[_-]?key|authorization)["']?\s*[:=]|(?:sk-|gh[pousr]_)[\w-]{8}|https?:\/\/\S*[?@])/iu.test(
      text,
    )
  )
    return
  const chars = Array.from(text)
  return chars.length > 100 ? `${chars.slice(0, 99).join("").trimEnd()}…` : text
}

// Completion also drives usage refreshes, so keep publishing its identity
// even when notifications are disabled. Never broadcast the source text.
export function createSessionNotifications(
  broadcast: (method: string, params: unknown) => void,
  preferences: () => Preferences | undefined,
) {
  return (
    event: SessionCompletedNotification | SessionAttentionNotification,
  ) => {
    const prefs = preferences() ?? defaultPreferences
    const { title, preview, ...identity } = event
    const attention = "kind" in event
    const enabled =
      "requestId" in event
        ? prefs.notificationRequests
        : attention || event.automationStatus === "failed"
          ? prefs.notificationFailures
          : prefs.notificationReplies
    const show = enabled && prefs.notificationMode !== "off"
    if (attention && !show && event.kind !== "resolved") return
    const details =
      show &&
      prefs.notificationPreviews &&
      !(attention && event.kind === "resolved")
    broadcast(attention ? sessionAttentionMethod : sessionCompletedMethod, {
      ...identity,
      ...(details
        ? {
            title: excerpt(title),
            preview: excerpt(
              attention && event.kind === "failed"
                ? preview?.split(/\r?\n/, 1)[0]
                : preview,
              !attention || event.kind === "question",
            ),
          }
        : { action: undefined }),
    })
  }
}
