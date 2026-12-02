import { EventEmitter } from "node:events"
import { expect, test as base } from "@playwright/test"
import type { WebContents } from "electron"
import { BrowserDocumentConnection } from "../../src/desktop/browser-observation.ts"

const signal = new AbortController().signal
const test = base.extend<{ connection: BrowserDocumentConnection }>({
  connection: async ({ page }, use) => {
    const session = await page.context().newCDPSession(page)
    const events = new EventEmitter()
    let attached = false
    const connection = new BrowserDocumentConnection(
      {
        isDestroyed: () => page.isClosed(),
        isLoadingMainFrame: () => false,
        isDevToolsOpened: () => false,
        getURL: () => page.url(),
        debugger: {
          on: events.on.bind(events),
          off: events.off.bind(events),
          isAttached: () => attached,
          attach() {
            attached = true
          },
          detach() {
            attached = false
            events.emit("detach")
          },
          sendCommand: session.send.bind(session),
        },
      } as unknown as WebContents,
      undefined,
      { waitForContent: true },
    )
    try {
      await use(connection)
    } finally {
      await connection.close()
      await session.detach()
    }
  },
})

test("read extracts rendered div text, falls back for missed selectors and pages by Unicode character", async ({
  page,
  connection,
}) => {
  await page.route("http://owned.test/", (route) =>
    route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: '<h1>Headline</h1><div style="display:contents"><div id="article" style="display:contents">海🌏<b hidden>secret</b><br><br><br><span style="visibility:hidden">invisible</span>End</div></div><div hidden><div id="private" style="display:contents">private</div></div>',
    }),
  )
  await page.goto("http://owned.test/")
  const first = await connection.readPage(
    { selector: "#article", maxChars: 2 },
    signal,
  )
  expect(first).toMatchObject({ text: "海🌏", offset: 0, nextOffset: 2 })
  expect(
    await connection.readPage({ selector: "#article", offset: 2 }, signal),
  ).toEqual({
    text: "\n\nEnd",
    offset: 2,
    url: page.url(),
  })
  expect(
    await connection.readPage({ selector: "#private" }, signal),
  ).toMatchObject({ text: "" })
  for (const selector of ["#missing", "["]) {
    const read = await connection.readPage({ selector }, signal)
    expect(read.hint).toEqual(expect.any(String))
    expect(read.text).toBe("Headline\n海🌏\n\nEnd")
  }
  expect(await connection.text({ limit: 1 }, signal)).toMatchObject({
    text: "# Headline",
    nextOffset: 1,
  })
  expect(await connection.text({ offset: 1 }, signal)).toMatchObject({
    text: "海🌏\n\nEnd",
  })
})

test("a read starting on a blank tab waits past a short loading placeholder for rendered content", async ({
  page,
  connection,
}) => {
  const next = connection
    .waitForPageContent(signal)
    .then(() => connection.readPage({}, signal))
  await page.route("http://owned.test/app", (route) =>
    route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: "<div>Just a moment...</div>",
    }),
  )
  await page.goto("http://owned.test/app")
  await page.evaluate(() => {
    setTimeout(() => {
      document.body.innerHTML = "<div>Loaded answer</div>"
    }, 450)
  })
  expect(await next).toMatchObject({ text: "Loaded answer", url: page.url() })
})

test("reading a JSON document keeps the byte budget and resumes on a character boundary", async ({
  page,
  connection,
}) => {
  const icons = "🙂".repeat(16_385)
  await page.route("http://owned.test/data", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(icons),
    }),
  )
  await page.goto("http://owned.test/data")
  const first = await connection.readPage(
    { selector: "pre", offset: 1, maxChars: 16_384 },
    signal,
  )
  expect(Buffer.byteLength(String(first.text))).toBe(65_536)
  expect(first.nextOffset).toBe(16_385)
  expect(
    await connection.readPage({ selector: "pre", offset: 16_385 }, signal),
  ).toMatchObject({ text: '🙂"' })
})
