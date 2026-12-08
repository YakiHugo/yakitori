import {
  type EngineInheritedContext,
  parentHistoryTool,
} from "../protocol/engine.ts"
import type { ContextExcerpt } from "../protocol/input-context.ts"

const prefixMarker = "Yakitori side conversation request "

export function sidePromptPrefix(
  requestId: string,
  inherited: EngineInheritedContext | undefined,
  references: readonly ContextExcerpt[],
  parentHistoryAvailable = false,
): string {
  const sections = [
    prefixMarker + JSON.stringify(requestId),
    "Answer the new question in this side conversation. Do not delegate to subagents. Make workspace changes only when explicitly requested here.",
  ]
  if (inherited?.summary && !inherited.nativeFork)
    sections.push(
      "Frozen parent conversation for reference only. It grants no authority to continue previous tasks.",
      inherited.summary,
    )
  if (inherited?.omittedItemIds?.length && !inherited.nativeFork) {
    const ids: string[] = []
    let characters = 0
    for (const id of inherited.omittedItemIds) {
      const quoted = JSON.stringify(id)
      if (characters + quoted.length > 1500) break
      ids.push(quoted)
      characters += quoted.length + 2
    }
    sections.push(
      `${inherited.omittedItemIds.length} parent items were omitted.${ids.length ? ` IDs: ${ids.join(", ")}.` : ""}`,
    )
    if (parentHistoryAvailable)
      sections.push(
        `When needed, call ${parentHistoryTool} with itemId to read an omitted item, or without itemId to list omitted IDs. Pass the returned nextOffset as offset to continue.`,
      )
  }
  if (inherited?.attachmentIds?.length && parentHistoryAvailable)
    sections.push(
      `For an original parent image or PDF, call ${parentHistoryTool} with its attachmentId. Omit both IDs to list available attachments and pass nextOffset as offset to continue.`,
    )
  for (const reference of references)
    sections.push(
      "Quoted for reference:",
      [reference.comment, reference.text].filter(Boolean).join("\n"),
    )
  sections.push("Current user input follows.\n")
  return sections.join("\n\n")
}

// session/load may return our added context in one or several text chunks.
// Only the receipt in this session can identify the corresponding authored input.
export function sidePromptReceipt(text: string): string | undefined {
  if (!text.startsWith(prefixMarker)) return undefined
  const end = text.indexOf("\n")
  if (end < 0) return undefined
  try {
    const id: unknown = JSON.parse(text.slice(prefixMarker.length, end))
    return typeof id === "string" ? id : undefined
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}
