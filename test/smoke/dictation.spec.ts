import { expect, test } from "@playwright/test"
import { createServer } from "vite"
import type {
  VoiceDictationBridge,
  VoiceDictationEvent,
  VoiceHelperEvent,
} from "../../src/protocol/voice-dictation.ts"

function installMockSpeechBridge() {
  let sessionId = ""
  const listeners = new Set<(event: VoiceDictationEvent) => void>()
  const emit = (event: VoiceHelperEvent) => {
    for (const listener of listeners) listener({ ...event, sessionId })
  }
  window.addEventListener("speech-fixture", (event) =>
    emit((event as CustomEvent<VoiceHelperEvent>).detail),
  )
  const voice: VoiceDictationBridge = {
    start: async (input) => {
      sessionId = input.sessionId
      emit({ type: "state", state: "recording" })
    },
    stop: async () => {
      emit({ type: "state", state: "stopping" })
    },
    cancel: async () => {
      sessionStorage.setItem("cancelled", sessionId)
    },
    openPrivacySettings: async (pane) => {
      sessionStorage.setItem("privacy-pane", pane)
    },
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  Object.defineProperty(window, "yakitoriDesktop", { value: { voice } })
}

test("dictation updates the draft at the caret, can be discarded, and needs a separate send", async ({
  page,
}) => {
  const server = await createServer({
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  })
  try {
    await server.listen()
    const url = `${server.resolvedUrls?.local[0]}?mock=transcript&sample=activity`
    await page.goto(url)
    const editor = page.getByRole("textbox", { name: "Message the Mate" })
    const mic = page.getByRole("button", { name: "Start dictation" })
    const card = page.locator("[data-composer-surface] .composer-card")
    await expect(editor).toBeVisible()
    await expect(mic).toHaveCount(0)

    await page.addInitScript(installMockSpeechBridge)
    await page.reload()
    await expect(mic).toBeVisible()
    const initial = "Use [@ui.ts](src/ui.ts) [$review](/review) here"
    await page.evaluate(async (text) => {
      const modulePath = "/src/gui/store/renderer-stores.ts"
      const { useSessionStore } = (await import(
        modulePath
      )) as typeof import("../../src/gui/store/renderer-stores.ts")
      useSessionStore
        .getState()
        .setPromptDraft({ kind: "input", text, elements: [], attachments: [] })
      useSessionStore.setState({
        admitInput: async (input) => {
          sessionStorage.setItem("sent", input.text)
        },
      })
    }, initial)
    const storedDraft = () =>
      page.evaluate(async () => {
        const modulePath = "/src/gui/store/renderer-stores.ts"
        const { useSessionStore } = (await import(
          modulePath
        )) as typeof import("../../src/gui/store/renderer-stores.ts")
        return useSessionStore.getState().promptDraft?.text
      })
    const emit = (event: VoiceHelperEvent) =>
      page.evaluate((value) => {
        window.dispatchEvent(
          new CustomEvent("speech-fixture", { detail: value }),
        )
      }, event)
    await expect(editor).toContainText("here")
    await editor.focus()
    await editor.evaluate((node) => {
      const tail = node.querySelector("p")?.lastChild
      if (!(tail instanceof Text) || !tail.data.endsWith("here"))
        throw new Error("The draft is missing its trailing text.")
      const selection = window.getSelection()
      if (!selection) throw new Error("The editor has no selection.")
      selection.collapse(tail, tail.data.length - "here".length)
      document.dispatchEvent(new Event("selectionchange"))
    })
    const expandedHeight = (await card.boundingBox())?.height ?? 0
    await page.keyboard.press("Meta+Shift+M")
    const finish = page.getByRole("button", { name: "Finish dictation" })
    await expect(finish).toBeEnabled()
    await expect(page.getByRole("group", { name: "Dictation" })).toBeFocused()
    await expect
      .poll(async () => (await card.boundingBox())?.height ?? expandedHeight)
      .toBeLessThan(expandedHeight)
    await emit({ type: "transcript", finalText: "", volatileText: "wrong" })
    await expect(editor).toBeHidden()
    await expect(
      page.getByRole("button", { name: "Send", exact: true }),
    ).toBeDisabled()
    await expect.poll(storedDraft).toBe(initial.replace("here", "wronghere"))
    await emit({
      type: "transcript",
      finalText: "first\n",
      volatileText: "second\nthird ",
    })
    await expect
      .poll(storedDraft)
      .toBe(initial.replace("here", "first\nsecond\nthird here"))
    await page.keyboard.press("Escape")
    await expect(mic).toBeVisible()
    await expect(editor.locator("p")).toHaveCount(1)
    await expect.poll(storedDraft).toBe(initial)
    await expect(editor.locator("[data-file-path]")).toHaveAttribute(
      "data-file-path",
      "src/ui.ts",
    )
    await expect(editor.locator("[data-skill-path]")).toHaveAttribute(
      "data-skill-path",
      "/review",
    )
    expect(
      await page.evaluate(() => sessionStorage.getItem("cancelled")),
    ).toBeTruthy()

    await mic.click()
    await emit({ type: "transcript", finalText: "", volatileText: "discard" })
    await page.keyboard.press("Tab")
    await expect(
      page.getByRole("button", { name: "Cancel dictation" }),
    ).toBeFocused()
    await page.keyboard.down("Enter")
    await expect(editor).toBeFocused()
    await expect(editor).not.toContainText("discard")
    await page.keyboard.down("Enter")
    await page.keyboard.up("Enter")
    expect(await page.evaluate(() => sessionStorage.getItem("sent"))).toBeNull()

    await mic.click()
    await emit({
      type: "transcript",
      finalText: "speak",
      volatileText: " early",
    })
    await expect
      .poll(storedDraft)
      .toBe(initial.replace("here", "speak earlyhere"))
    await emit({
      type: "transcript",
      finalText: "speak ",
      volatileText: "clearly now ",
    })
    await expect
      .poll(storedDraft)
      .toBe(initial.replace("here", "speak clearly now here"))
    const canvas = page.locator("[data-dictating] canvas")
    const waveform = () =>
      canvas.evaluate((node) => (node as HTMLCanvasElement).toDataURL())
    const silence = await waveform()
    await emit({ type: "level", level: 1 })
    await expect.poll(waveform).not.toBe(silence)
    await page.keyboard.down("Enter")
    await expect(finish).toBeDisabled()
    await emit({
      type: "transcript",
      finalText: "speak clearly ",
      volatileText: "",
    })
    await emit({ type: "state", state: "idle" })
    await expect(editor).toContainText("speak clearly here")
    await page.keyboard.down("Enter") // key repeat after the final transcript
    await page.keyboard.up("Enter")
    expect(await page.evaluate(() => sessionStorage.getItem("sent"))).toBeNull()
    await expect(editor.locator("[data-file-path]")).toHaveAttribute(
      "data-file-path",
      "src/ui.ts",
    )
    await expect(editor.locator("[data-skill-path]")).toHaveAttribute(
      "data-skill-path",
      "/review",
    )
    await page.keyboard.press("ControlOrMeta+z")
    await expect(editor).not.toContainText("speak clearly")
    await expect.poll(storedDraft).toBe(initial)
    await page.keyboard.press("ControlOrMeta+Shift+z")
    await expect(editor).toContainText("speak clearly here")
    await page.keyboard.press("Enter")
    expect(await page.evaluate(() => sessionStorage.getItem("sent"))).toBe(
      initial.replace("here", "speak clearly here"),
    )

    await mic.click()
    await emit({
      type: "transcript",
      finalText: "kept",
      volatileText: "provisional",
    })
    await emit({
      type: "error",
      code: "recognition_failed",
      message: "Device disconnected",
    })
    await expect(
      page.getByText("Device disconnected", { exact: true }),
    ).toBeVisible()
    await expect(editor).toBeFocused()
    await expect(editor).toContainText("kept")
    await expect(editor).not.toContainText("provisional")
    expect(await storedDraft()).toContain("kept")
    expect(await storedDraft()).not.toContain("provisional")

    await mic.click()
    await emit({
      type: "transcript",
      finalText: "still recording",
      volatileText: "",
    })
    await expect.poll(storedDraft).toContain("still recording")
    const replacement = "A restored draft"
    await page.evaluate(async (text) => {
      const modulePath = "/src/gui/store/renderer-stores.ts"
      const { useSessionStore } = (await import(
        modulePath
      )) as typeof import("../../src/gui/store/renderer-stores.ts")
      useSessionStore
        .getState()
        .setPromptDraft({ kind: "input", text, elements: [], attachments: [] })
    }, replacement)
    await expect(mic).toBeVisible()
    await emit({
      type: "transcript",
      finalText: "late result",
      volatileText: "",
    })
    await expect(editor).toHaveText(replacement)
    await expect.poll(storedDraft).toBe(replacement)

    await mic.click()
    await emit({ type: "error", code: "microphone_denied", message: "denied" })
    await page.getByRole("button", { name: "Open System Settings" }).click()
    expect(
      await page.evaluate(() => sessionStorage.getItem("privacy-pane")),
    ).toBe("microphone")
  } finally {
    await server.close()
  }
})

test("dictation belongs to the selected quote’s comment until it is saved or cancelled", async ({
  page,
}) => {
  const server = await createServer({
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  })
  try {
    await server.listen()
    await page.addInitScript(installMockSpeechBridge)
    await page.goto(
      `${server.resolvedUrls?.local[0]}?mock=transcript&sample=activity`,
    )
    const composer = page.getByRole("textbox", { name: "Message the Mate" })
    await composer.fill("My main draft")
    const source = page.locator('[data-context-kind="message"] p').last()
    await source.scrollIntoViewIfNeeded()
    const quote = await source.evaluate((node) => {
      const range = document.createRange()
      range.selectNodeContents(node)
      window.getSelection()?.removeAllRanges()
      window.getSelection()?.addRange(range)
      node.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))
      return range.toString()
    })
    await page.getByRole("button", { name: "Add to chat" }).click()
    const dialog = page.getByRole("dialog", {
      name: "Excerpt comment",
      exact: true,
    })
    const comment = dialog.getByRole("textbox")
    const save = dialog.getByRole("button", { name: "Save comment" })
    const finish = dialog.getByRole("button", { name: "Finish dictation" })
    const mic = dialog.getByRole("button", { name: "Start dictation" })
    const emit = (event: VoiceHelperEvent) =>
      page.evaluate((detail) => {
        window.dispatchEvent(new CustomEvent("speech-fixture", { detail }))
      }, event)
    const draft = () =>
      page.evaluate(async () => {
        const modulePath = "/src/gui/store/renderer-stores.ts"
        const { useSessionStore } = (await import(
          modulePath
        )) as typeof import("../../src/gui/store/renderer-stores.ts")
        const { promptDraft, promptExcerpts } = useSessionStore.getState()
        return {
          prompt: promptDraft?.text,
          quotes: promptExcerpts.map(({ text, comment }) => ({
            text,
            comment,
          })),
        }
      })
    await expect(comment).toBeFocused()
    await comment.fill("Look here")
    await comment.evaluate((field) =>
      (field as HTMLTextAreaElement).setSelectionRange(5, 5),
    )
    await page.keyboard.press("Meta+Shift+M")
    await expect(finish).toBeEnabled()
    await expect(dialog.getByRole("group", { name: "Dictation" })).toBeFocused()
    await expect(save).toBeDisabled()
    await emit({
      type: "transcript",
      finalText: "right ",
      volatileText: "over ",
    })
    await expect.poll(draft).toEqual({
      prompt: "My main draft",
      quotes: [{ text: quote, comment: "Look right over here" }],
    })
    await page.keyboard.press("Escape")
    await expect(comment).toBeFocused()
    await expect(comment).toHaveValue("Look here")
    await mic.click()
    await emit({ type: "transcript", finalText: "", volatileText: "nearly " })
    await finish.click()
    await emit({ type: "transcript", finalText: "closely ", volatileText: "" })
    await emit({ type: "state", state: "idle" })
    await expect(comment).toBeFocused()
    await expect(comment).toHaveValue("Look closely here")
    await save.click()
    await expect(dialog).toHaveCount(0)
    await expect(composer).toBeFocused()
    await page
      .getByRole("button", { name: "Open excerpt 1 in main conversation" })
      .click()
    await expect(comment).toHaveValue("Look closely here")
    await mic.click()
    await emit({
      type: "transcript",
      finalText: "unfinished",
      volatileText: " speech",
    })
    await composer.click()
    await expect(dialog).toHaveCount(0)
    await emit({
      type: "transcript",
      finalText: "late result",
      volatileText: "",
    })
    await expect.poll(draft).toEqual({
      prompt: "My main draft",
      quotes: [{ text: quote, comment: "Look closely here" }],
    })
  } finally {
    await server.close()
  }
})
