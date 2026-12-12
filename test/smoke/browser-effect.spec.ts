import { expect } from "@playwright/test"
import { test } from "./browser-connection-fixture.ts"

const target = {
  tabId: "owned",
  webContentsId: 17,
  instanceId: "browser_target_00000000-0000-4000-8000-000000000001",
}
const signal = new AbortController().signal

test("click receipts distinguish delivery to an inert button, rendered changes and same-document navigation", async ({
  page,
  connection,
}) => {
  await page.route("http://owned.test/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<button>Inert</button><button onclick="document.querySelector('output').textContent='Done'">Update</button><a href="#next">Next</a><output>Busy</output>`,
    }),
  )
  await page.goto("http://owned.test/")
  await connection.observe(signal)
  for (const [label, effect] of [
    ["Inert", "none"],
    ["Update", "changed"],
    ["Next", "navigated"],
  ] as const) {
    const point = await page
      .getByText(label, { exact: true })
      .evaluate((el) => {
        const box = el.getBoundingClientRect()
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
      })
    expect(
      await connection.inputPointer(
        { action: "click", target, ...point },
        signal,
      ),
    ).toMatchObject({ delivered: true, effect })
  }
})

test("viewport scroll reports a changed position and reports no change at the boundary", async ({
  page,
  connection,
}) => {
  await page.route("http://owned.test/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<main style="height:2000px">Scroll</main>',
    }),
  )
  await page.goto("http://owned.test/")
  await connection.observe(signal)
  const scroll = () =>
    connection.inputPointer(
      { action: "scroll", target, deltaX: 0, deltaY: 2000 },
      signal,
    )
  const first = await scroll()
  const actual = await page.evaluate(() => window.scrollY)
  expect(actual).toBeGreaterThan(0)
  expect(actual).toBeLessThan(2000)
  expect(first).toMatchObject({
    effect: "changed",
    scroll: {
      target: "viewport",
      deltaY: actual,
      deltaX: 0,
      atBottom: true,
      atTop: false,
    },
  })
  expect(await scroll()).toMatchObject({
    effect: "none",
    scroll: { target: "viewport", deltaY: 0, atBottom: true },
  })
})

test("press observes a focus transition, and filling an identical value leaves the control unchanged", async ({
  page,
  connection,
}) => {
  await page.route("http://owned.test/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<input aria-label="Entry" value="original"><button>Next</button>',
    }),
  )
  await page.goto("http://owned.test/")
  const getRef = async () => {
    const snapshot = await connection.observe(signal)
    const field = (snapshot.nodes as { ref?: string; name?: string }[]).find(
      (node) => node.name === "Entry",
    )
    if (!field?.ref) throw new Error("Missing Entry reference")
    return field.ref
  }
  for (const [text, effect] of [
    ["new", "changed"],
    ["new", "none"],
  ] as const)
    expect(
      await connection.inputText(
        { target, action: "fill", reference: await getRef(), text },
        signal,
      ),
    ).toMatchObject({ textVerified: true, effect })
  expect(
    await connection.pressKey(
      { target, action: "press", reference: await getRef(), key: "Tab" },
      signal,
    ),
  ).toMatchObject({ effect: "changed" })
  await expect(page.getByRole("button", { name: "Next" })).toBeFocused()
})

test("a checkbox outside the document sample reports its own state change", async ({
  page,
  connection,
}) => {
  await page.route("http://owned.test/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body:
        "<span></span>".repeat(200) +
        '<input type="checkbox" aria-label="Distant choice">',
    }),
  )
  await page.goto("http://owned.test/")
  const observed = await connection.observe(signal)
  const node = (observed.nodes as { name?: string; ref?: string }[]).find(
    (node) => node.name === "Distant choice",
  )
  if (!node?.ref) throw new Error("Missing checkbox reference")
  expect(
    await connection.inputPointer(
      { action: "click", target, reference: node.ref },
      signal,
    ),
  ).toMatchObject({ effect: "changed" })
  await expect(page.getByRole("checkbox")).toBeChecked()
})

test("wheel input observes movement in the addressed scroll container", async ({
  page,
  connection,
}) => {
  await page.route("http://owned.test/", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<section style="height:100px;overflow:auto"><button>Item</button><div style="height:2000px"></div></section>',
    }),
  )
  await page.goto("http://owned.test/")
  const observed = await connection.observe(signal)
  const node = (observed.nodes as { name?: string; ref?: string }[]).find(
    (node) => node.name === "Item",
  )
  if (!node?.ref) throw new Error("Missing Item reference")
  const result = await connection.inputPointer(
    { action: "scroll", target, reference: node.ref, deltaX: 0, deltaY: 80 },
    signal,
  )
  const actual = await page.locator("section").evaluate((el) => el.scrollTop)
  expect(actual).toBeGreaterThan(0)
  expect(result).toMatchObject({
    effect: "changed",
    scroll: {
      target: "container",
      deltaY: actual,
      deltaX: 0,
      atTop: false,
      atBottom: false,
    },
  })
})
