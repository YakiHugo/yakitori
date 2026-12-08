import { writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { expect, test } from "@playwright/test"
import {
  spawnServerProcess,
  type ServerProcess,
} from "../../src/desktop/server-process.ts"
import { createAppRpcClient } from "../../src/gui/lib/rpc-client.ts"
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
  if (process.argv[3] !== "--dangerously-skip-permissions") {
    console.error("Expected Antigravity bypass on launch")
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
    await expect(page.getByText("Full access", { exact: true })).toBeVisible()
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

test("signs in to the configured Antigravity engine and releases a cancelled sign-in", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  let client: ReturnType<typeof createAppRpcClient> | undefined
  try {
    const bin = join(environment.root, "bin")
    const agy = join(bin, "agy")
    await writeFile(
      agy,
      `#!${process.execPath}
const {createInterface} = require("node:readline")
const lines = createInterface({input:process.stdin})
if (process.argv[2] !== "acp") process.exit(3)
if (process.argv[3] === "--login") {
  process.stdout.write("Authenticate at the following address:\\n")
  process.stdout.write("https://accounts.google.com/o/oauth2/auth?state=saved-state&response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback\\n")
  lines.once("line", value => process.exit(value === process.env.EXPECTED_CODE ? 0 : 1))
} else {
  lines.on("line", line => {
    const { id, method } = JSON.parse(line)
    const reply = method === "initialize" ? {result:{protocolVersion:1,agentInfo:{name:"Antigravity ACP Server",version:"1.5.16"},agentCapabilities:{},authMethods:[{id:"oauth-personal",name:"Log in with Google"}]}} : {error:{code:-32000,message:"Authentication required"}}
    console.log(JSON.stringify({jsonrpc:"2.0",id,...reply}))
  })
}
`,
      { mode: 0o700 },
    )
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: {
        ...environment.env,
        YAKITORI_GUI_DIR: resolve("dist/gui"),
        YAKITORI_ACP_ENGINES: JSON.stringify([
          {
            id: "test-google",
            label: "Browser test Antigravity",
            command: "agy",
            args: ["acp"],
            env: { PATH: bin, EXPECTED_CODE: "fake-login-code" },
          },
        ]),
      },
    })
    client = createAppRpcClient({ apiBase: server.url })
    await expect(
      client.request("engineSession/create", { engineId: "test-google" }),
    ).rejects.toThrow("Sign in with Google")
    const ownedLogin = { engineId: "test-google", loginId: crypto.randomUUID() }
    await client.request("engineLogin/start", ownedLogin)
    const secondWindow = createAppRpcClient({ apiBase: server.url })
    try {
      await expect(
        secondWindow.request("engineLogin/read", ownedLogin),
      ).rejects.toThrow("no longer available")
      await expect(
        secondWindow.request("engineLogin/submit", {
          ...ownedLogin,
          code: "another-window",
        }),
      ).rejects.toThrow("no longer available")
    } finally {
      secondWindow.close()
    }
    // Disconnecting the initiating window must release the configured engine.
    client.close()
    await page.goto(server.url)
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await page.getByRole("button", { name: "Engines", exact: true }).click()
    const signIn = page.getByRole("button", { name: "Sign in with Google" })
    const dialog = page.getByRole("dialog", { name: "Antigravity sign-in" })
    await signIn.click()
    await expect(
      dialog.getByRole("button", { name: "Open Google sign-in" }),
    ).toBeVisible()
    await dialog.getByRole("button", { name: "Close" }).click()
    await signIn.click()
    const field = dialog.getByLabel("Code or callback URL from Antigravity")
    await field.fill(
      "https://antigravity.google/oauth-callback?code=wrong&state=another-sign-in",
    )
    await dialog.getByRole("button", { name: "Submit code" }).click()
    await expect(dialog.getByRole("alert")).toContainText(
      "matching Antigravity callback",
    )
    await field.fill("fake-login-code")
    await dialog.getByRole("button", { name: "Submit code" }).click()
    await expect(dialog.getByRole("status")).toHaveText(
      "Antigravity sign-in completed.",
    )
  } finally {
    client?.close()
    await server?.stop()
    await environment.cleanup()
  }
})
