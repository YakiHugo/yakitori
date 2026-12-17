import { expect, it } from "vitest"
import {
  browserTabMentionText,
  parsePrompt,
  parsePromptParts,
  promptOffset,
  promptPosition,
  serializePromptParts,
  sessionMentionText,
} from "../../src/gui/components/prompt-document.ts"
import { createUserInput } from "../../src/protocol/user-input.ts"
import { formatPromptMentionContext } from "../../src/shared/prompt-mentions.ts"

it("roundtrips multiline text and inline path-qualified skills without moving them", () => {
  const text = "请用 [$review](/skills/review/SKILL.md) 检查\n\n然后测试 🐣"
  const doc = parsePrompt(text)
  expect(serializePromptParts(doc).text).toBe(text)
  expect(doc.firstChild?.child(1).type.name).toBe("skill")
  expect(doc.firstChild?.child(1).nodeSize).toBe(1)
})

it("maps caret offsets across an atomic skill and paragraph boundary", () => {
  const doc = parsePrompt("a [$x](/x) b\nc")
  expect(promptOffset(doc, 3)).toBe(2)
  expect(promptOffset(doc, 4)).toBe(10)
  expect(promptOffset(doc, 8)).toBe(13)
  expect(promptPosition(doc, 2)).toBe(3)
  expect(promptPosition(doc, 10)).toBe(4)
  expect(promptPosition(doc, 13)).toBe(8)
})

it("leaves ordinary dollar expressions and incomplete mentions as editable text", () => {
  const text = "$HOME costs $20; [$unfinished]("
  const paragraph = parsePrompt(text).firstChild
  expect(paragraph?.childCount).toBe(1)
  expect(paragraph?.firstChild?.isText).toBe(true)
  expect(paragraph?.textContent).toBe(text)
})

it("roundtrips inline file mentions and maps caret offsets across them", () => {
  const text = "看看 [@app.tsx](src/gui/app.tsx) 这页"
  const doc = parsePrompt(text)
  expect(serializePromptParts(doc).text).toBe(text)
  expect(doc.firstChild?.child(1).type.name).toBe("file")
  expect(doc.firstChild?.child(1).nodeSize).toBe(1)

  const caret = parsePrompt("a [@x](/x) b\nc")
  expect(promptOffset(caret, 3)).toBe(2)
  expect(promptOffset(caret, 4)).toBe(10)
  expect(promptOffset(caret, 8)).toBe(13)
  expect(promptPosition(caret, 2)).toBe(3)
  expect(promptPosition(caret, 10)).toBe(4)
  expect(promptPosition(caret, 13)).toBe(8)
})

it("keeps images out of the document while roundtripping text and an inline PDF", () => {
  const pdf = {
    name: "x.pdf",
    mediaType: "application/pdf" as const,
    sizeBytes: 10,
    file: { rolloutId: "r", path: "attachments/staging/x.pdf" },
  }
  const image = {
    name: "x.png",
    mediaType: "image/png" as const,
    sizeBytes: 10,
    file: { rolloutId: "r", path: "attachments/staging/x.png" },
  }
  const text = "a[Document 1]b [Image 1]"
  const pdfRange = { startOffset: 1, endOffset: 13, attachmentIndex: 0 }
  const doc = parsePromptParts(createUserInput(text, [pdf, image], [pdfRange]))
  expect(serializePromptParts(doc)).toEqual(
    createUserInput(text, [pdf], [pdfRange]),
  )
})

it("roundtrips side chat, conversation, and browser tab mentions as atomic nodes and formats retrieval context", () => {
  const sideChat = sessionMentionText({
    kind: "side_chat",
    sessionId: "sess_side_1",
    title: "排查缓存失效 [v2]",
  })
  const conversation = sessionMentionText({
    kind: "session",
    sessionId: "sess_main_2",
    title: "ACP 协议对齐",
  })
  const browserTab = browserTabMentionText({
    kind: "browser_tab",
    tabId: "workspace_tab_1",
    title: "ACP Spec",
    url: "https://agentclientprotocol.com/spec?v=1",
  })
  const text = `结合 ${sideChat} 与 ${conversation}，再看 ${browserTab} 和 [@app.tsx](src/gui/app.tsx)`
  const doc = parsePrompt(text)
  expect(serializePromptParts(doc).text).toBe(text)
  expect(doc.firstChild?.child(1).type.name).toBe("session")
  expect(doc.firstChild?.child(1).attrs).toMatchObject({
    kind: "side_chat",
    sessionId: "sess_side_1",
    title: "排查缓存失效 [v2］",
  })
  expect(doc.firstChild?.child(3).type.name).toBe("session")
  expect(doc.firstChild?.child(3).attrs).toMatchObject({
    kind: "session",
    sessionId: "sess_main_2",
  })
  expect(doc.firstChild?.child(5).type.name).toBe("browser_tab")
  expect(doc.firstChild?.child(5).attrs).toMatchObject({
    tabId: "workspace_tab_1",
    title: "ACP Spec",
    url: "https://agentclientprotocol.com/spec?v=1",
  })
  expect(doc.firstChild?.child(7).type.name).toBe("file")

  // Duplicate session mentions deduplicate in model-facing reference blocks, while ordinary files stay out.
  const context = formatPromptMentionContext(`${text} ${sideChat}`)
  expect(context).toContain("[Referenced side chat]")
  expect(context).toContain('"sess_side_1"')
  expect(context).toContain("sideChatCursor")
  expect(context).toContain("[Referenced conversation]")
  expect(context).toContain('"sess_main_2"')
  expect(context).toContain("[Referenced browser tab]")
  expect(context).toContain("https://agentclientprotocol.com/spec?v=1")
  expect(context).not.toContain("src/gui/app.tsx")
  expect(context?.match(/\[Referenced side chat\]/g)).toHaveLength(1)
  expect(
    formatPromptMentionContext("Look at [@app.tsx](src/gui/app.tsx)"),
  ).toBeUndefined()
})
