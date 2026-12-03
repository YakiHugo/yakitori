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
  await connection.inputText(
    { target, reference: reference("Notes"), action: "fill", text: "工作记录" },
    signal,
  )
  await connection.inputPointer(
    { target, reference: reference("Save notes"), action: "click" },
    signal,
  )
  await expect(page.locator("#result")).toHaveText("工作记录")
})
