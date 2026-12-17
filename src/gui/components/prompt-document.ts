import { type Node, Schema } from "prosemirror-model"
import type { EditorPart } from "../../gui/input-draft.ts"
import type {
  PdfAttachment,
  UserAttachment,
} from "../../protocol/asset-types.ts"
import type { InputDraft } from "../../protocol/user-input.ts"
import {
  type BrowserTabMention,
  browserTabMentionText,
  type FileMention,
  fileMentionText,
  PROMPT_MENTION_PATTERN,
  parseStructuredMentionTarget,
  type SessionMention,
  sessionMentionText,
  type SkillMention,
  skillMentionText,
} from "../../shared/prompt-mentions.ts"
import { draftFromEditorParts, draftToEditorParts } from "../input-draft.ts"

export type {
  BrowserTabMention,
  FileMention,
  SessionMention,
  SkillMention,
}
export {
  browserTabMentionText,
  fileMentionText,
  sessionMentionText,
  skillMentionText,
}

function mentionText(node: Node): string {
  if (node.type.name === "document") return "\uFFFC"
  if (node.type.name === "skill")
    return skillMentionText({ name: node.attrs.name, path: node.attrs.path })
  if (node.type.name === "session")
    return sessionMentionText({
      kind: node.attrs.kind as "session" | "side_chat",
      sessionId: node.attrs.sessionId as string,
      title: node.attrs.title as string,
    })
  if (node.type.name === "browser_tab")
    return browserTabMentionText({
      kind: "browser_tab",
      tabId: node.attrs.tabId as string,
      title: node.attrs.title as string,
      ...(node.attrs.url ? { url: node.attrs.url as string } : {}),
    })
  return fileMentionText({ name: node.attrs.name, path: node.attrs.path })
}

// The same path-qualified representation is understood by runtime/skills.ts.
// Atomic inline nodes are an editing concern, never a second submission format.
const promptSchema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: {
      content: "inline*",
      toDOM: () => ["p", 0],
      parseDOM: [{ tag: "p" }],
    },
    text: { group: "inline" },
    // Images are deliberately absent: they are attachments, not content, so
    // they live outside the text document and rejoin the draft at emission.
    document: {
      group: "inline",
      inline: true,
      atom: true,
      selectable: true,
      attrs: { document: {} },
      // No parseDOM rule: external HTML cannot mint a local document reference.
      toDOM: (node) => [
        "button",
        {
          class: "prompt-skill prompt-document",
          type: "button",
          "data-prompt-document": "true",
          contenteditable: "false",
          "aria-label": `Open attached PDF ${node.attrs.document.name}`,
        },
        `PDF ${node.attrs.document.name}`,
      ],
    },
    skill: {
      group: "inline",
      inline: true,
      atom: true,
      selectable: true,
      attrs: { name: {}, path: {} },
      toDOM: (node) => [
        "button",
        {
          class: "prompt-skill",
          type: "button",
          "data-skill-path": node.attrs.path,
          "data-skill-name": node.attrs.name,
          contenteditable: "false",
          title: node.attrs.path,
        },
        node.attrs.name,
      ],
    },
    file: {
      group: "inline",
      inline: true,
      atom: true,
      selectable: true,
      attrs: { name: {}, path: {} },
      toDOM: (node) => [
        "span",
        {
          class: "prompt-skill prompt-file",
          "data-file-path": node.attrs.path,
          contenteditable: "false",
          title: node.attrs.path,
        },
        ["span", { "aria-hidden": "true", class: "prompt-skill-icon" }, "@"],
        node.attrs.name,
      ],
    },
    session: {
      group: "inline",
      inline: true,
      atom: true,
      selectable: true,
      attrs: { kind: { default: "session" }, sessionId: {}, title: {} },
      toDOM: (node) => [
        "span",
        {
          class:
            node.attrs.kind === "side_chat"
              ? "prompt-skill prompt-side-chat"
              : "prompt-skill prompt-session",
          "data-mention-kind": node.attrs.kind,
          "data-session-id": node.attrs.sessionId,
          contenteditable: "false",
          title: `${node.attrs.title} (${node.attrs.sessionId})`,
        },
        ["span", { "aria-hidden": "true", class: "prompt-skill-icon" }, "@"],
        node.attrs.title,
      ],
    },
    browser_tab: {
      group: "inline",
      inline: true,
      atom: true,
      selectable: true,
      attrs: { tabId: {}, title: {}, url: { default: null } },
      toDOM: (node) => [
        "span",
        {
          class: "prompt-skill prompt-browser-tab",
          "data-mention-kind": "browser_tab",
          "data-tab-id": node.attrs.tabId,
          ...(node.attrs.url ? { "data-tab-url": node.attrs.url } : {}),
          contenteditable: "false",
          title: node.attrs.url ?? node.attrs.title,
        },
        ["span", { "aria-hidden": "true", class: "prompt-skill-icon" }, "@"],
        node.attrs.title,
      ],
    },
  },
})

export function parsePrompt(text: string): Node {
  return promptSchema.node(
    "doc",
    null,
    text.split("\n").map((line) => {
      const content: Node[] = []
      let offset = 0
      for (const match of line.matchAll(PROMPT_MENTION_PATTERN)) {
        if (match.index > offset)
          content.push(promptSchema.text(line.slice(offset, match.index)))
        const label = match[2] ?? ""
        const target = match[3] ?? ""
        if (match[1] === "$") {
          content.push(
            promptSchema.node("skill", {
              name: label,
              path: target,
            }),
          )
        } else {
          const structured = parseStructuredMentionTarget(label, target)
          if (structured?.kind === "browser_tab") {
            content.push(
              promptSchema.node("browser_tab", {
                tabId: structured.tabId,
                title: structured.title,
                url: structured.url ?? null,
              }),
            )
          } else if (structured) {
            content.push(
              promptSchema.node("session", {
                kind: structured.kind,
                sessionId: structured.sessionId,
                title: structured.title,
              }),
            )
          } else {
            content.push(
              promptSchema.node("file", {
                name: label,
                path: target,
              }),
            )
          }
        }
        offset = match.index + match[0].length
      }
      if (offset < line.length)
        content.push(promptSchema.text(line.slice(offset)))
      return promptSchema.node("paragraph", null, content)
    }),
  )
}

// Inline PDFs occupy one character for cursor and suggestion offsets and a
// readable marker in the serialized text. Images belong to the thumbnail strip.
export function parsePromptParts(draft: InputDraft): Node {
  const parts = draftToEditorParts(draft)
  const paragraphs: Node[] = []
  let content: Node[] = []
  for (const part of parts) {
    if (part.type === "image") continue
    if (part.type !== "text") {
      content.push(promptSchema.node(part.type, { [part.type]: part }))
      continue
    }
    parsePrompt(part.text).forEach((paragraph, _offset, index) => {
      if (index > 0) {
        paragraphs.push(promptSchema.node("paragraph", null, content))
        content = []
      }
      paragraph.forEach((node) => {
        content.push(node)
      })
    })
  }
  paragraphs.push(promptSchema.node("paragraph", null, content))
  return promptSchema.node("doc", null, paragraphs)
}

export function serializePromptParts(
  doc: Node,
  resolveAttachment: (attachment: UserAttachment) => UserAttachment = (
    attachment,
  ) => attachment,
): InputDraft {
  const parts: EditorPart[] = []
  const appendText = (text: string) => {
    if (text === "") return
    const last = parts.at(-1)
    if (last?.type === "text")
      parts[parts.length - 1] = { type: "text", text: last.text + text }
    else parts.push({ type: "text", text })
  }
  doc.forEach((paragraph, _offset, index) => {
    if (index > 0) appendText("\n")
    paragraph.forEach((node) => {
      if (node.type.name === "document") {
        const attachment = resolveAttachment(
          node.attrs.document as PdfAttachment,
        ) as PdfAttachment
        parts.push({ ...attachment, type: "document" })
      } else appendText(node.isText ? (node.text ?? "") : mentionText(node))
    })
  })
  return draftFromEditorParts(parts)
}

export function promptPartsText(draft: InputDraft): string {
  return draftToEditorParts(draft)
    .map((part) =>
      part.type === "text" ? part.text : part.type === "image" ? "" : "\uFFFC",
    )
    .join("")
}

export function promptOffset(doc: Node, position: number): number {
  let offset = 0
  doc.forEach((paragraph, start, index) => {
    if (position <= start) return
    if (index > 0) offset++
    paragraph.forEach((node, childStart) => {
      const from = start + childStart + 1
      if (position <= from) return
      offset += node.isText
        ? Math.min(position - from, node.nodeSize)
        : mentionText(node).length
    })
  })
  return offset
}

export function promptPosition(doc: Node, offset: number): number {
  let position = 1
  let consumed = 0
  doc.forEach((paragraph, start, index) => {
    if (index > 0) consumed++
    if (consumed <= offset) position = start + 1
    paragraph.forEach((node, childStart) => {
      if (consumed > offset) return
      const length = node.isText ? node.nodeSize : mentionText(node).length
      const delta = Math.min(offset - consumed, length)
      position =
        start + childStart + 1 + (node.isText ? delta : delta === 0 ? 0 : 1)
      consumed += length
    })
  })
  return position
}
