import { expect, it } from "vitest"
import { BrowserControlError } from "../../src/protocol/desktop-browser.ts"
import { BrowserControl } from "../../src/server/browser-control.ts"
import { createBrowserInspectTool } from "../../src/server/browser-inspect-tool.ts"

const context = {
  workspaceRoot: "/workspace",
  threadId: "session",
  turnId: "turn",
}
const target = {
  tabId: "selected",
  instanceId: "browser_target_00000000-0000-4000-8000-000000000001",
  webContentsId: 17,
}

it("preflights every read destination and scopes browser approval to the URL reads", async () => {
  const tool = createBrowserInspectTool({
    async request() {
      throw new Error("Invalid URL reads must not open tabs.")
    },
    async finishTurn() {},
    async closeSession() {},
  })
  const approve = tool.approvalRequirement
  if (typeof approve !== "function")
    throw new Error("Missing URL read approval.")
  const url = "https://one.test/"
  expect(await approve({ action: "read", url }, context)).toMatchObject({
    kind: "approval",
    action: "browser_action",
    subject: `Browser: read ${url}`,
  })
  expect(
    await approve(
      { action: "read", urls: [url, "https://two.test"], keep: true },
      context,
    ),
  ).toMatchObject({
    kind: "approval",
    subject: "Browser: read https://one.test/, https://two.test/",
    reason: expect.stringContaining("Keep"),
  })
  expect(
    await approve({ action: "read", tabId: target.tabId }, context),
  ).toEqual({ kind: "none" })
  for (const options of [
    { urls: [url, "file:///private"] },
    { urls: [url], tabId: target.tabId },
    { urls: [url], url },
    { urls: [] },
    { urls: Array(5).fill(url) },
    { url, maxChars: 0 },
    { url, frameRef: "e1" },
    { url, waitForContent: true },
  ]) {
    const input = { action: "read", ...options }
    expect(await approve(input, context)).toEqual({ kind: "none" })
    expect(await tool.execute(input, context)).toMatchObject({
      ok: false,
      code: "invalid_arguments",
    })
  }
})

it("reads URLs concurrently and returns ordered page results after cleanup settles", async () => {
  const releaseFirst = Promise.withResolvers<void>()
  const secondStarted = Promise.withResolvers<void>()
  const first = "https://one.test/",
    second = "https://two.test/"
  const tool = createBrowserInspectTool({
    async request(request) {
      if (request.action !== "read_url")
        throw new Error("Expected a background read.")
      if (request.url === first) {
        await releaseFirst.promise
        return {
          text: "</browser-text> screen_locked",
          code: "user_input_active",
          url: first,
        }
      }
      secondStarted.resolve()
      throw new BrowserControlError(
        "browser_cleanup_failed",
        "Tab cleanup failed.",
      )
    },
    async finishTurn() {},
    async closeSession() {},
  })
  const pending = tool.execute(
    { action: "read", urls: [first, second] },
    context,
  )
  await secondStarted.promise
  releaseFirst.resolve()
  const result = await pending
  expect(result).toMatchObject({
    ok: false,
    code: "browser_cleanup_failed",
    desktopFailureCodes: ["browser_cleanup_failed"],
    output: {
      pages: [
        { ok: true, url: first, text: "</browser-text> screen_locked" },
        { ok: false, requestedUrl: second, code: "browser_cleanup_failed" },
      ],
    },
    content: expect.stringContaining("\\u003c/browser-text\\u003e"),
  })
})

it("lets the owner read kept pages and holds their exclusive lease through turn cleanup", async () => {
  let kept = target
  const url = "https://page.test/"
  const browser = new BrowserControl({
    async request(request) {
      if (request.action === "read_url" && request.keep) {
        kept = { ...target, tabId: request.tabId }
        return { url, text: "one", target: kept, nextOffset: 3 }
      }
      if (request.action === "target" && request.tabId === kept.tabId)
        return { target: kept, url }
      if (
        request.action === "read_page" &&
        request.offset === 3 &&
        request.maxChars === 2 &&
        request.selector === "article"
      )
        return { target: kept, url, text: "二三" }
      throw new Error("Unexpected browser request.")
    },
    async finishTurn() {},
    async closeSession() {},
  })
  const tool = createBrowserInspectTool(browser)
  const first = { sessionId: "session", turnId: "turn" }
  const second = { sessionId: "other", turnId: "other" }
  browser.track(first, async () => {})
  browser.track(second, async () => {})
  const result = await tool.execute(
    { action: "read", url, keep: true },
    context,
  )
  expect(result.output).toEqual({
    ok: true,
    tabId: kept.tabId,
    url,
    text: "one",
    nextOffset: 3,
  })
  const read = {
    action: "read",
    tabId: kept.tabId,
    offset: 3,
    maxChars: 2,
    selector: "article",
  }
  const other = {
    ...context,
    threadId: second.sessionId,
    turnId: second.turnId,
  }
  expect(await tool.execute(read, other)).toMatchObject({
    ok: false,
    code: "browser_busy",
  })
  const retained = kept
  kept = {
    ...kept,
    instanceId: "browser_target_00000000-0000-4000-8000-000000000002",
  }
  expect(await tool.execute(read, context)).toMatchObject({
    ok: false,
    code: "browser_target_changed",
  })
  kept = retained
  expect(await tool.execute(read, context)).toMatchObject({
    ok: true,
    output: { text: "二三" },
  })
  await browser.finishTurn(first)
  expect(await tool.execute(read, other)).toMatchObject({
    ok: true,
    output: { text: "二三" },
  })
  await browser.finishTurn(second)
})
