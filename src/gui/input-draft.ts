import type {
  ImageAttachment,
  PdfAttachment,
  UserAttachment,
  VideoAttachment,
} from "../protocol/asset-types.ts"
import type { ContextExcerpt } from "../protocol/input-context.ts"
import type { InputContent, InputDraft } from "../protocol/user-input.ts"
import { createUserInput, inputContentText } from "../protocol/user-input.ts"
export type EditorPart =
  | Readonly<{ type: "text"; text: string }>
  | (Readonly<{ type: "image" }> & ImageAttachment)
  | (Readonly<{ type: "video" }> & VideoAttachment)
  | (Readonly<{ type: "document" }> & PdfAttachment)

function attachmentPart(item: UserAttachment): EditorPart {
  if ("storyboard" in item) return { type: "video", ...item }
  if (item.mediaType === "application/pdf") return { type: "document", ...item }
  return { type: "image", ...item }
}

export function draftFromEditorParts(
  parts: readonly EditorPart[],
  references?: readonly ContextExcerpt[],
): InputContent {
  let text = ""
  const elements: InputDraft["elements"][number][] = []
  const attachments: InputDraft["attachments"][number][] = []
  for (const part of parts) {
    if (part.type === "text") {
      text += part.text
      continue
    }
    const { type, ...attachment } = part
    const index = attachments.length
    attachments.push(attachment)
    if (type !== "document") continue
    const marker = `[Document ${index + 1}]`
    elements.push({
      startOffset: text.length,
      endOffset: text.length + marker.length,
      attachmentIndex: index,
    })
    text += marker
  }
  return createUserInput(text, attachments, elements, references)
}

export function draftToEditorParts(draft: InputDraft): readonly EditorPart[] {
  const parts: EditorPart[] = []
  let offset = 0
  const included = new Set<number>()
  for (const element of draft.elements) {
    if (element.startOffset > offset)
      parts.push({
        type: "text",
        text: draft.text.slice(offset, element.startOffset),
      })
    const attachment = draft.attachments[element.attachmentIndex]
    if (!attachment) throw new Error("Input marker has no attachment.")
    parts.push(attachmentPart(attachment))
    included.add(element.attachmentIndex)
    offset = element.endOffset
  }
  if (offset < draft.text.length)
    parts.push({ type: "text", text: draft.text.slice(offset) })
  for (const [index, attachment] of draft.attachments.entries())
    if (!included.has(index)) parts.push(attachmentPart(attachment))
  return parts
}

import { assetSourceKey } from "../protocol/asset-types.ts"

export function textInputDraft(text: string): InputDraft {
  return { kind: "input", text, elements: [], attachments: [] }
}
export function sameInputDraft(left: InputDraft, right: InputDraft): boolean {
  return (
    left.text === right.text &&
    JSON.stringify(left.elements) === JSON.stringify(right.elements) &&
    left.attachments.length === right.attachments.length &&
    left.attachments.every((attachment, index) => {
      const other = right.attachments[index]
      return (
        other !== undefined &&
        attachment.name === other.name &&
        attachment.mediaType === other.mediaType &&
        attachment.sizeBytes === other.sizeBytes &&
        (!("storyboard" in attachment) ||
          ("storyboard" in other &&
            attachment.durationMs === other.durationMs &&
            assetSourceKey(attachment.storyboard.file) ===
              assetSourceKey(other.storyboard.file))) &&
        ("detail" in attachment ? attachment.detail : undefined) ===
          ("detail" in other ? other.detail : undefined) &&
        assetSourceKey(attachment.file) === assetSourceKey(other.file)
      )
    })
  )
}
export function trimInputDraft(draft: InputDraft): InputDraft {
  const text = draft.text.trim()
  const shift = draft.text.length - draft.text.trimStart().length
  // History items may also carry old references. Only visible composer
  // references belong in a new submission.
  return {
    kind: "input",
    attachments: draft.attachments,
    text,
    elements: draft.elements.map((element) => ({
      ...element,
      startOffset: element.startOffset - shift,
      endOffset: element.endOffset - shift,
    })),
  }
}
export function joinInputDrafts(
  drafts: readonly (InputDraft | undefined)[],
): InputDraft {
  let text = ""
  const attachments: InputDraft["attachments"][number][] = []
  const elements: InputDraft["elements"][number][] = []
  for (const draft of drafts) {
    if (!draft || (!draft.text && !draft.attachments.length)) continue
    if (text && draft.text) text += "\n"
    const offset = text.length,
      attachmentOffset = attachments.length
    elements.push(
      ...draft.elements.map((element) => ({
        startOffset: element.startOffset + offset,
        endOffset: element.endOffset + offset,
        attachmentIndex: element.attachmentIndex + attachmentOffset,
      })),
    )
    text += draft.text
    attachments.push(...draft.attachments)
  }
  return { kind: "input", text, attachments, elements }
}
export function hasInputDraft(draft: InputDraft): boolean {
  return draft.text.length > 0 || draft.attachments.length > 0
}

// Transcript presentation has one text root. Wire/media ordering does not split
// selectable user text into unrelated coordinate systems.
export function inputDisplayParts(draft: InputDraft): readonly EditorPart[] {
  // Some stored messages include explicit image elements. Hide only those
  // ranges; users can write the same label themselves.
  const text = inputContentText({
    ...draft,
    elements: draft.elements.filter(
      ({ attachmentIndex }) =>
        draft.attachments[attachmentIndex]?.mediaType !== "application/pdf",
    ),
  })
  return [
    ...draft.attachments.map(attachmentPart),
    ...(text.trim() ? [{ type: "text" as const, text }] : []),
  ]
}
export function attachmentInputDraft(
  attachments: InputDraft["attachments"],
): InputDraft {
  return draftFromEditorParts(attachments.map(attachmentPart))
}

// Remove only the exact recovery prefix. Later edits keep their own draft;
// attachment indices and editor offsets move with the remaining text.
export function removeInputDraftPrefix(
  draft: InputDraft,
  prefix: InputDraft,
): InputDraft {
  if (sameInputDraft(draft, prefix)) return textInputDraft("")
  const boundary = prefix.text.length
  // An attachment-only fragment contributes no text separator when joined.
  const separator = boundary > 0 && draft.text.length > boundary ? "\n" : ""
  if (!draft.text.startsWith(prefix.text + separator)) return draft
  const initial = {
    ...draft,
    text: draft.text.slice(0, boundary),
    elements: draft.elements.filter((element) => element.endOffset <= boundary),
    attachments: draft.attachments.slice(0, prefix.attachments.length),
  }
  if (!sameInputDraft(initial, prefix)) return draft
  const shift = boundary + separator.length
  return {
    ...draft,
    text: draft.text.slice(shift),
    attachments: draft.attachments.slice(prefix.attachments.length),
    elements: draft.elements
      .filter((element) => element.startOffset >= shift)
      .map((element) => ({
        startOffset: element.startOffset - shift,
        endOffset: element.endOffset - shift,
        attachmentIndex: element.attachmentIndex - prefix.attachments.length,
      })),
  }
}
