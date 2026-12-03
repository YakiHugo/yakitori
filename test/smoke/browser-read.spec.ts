import { expect } from "@playwright/test"
import { test } from "./browser-connection-fixture.ts"

const signal = new AbortController().signal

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
