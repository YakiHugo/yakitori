import { expect } from "@playwright/test"
import { test } from "./browser-connection-fixture.ts"

test("snapshot refs edit and click exact controls inside nested closed shadow roots", async ({
  page,
  connection,
}) => {
  await page.route("http://owned.test/form", (route) =>
    route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<div id="form"></div><output id="result"></output>
    <script>
      const root = form.attachShadow({ mode: "closed" });
      const field = root.appendChild(document.createElement("section")).attachShadow({ mode: "closed" });
      field.innerHTML = '<div aria-label="Notes" contenteditable="true">Original</div><button>Save notes</button>';
      field.querySelector("button").onclick = () => {
        result.textContent = field.querySelector("[contenteditable]").textContent;
        const replacement = document.createElement("button");
        replacement.textContent = "Save notes";
        replacement.onclick = () => result.textContent = "wrong";
        field.querySelector("button").replaceWith(replacement);
      };
    </script>`,
    }),
  )
  await page.goto("http://owned.test/form")
  const signal = new AbortController().signal
  const snapshot = await connection.observe(signal, undefined, {
    interactiveOnly: true,
  })
  const nodes = snapshot.nodes as { name: string; ref?: string }[]
  const reference = (name: string) => {
    const ref = nodes.find((node) => node.name === name)?.ref
    if (!ref) throw new Error(`Missing ${name} in ${snapshot.outline}`)
    return ref
  }
  const target = {
    tabId: "form",
    webContentsId: 1,
    instanceId: "browser_target_00000000-0000-4000-8000-000000000001",
  }
  const scoped = await connection.observe(signal, undefined, {
    scopeRef: reference("Notes"),
  })
  expect(scoped.outline).toContain(`[${reference("Notes")}]`)
  expect(scoped.outline).not.toContain("Save notes")
  await connection.inputText(
    { target, reference: reference("Notes"), action: "fill", text: "工作记录" },
    signal,
  )
  await connection.inputPointer(
    { target, reference: reference("Save notes"), action: "click" },
    signal,
  )
  await expect(page.locator("#result")).toHaveText("工作记录")
  await expect(
    connection.inputPointer(
      { target, reference: reference("Save notes"), action: "click" },
      signal,
    ),
  ).rejects.toMatchObject({
    code: expect.stringMatching(
      /^browser_(input_unavailable|reference_stale|protocol_error)$/,
    ),
  })
  await expect(page.locator("#result")).toHaveText("工作记录")
})

test("a new canvas accepts viewport screenshot coordinates and refuses them after scrolling", async ({
  page,
  connection,
}) => {
  await page.route("http://owned.test/canvas", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><body style="margin:0;height:3000px">
      <canvas onclick="document.title=event.offsetX+','+event.offsetY"></canvas>
      <button style="position:absolute;left:0;top:500px;width:300px;height:150px" onclick="document.title='wrong'">Other</button>`,
    }),
  )
  await page.goto("http://owned.test/canvas")
  const target = {
    tabId: "canvas",
    webContentsId: 1,
    instanceId: "browser_target_00000000-0000-4000-8000-000000000001",
  }
  const signal = new AbortController().signal
  const click = () =>
    connection.inputPointer({ action: "click", target, x: 42, y: 40 }, signal)
  await connection.capture(
    { action: "capture", mode: "viewport", target },
    signal,
  )
  await click()
  await expect(page).toHaveTitle("42,40")
  await page.evaluate(() => window.scrollTo(0, 500))
  await connection.observe(signal)
  await expect(click()).rejects.toMatchObject({
    code: "browser_target_changed",
  })
  await expect(page).toHaveTitle("42,40")
})
