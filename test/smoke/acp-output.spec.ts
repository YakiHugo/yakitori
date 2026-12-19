import { resolve } from "node:path"
import { expect, type Locator, test } from "@playwright/test"
import {
  type ServerProcess,
  spawnServerProcess,
} from "../../src/desktop/server-process.ts"
import { createSmokeEnvironment } from "./fixtures.ts"

test("shows ACP images and resources live and after reopening", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  const start = (port: string) =>
    spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: {
        ...environment.env,
        PORT: port,
        YAKITORI_GUI_DIR: resolve("dist/gui"),
        YAKITORI_ACP_ENGINES: JSON.stringify([
          {
            id: "smoke-acp",
            label: "Smoke ACP",
            command: process.execPath,
            args: [resolve("test/fixtures/acp/agent.mjs"), "config"],
          },
        ]),
      },
    })
  const live = page.getByRole("region", {
    name: "Current response",
    exact: true,
  })
  const history = page.getByRole("region", { name: "Response", exact: true })
  const checkImage = async (response: Locator, toolImageVisible: boolean) => {
    const image = response.getByRole("img", { name: "Engine image" })
    await expect(image).toBeVisible()
    await expect
      .poll(() =>
        image.evaluate((node) => (node as HTMLImageElement).naturalWidth),
      )
      .toBe(1)
    const toolImage = response.getByRole("img", { name: "Tool image" })
    if (toolImageVisible) await expect(toolImage).toBeVisible()
    else await expect(toolImage).toBeHidden()
  }
  const checkSources = async () => {
    await expect(history.getByText("Embedded engine notes")).toBeVisible()
    const sources = history.getByRole("region", { name: "Sources" })
    await expect(
      sources.getByRole("link", { name: "Engine reference" }),
    ).toHaveAttribute("href", "https://example.test/engine/reference")
    await expect(sources.getByText("engine-notes.txt")).toBeVisible()
    await expect(sources.getByRole("link")).toHaveCount(1)
  }
  let server: ServerProcess | undefined
  try {
    server = await start("0")
    await page.goto(server.url)
    await page.getByRole("combobox", { name: "New session engine" }).click()
    await page.getByRole("option", { name: "Smoke ACP", exact: true }).click()
    const editor = page.getByRole("textbox", { name: "Message the Mate" })
    await expect(editor).toBeFocused()
    const initialEditor = await editor.elementHandle()
    await editor.fill("output-media")
    await editor.press("Enter")
    await checkImage(live, true)
    await expect(editor).toBeFocused()
    expect(
      await initialEditor.evaluate((node) => node === document.activeElement),
    ).toBe(true)
    await live.getByRole("button", { name: "1 tool call", exact: true }).click()
    await expect(
      live.getByRole("button", { name: /^Thought for / }),
    ).toBeVisible()
    await checkImage(history, false)
    await checkSources()
    await page.getByRole("button", { name: "Session context" }).click()
    const context = page.getByRole("dialog", { name: "Session context" })
    await expect(context.getByText("workspace", { exact: true })).toBeVisible()
    await expect(
      context.getByRole("button", { name: /Open project files|Changes/ }),
    ).toHaveCount(0)
    await context.press("Escape")
    await page.keyboard.press("Control+f")
    const find = page.getByRole("searchbox", { name: "Find in conversation" })
    await expect(find).toBeFocused()
    await find.fill("ACP resource is ready")
    await expect(page.getByRole("search").getByRole("status")).toHaveText(
      "1 of 1",
    )
    await expect(history.locator("[data-find-current]")).toBeVisible()
    await find.press("Escape")
    const sourceText = history.getByText("The ACP resource is ready.", {
      exact: true,
    })
    await sourceText.evaluate((node) => {
      const range = document.createRange()
      range.selectNodeContents(node)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      node.dispatchEvent(
        new KeyboardEvent("keyup", { bubbles: true, key: "Shift" }),
      )
    })
    await page.getByRole("button", { name: "Add to chat" }).click()
    const draftMarker = page.getByRole("button", {
      name: "Open excerpt 1 in engine conversation",
    })
    await expect(draftMarker).toBeVisible()
    await editor.fill("Use the output quote")
    await editor.press("Enter")
    await expect(
      page
        .getByRole("region", { name: "Engine conversation" })
        .getByText("Engine received the quote.", { exact: true }),
    ).toBeVisible()
    await expect(draftMarker).toHaveCount(0)
    await expect(
      page.getByRole("button", { name: "Open excerpt 1 in Annotations" }),
    ).toHaveCount(0)
    await page
      .getByRole("button", { name: "1 annotation", exact: true })
      .click()
    await page
      .getByRole("button", { name: "Go to source for excerpt 1" })
      .click()
    await expect(
      page.getByRole("button", { name: "Open excerpt 1 in Annotations" }),
    ).toHaveCount(0)
    const port = new URL(server.url).port
    await server.stop()
    server = await start(port)
    await page.reload()
    await expect(
      page.getByRole("button", { name: "Open excerpt 1 in Annotations" }),
    ).toHaveCount(0)
    await checkImage(history, false)
    await checkSources()
    const reopened = history.filter({
      has: page.getByText("The ACP resource is ready.", { exact: true }),
    })
    await reopened.getByRole("button", { name: /^Worked for/ }).click()
    await expect(
      reopened.getByRole("img", { name: "Tool image" }),
    ).toBeVisible()
    const timeline = reopened
      .getByRole("list", { name: "Agent activity" })
      .first()
    await expect(timeline).toBeVisible()
    const [headerBox, timelineBox] = await Promise.all([
      reopened.locator(".turn-activity-header").boundingBox(),
      timeline.boundingBox(),
    ])
    if (!headerBox || !timelineBox)
      throw new Error("Activity layout is missing.")
    const activityGap = timelineBox.y - (headerBox.y + headerBox.height)
    expect(activityGap).toBe(16)
    await reopened
      .getByRole("button", { name: "1 tool call", exact: true })
      .click()
    await reopened.getByRole("button", { name: /^Thought for / }).click()
    await expect(
      reopened.getByText("Plan the ACP fixture image."),
    ).toBeVisible()
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})

test("restores distinct ACP user messages and media from session/load alongside the persisted plan", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  const start = (port: string) =>
    spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: {
        ...environment.env,
        PORT: port,
        YAKITORI_GUI_DIR: resolve("dist/gui"),
        YAKITORI_ACP_ENGINES: JSON.stringify([
          {
            id: "history-acp",
            label: "History ACP",
            command: process.execPath,
            args: [resolve("test/fixtures/acp/agent.mjs"), "load-media"],
          },
        ]),
      },
    })
  let server: ServerProcess | undefined
  try {
    server = await start("0")
    await page.goto(server.url)
    await page.getByRole("combobox", { name: "New session engine" }).click()
    await page.getByRole("option", { name: "History ACP", exact: true }).click()
    const send = async (text: string) => {
      await page.getByRole("textbox", { name: "Message the Mate" }).fill(text)
      await page.getByRole("button", { name: "Send", exact: true }).click()
    }
    await send("structured")
    await expect(
      page.getByText("The ACP fixture is ready.", { exact: true }),
    ).toBeVisible()
    const port = new URL(server.url).port
    await server.stop()
    server = await start(port)
    await page.reload()
    await expect(
      page.getByText("The ACP fixture is ready.", { exact: true }),
    ).toBeVisible()
    await send("follow up")
    const transcript = page.locator(".conversation-content")
    await expect(
      transcript.getByText("First historical message", { exact: true }),
    ).toBeVisible()
    await expect(
      transcript.getByText("Second historical message", { exact: true }),
    ).toBeVisible()
    await expect(
      transcript.getByText("Replayed reply", { exact: true }),
    ).toBeVisible()
    await page.getByRole("button", { name: "Activity", exact: true }).click()
    await expect(
      page.getByRole("list", { name: "Agent activity" }),
    ).toBeVisible()
    const image = page.getByRole("img", { name: "User image" })
    await expect(image).toBeVisible()
    await expect
      .poll(() =>
        image.evaluate((img) => (img as HTMLImageElement).naturalWidth),
      )
      .toBe(1)
    await expect(
      page.getByRole("link", { name: "history.txt" }),
    ).toHaveAttribute("href", "https://example.test/history.txt")
    await expect(
      page.getByText("Historical attachment contents", { exact: true }),
    ).toBeVisible()
    const structured = page
      .getByRole("region", { name: "Response", exact: true })
      .filter({ hasText: "The ACP fixture is ready." })
    await structured.getByRole("button", { name: /^Worked for/ }).click()
    await structured
      .getByRole("button", { name: "Updated plan · 1/1 completed", exact: true })
      .click()
    await expect(
      structured.getByText("Check the fixture", { exact: true }),
    ).toBeVisible()
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})
