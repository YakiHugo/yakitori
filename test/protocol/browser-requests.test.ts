import { expect, it } from "vitest"
import {
  BrowserControlError,
  parseBrowserChooserRequest,
  parseBrowserDialogRequest,
  parseBrowserDownloadRequest,
  parseBrowserDragRequest,
  parseBrowserRequest,
} from "../../src/protocol/desktop-browser.ts"

const target = {
  tabId: "tab_test",
  webContentsId: 1,
  instanceId: "browser_target_00000000-0000-4000-8000-000000000001",
}

it("preserves a pinned document, including revision zero, and rejects invalid revisions", () => {
  const click = (documentRevision: unknown) => ({
    action: "click",
    reference: "e1",
    target: { ...target, documentRevision },
  })
  expect(parseBrowserRequest(click(0))).toEqual(click(0))
  for (const value of [-1, 0.5, null, "0", Number.MAX_SAFE_INTEGER + 1])
    expect(() => parseBrowserRequest(click(value))).toThrow(BrowserControlError)
})

it.each([
  {
    name: "drag action",
    parse: parseBrowserDragRequest,
    input: {
      action: ["drag_drop"],
      target,
      reference: "e2",
      dragId: "browser_drag_00000000-0000-4000-8000-000000000003",
    },
  },
  {
    name: "download action",
    parse: parseBrowserDownloadRequest,
    input: {
      action: ["download_cancel"],
      target,
      downloadId: "browser_download_00000000-0000-4000-8000-000000000004",
    },
  },
  {
    name: "dialog action",
    parse: parseBrowserDialogRequest,
    input: { action: ["dialog_disarm"], target },
  },
  {
    name: "chooser action",
    parse: parseBrowserChooserRequest,
    input: { action: ["chooser_disarm"], target },
  },
  {
    name: "dialog response type",
    parse: parseBrowserDialogRequest,
    input: {
      action: "dialog_arm",
      target,
      fromUrl: "https://example.test/",
      response: { type: ["confirm"], accept: true },
    },
  },
])("rejects an array used as a $name", ({ parse, input }) => {
  expect(() => parse(input)).toThrow(BrowserControlError)
  expect(() => parseBrowserRequest(input)).toThrow(BrowserControlError)
})

const readUrl = {
  action: "read_url",
  tabId: "agent_tab_read",
  url: "https://example.test",
}

it("validates both read sources at the desktop boundary", () => {
  for (const invalid of [
    { ...readUrl, url: "file:///fixture.txt" },
    { ...readUrl, url: "https://user@example.test" },
    { ...readUrl, url: `https://example.test/${"文".repeat(1000)}` },
    { ...readUrl, tabId: target.tabId },
    { ...readUrl, keep: "true" },
    { ...readUrl, target },
    { action: "read_page", target, keep: true },
    { action: "read_page", target, url: readUrl.url },
  ])
    expect(() => parseBrowserRequest(invalid)).toThrow(BrowserControlError)

  for (const source of [readUrl, { action: "read_page", target }]) {
    for (const options of [
      { offset: -1 },
      { offset: 0.5 },
      { maxChars: 0 },
      { maxChars: 16_385 },
      { selector: " " },
      { selector: 1 },
      { selector: "x".repeat(4097) },
    ])
      expect(() => parseBrowserRequest({ ...source, ...options })).toThrow(
        BrowserControlError,
      )
  }
  const canonical = parseBrowserRequest({
    ...readUrl,
    keep: true,
    selector: "article",
    maxChars: 16_384,
    offset: 0,
  })
  expect(canonical).toEqual({
    ...readUrl,
    url: "https://example.test/",
    keep: true,
    selector: "article",
    maxChars: 16_384,
    offset: 0,
  })
  expect(parseBrowserRequest(canonical)).toEqual(canonical)
})
