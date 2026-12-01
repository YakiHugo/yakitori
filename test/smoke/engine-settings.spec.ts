import { writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { expect, test } from "@playwright/test"
import {
  spawnServerProcess,
  type ServerProcess,
} from "../../src/desktop/server-process.ts"
import { createSmokeEnvironment } from "./fixtures.ts"

test("sets up an ACP engine, probes its executable and updates the engine picker live", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  const bin = join(environment.root, "bin")
  let server: ServerProcess | undefined
  try {
    // Give the template an owned agy on PATH, including a real stdio handshake.
    await writeFile(
      join(bin, "agy"),
      `#!${process.execPath}
const {createInterface} = require("node:readline")
createInterface({input: process.stdin}).on("line", line => {
  const { id, method } = JSON.parse(line)
  if (method !== "initialize" || process.argv[2] !== "acp") {
    console.error("Expected agy acp")
    process.exit(1)
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result: {
    protocolVersion: 1, agentInfo: { name: "test-agent", version: process.env.AGY_VERSION },
    agentCapabilities: { sessionCapabilities: { list: {} } },
    authMethods: [{ id: "cli-auth", name: "CLI sign-in" }]
  } }))
})
`,
      { mode: 0o700 },
    )
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    const openSettings = async () => {
      await page.getByRole("button", { name: "Settings", exact: true }).click()
      await page.getByRole("button", { name: "Engines", exact: true }).click()
    }
    await page.goto(server.url)
    await openSettings()
    await expect(
      page.getByText("Managed by environment", { exact: false }),
    ).toBeVisible()
    await page.getByRole("button", { name: "Add Antigravity" }).click()
    const dialog = page.getByRole("dialog")
    const args = dialog.getByLabel("Arguments (JSON array)")
    const probe = dialog.getByRole("button", { name: "Test connection" })
    await expect(dialog.getByLabel("Executable")).toHaveValue("agy")
    await expect(args).toHaveValue('["acp"]')
    await dialog
      .getByLabel("Environment variables (JSON object)")
      .fill(JSON.stringify({ PATH: bin, AGY_VERSION: "1.2.3" }))
    await args.fill('["wrong-command"]')
    await probe.click()
    await expect(dialog.getByText("Standard error")).toBeVisible()
    await expect(
      dialog.getByText("Expected agy acp", { exact: true }),
    ).toBeVisible()
    await args.fill('["acp"]')
    await probe.click()
    await expect(dialog.getByText("test-agent 1.2.3")).toBeVisible()
    await expect(dialog.getByText("CLI sign-in (cli-auth)")).toBeVisible()
    await expect(dialog.getByText(/"list":/)).toBeVisible()
    await dialog.getByRole("button", { name: "Save", exact: true }).click()
    const toggle = page.getByRole("switch", { name: "Enable Antigravity" })
    await expect(toggle).toBeChecked()
    const back = page.getByRole("button", { name: "Back to app", exact: true })
    await back.click()
    const picker = page.getByRole("combobox", { name: "New session engine" })
    await picker.click()
    await page.getByRole("option", { name: "Antigravity", exact: true }).click()
    await expect(picker).toHaveText("Antigravity")
    await openSettings()
    await page
      .getByRole("button", { name: "Edit Antigravity", exact: true })
      .click()
    await dialog.getByLabel("Name", { exact: true }).fill("Custom label")
    await dialog.getByRole("button", { name: "Save", exact: true }).click()
    const renamed = page.getByRole("switch", { name: "Enable Custom label" })
    await renamed.click()
    await expect(renamed).not.toBeChecked()
    await back.click()
    await expect(picker).toHaveText("Yakitori")
    await picker.click()
    await expect(
      page.getByRole("option", { name: "Custom label", exact: true }),
    ).toHaveCount(0)
    await page.keyboard.press("Escape")
    await page.reload()
    await openSettings()
    await expect(renamed).not.toBeChecked()
    await renamed.click()
    await expect(renamed).toBeChecked()
    await page
      .getByRole("button", { name: "Edit Custom label", exact: true })
      .click()
    await dialog.getByRole("button", { name: "Remove engine" }).click()
    await dialog.getByRole("button", { name: "Remove", exact: true }).click()
    await expect(renamed).toHaveCount(0)
    await expect(
      page.getByRole("button", { name: "Add Antigravity" }),
    ).toBeEnabled()
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})
