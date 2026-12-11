import { expect, it } from "vitest"
import { createUserInput, isInputContent } from "../../src/core/user-input.ts"
import {
  draftFromEditorParts,
  draftToEditorParts,
  inputDisplayParts,
  joinInputDrafts,
  removeInputDraftPrefix,
  sameInputDraft,
  trimInputDraft,
} from "../../src/gui/input-draft.ts"

const attachment = {
  name: "a.png",
  mediaType: "image/png" as const,
  sizeBytes: 1,
  file: { rolloutId: "session_a", path: "attachments/a/a.png" },
}
const image = { type: "image" as const, ...attachment }
const document = {
  type: "document" as const,
  name: "b.pdf",
  mediaType: "application/pdf" as const,
  sizeBytes: 2,
  file: { rolloutId: "session_a", path: "attachments/b/b.pdf" },
}

it("preserves UTF-16 marker identity when trimming and joining text/media drafts", () => {
  const first = trimInputDraft(
    draftFromEditorParts([
      { type: "text", text: "  🌈" },
      image,
      { type: "text", text: " end  " },
    ]),
  )
  const second = draftFromEditorParts([
    document,
    { type: "text", text: " next to literal [Image 1]" },
  ])
  const joined = joinInputDrafts([first, undefined, second])
  expect(joined.text).toBe("🌈 end\n[Document 1] next to literal [Image 1]")
  expect(joined.elements).toEqual([
    { startOffset: 7, endOffset: 19, attachmentIndex: 1 },
  ])
  expect(isInputContent(joined)).toBe(true)
  expect(draftToEditorParts(joined)).toEqual([
    { type: "text", text: "🌈 end\n" },
    document,
    { type: "text", text: " next to literal [Image 1]" },
    image,
  ])
  expect(inputDisplayParts(joined)).toEqual([
    image,
    document,
    { type: "text", text: "🌈 end\n[Document 1] next to literal [Image 1]" },
  ])
})

it("shows a literal image label beside an image from marked history", () => {
  const draft = createUserInput(
    "Keep [Image 1][Image 1]",
    [attachment],
    [{ startOffset: 14, endOffset: 23, attachmentIndex: 0 }],
  )
  expect(inputDisplayParts(draft)).toEqual([
    image,
    { type: "text", text: "Keep [Image 1]" },
  ])
})

it("retires attachment-only fragments without adding or consuming authored text", () => {
  const images = createUserInput("", [attachment])
  const caption = createUserInput("\nkeep this")
  const combined = createUserInput("\nkeep this", [attachment])
  expect(joinInputDrafts([images, caption])).toEqual(combined)
  expect(removeInputDraftPrefix(combined, images)).toEqual(caption)
  expect(joinInputDrafts([caption, images])).toEqual(combined)
  expect(removeInputDraftPrefix(combined, caption)).toEqual(images)
})

it("omits the caption when only spacing separates image attachments", () => {
  const draft = draftFromEditorParts([
    image,
    { type: "text", text: " \n" },
    image,
  ])
  expect(inputDisplayParts(draft)).toEqual([image, image])
})

it("distinguishes changed attachment ownership and detail while keeping equal snapshots equal", () => {
  const input = draftFromEditorParts([image])
  const attachment = input.attachments[0]
  if (!attachment) throw new Error("Expected image attachment")
  expect(sameInputDraft(input, structuredClone(input))).toBe(true)
  expect(
    sameInputDraft(input, {
      ...input,
      attachments: [
        {
          ...attachment,
          file: { rolloutId: "session_b", path: image.file.path },
        },
      ],
    }),
  ).toBe(false)
  expect(
    sameInputDraft(
      input,
      draftFromEditorParts([{ ...image, detail: "original" }]),
    ),
  ).toBe(false)
})
