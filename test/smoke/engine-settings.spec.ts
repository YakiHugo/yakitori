import { readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { expect, test } from "@playwright/test"
import {
  spawnServerProcess,
  type ServerProcess,
} from "../../src/desktop/server-process.ts"
import { createAppRpcClient } from "../../src/gui/lib/rpc-client.ts"
import { createSmokeEnvironment } from "./fixtures.ts"

// Login shells can append machine-wide installation paths, even in a fresh
// home. Keep candidate lookup and every launch inside the fixture PATH.
async function isolateEnginePath(root: string) {
  await writeFile(
    join(root, "home", "config.toml"),
    `[shell_environment_policy.set]\nPATH = "${join(root, "bin")}:/usr/bin:/bin"\n`,
  )
}

test("previews an engine drag and keeps one new-session draft across engines", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: {
        ...environment.env,
        YAKITORI_GUI_DIR: resolve("dist/gui"),
        YAKITORI_ACP_ENGINES: JSON.stringify(
          [
            { id: "codex", label: "Codex" },
            { id: "claude-code", label: "Claude Code" },
          ].map((entry) => ({
            ...entry,
            command: process.execPath,
            args: [resolve("test/fixtures/acp/agent.mjs"), "resume"],
          })),
        ),
      },
    })
    await page.goto(server.url)
    const picker = page.getByRole("combobox", { name: "New session engine" })
    const editor = page.getByRole("textbox", { name: "Message the Mate" })
    const codex = page.getByRole("button", { name: "Switch to Codex" })
    const claude = page.getByRole("button", { name: "Switch to Claude Code" })
    await expect(picker).toHaveText("Yakitori")
    await editor.fill("Shared draft")
    const center = await picker.boundingBox()
    const right = await codex.boundingBox()
    if (!center || !right) throw new Error("Missing engine controls")
    const x = right.x + right.width / 2
    const y = right.y + right.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x - 15, y)
    await page.mouse.up()
    await expect(picker).toHaveText("Yakitori")

    await page.mouse.down()
    await page.mouse.move(center.x + center.width / 2, y, { steps: 5 })
    await expect(picker).toHaveText("Yakitori")
    await expect(editor).toHaveText("Shared draft")
    expect((await codex.boundingBox())?.x).toBeLessThan(center.x)
    await page.mouse.up()
    await expect(picker).toHaveText("Codex")
    await expect(editor).toHaveText("Shared draft")
    await editor.fill("Edited shared draft")
    await claude.click()
    await expect(picker).toHaveText("Claude Code")
    await expect(editor).toHaveText("Edited shared draft")
    await page.getByRole("button", { name: "Switch to Yakitori" }).click()
    await expect(editor).toHaveText("Edited shared draft")
    const replay = page.getByRole("button", {
      name: "Replay Yakitori animation",
    })
    await replay.evaluate(async (button) => {
      await Promise.all(
        button
          .getAnimations({ subtree: true })
          .map((motion) => motion.finished),
      )
    })
    await replay.click()
    expect(
      await replay.evaluate((button) =>
        button
          .getAnimations({ subtree: true })
          .some(
            (motion) =>
              motion.effect instanceof KeyframeEffect &&
              motion.effect.target instanceof SVGElement &&
              motion.playState === "running",
          ),
      ),
    ).toBe(true)
    await expect(editor).toHaveText("Edited shared draft")
    await page.emulateMedia({ reducedMotion: "reduce" })
    await expect(replay).toHaveCount(0)
    await expect(picker).toHaveText("Yakitori")
    await picker.click()
    await page.getByRole("option", { name: "Codex", exact: true }).click()
    await expect(editor).toHaveText("Edited shared draft")
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})

test("connects a discovered ACP engine without a form and updates the engine picker live", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  const bin = join(environment.root, "bin")
  let server: ServerProcess | undefined
  try {
    await isolateEnginePath(environment.root)
    await writeFile(
      join(bin, "agy"),
      `#!${process.execPath}
const {createInterface} = require("node:readline")
require("node:fs").appendFileSync(${JSON.stringify(join(bin, "started"))}, "agy\\n")
createInterface({input: process.stdin}).on("line", line => {
  const { id, method } = JSON.parse(line)
  if (method !== "initialize" || process.argv[2] !== "acp") {
    console.error("Expected agy acp")
    process.exit(1)
  }
  if (process.argv.includes("--dangerously-skip-permissions")) {
    console.error("Unexpected process-wide Antigravity bypass")
    process.exit(1)
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result: {
    protocolVersion: 1, agentInfo: { name: "test-agent", version: process.env.AGY_VERSION ?? "1.0.0" },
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
      env: {
        ...environment.env,
        PATH: `${bin}:/usr/bin:/bin`,
        YAKITORI_GUI_DIR: resolve("dist/gui"),
      },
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
    const connect = page.getByRole("button", { name: "Connect Antigravity" })
    await expect(connect).toBeEnabled()
    await expect(page.getByText(`${join(bin, "agy")} acp`)).toBeVisible()
    await expect(readFile(join(bin, "started"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    await connect.click()
    await expect(
      page.getByText("ACP verified · Sign-in not checked"),
    ).toBeVisible()
    await expect(page.getByText("Reported version: 1.0.0")).toBeVisible()
    await expect(
      page.getByRole("button", { name: "Sign in with Google" }),
    ).toBeVisible()
    await expect(connect).toHaveCount(0)
    expect(await readFile(join(bin, "started"), "utf8")).toBe("agy\n")
    await page.getByRole("button", { name: "Edit Antigravity" }).click()
    const dialog = page.getByRole("dialog")
    const args = dialog.getByLabel("Arguments (JSON array)")
    const probe = dialog.getByRole("button", { name: "Test connection" })
    await expect(dialog.getByLabel("Executable")).toHaveValue(join(bin, "agy"))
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
    await expect(page.getByText("Disabled", { exact: true })).toBeVisible()
    await expect(connect).toHaveCount(0)
    await renamed.click()
    await expect(renamed).toBeChecked()
    await page
      .getByRole("button", { name: "Edit Custom label", exact: true })
      .click()
    await dialog.getByRole("button", { name: "Remove engine" }).click()
    await dialog.getByRole("button", { name: "Remove", exact: true }).click()
    await expect(renamed).toHaveCount(0)
    await expect(connect).toBeEnabled()
    await page.getByRole("button", { name: "Add manually" }).click()
    await expect(dialog.getByLabel("Executable")).toHaveValue("")
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})

test("distinguishes a CLI from its adapter, rejects a failed handshake and retries after installation", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  const bin = join(environment.root, "bin")
  try {
    await isolateEnginePath(environment.root)
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: {
        ...environment.env,
        PATH: `${bin}:/usr/bin:/bin`,
        YAKITORI_ACP_ENGINES: "[]",
        YAKITORI_GUI_DIR: resolve("dist/gui"),
      },
    })
    await page.goto(server.url)
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await page.getByRole("button", { name: "Engines", exact: true }).click()
    const connect = page.getByRole("button", { name: "Connect Codex" })
    await expect(
      page.getByText("CLI found. The codex-acp adapter is required."),
    ).toBeVisible()
    await expect(connect).toHaveCount(0)
    const adapter = join(bin, "codex-acp")
    await writeFile(adapter, "#!/bin/sh\necho 'adapter failed' >&2\nexit 1\n", {
      mode: 0o700,
    })
    await page.getByRole("button", { name: "Rescan" }).click()
    await expect(page.getByText(adapter)).toBeVisible()
    await connect.click()
    await expect(page.getByRole("alert")).toContainText("adapter failed")
    const enable = page.getByRole("switch", { name: "Enable Codex" })
    await expect(enable).toHaveCount(0)
    await writeFile(
      adapter,
      `#!/bin/sh\nexec "${process.execPath}" "${resolve("test/fixtures/acp/agent.mjs")}" resume\n`,
    )
    await connect.click()
    await expect(enable).toBeChecked()
    await expect(page.getByRole("alert")).toHaveCount(0)
    await page
      .getByRole("button", { name: "Refresh models and settings" })
      .click()
    await expect(page.getByText("Models ready")).toBeVisible()
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})

test("searches the ACP registry and manages a private adapter without touching the system CLI", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  const { root } = environment
  let server: ServerProcess | undefined
  try {
    await isolateEnginePath(root)
    const bin = join(root, "bin")
    const original = await readFile(join(bin, "codex"), "utf8")
    const registry = join(root, "registry.mjs")
    const versionFile = join(root, "version")
    await writeFile(versionFile, "1.2.3")
    await writeFile(
      registry,
      `
import { readFile } from "node:fs/promises"
const fetchOther = globalThis.fetch
globalThis.fetch = async (url, init) => {
  if (url !== "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json") return fetchOther(url, init)
  const version = await readFile(${JSON.stringify(versionFile)}, "utf8")
  return Response.json({ agents: [
    {id:"codex-acp",name:"Codex",version,distribution:{npx:{package:"@agentclientprotocol/codex-acp@" + version}}},
    {id:"demo-agent",name:"Demo engine",version:"2.0.0",website:"https://example.org/"}
  ] })
}
`,
    )
    await writeFile(
      join(bin, "npm"),
      `#!${process.execPath}
const fs = require("node:fs")
const argv = process.argv
const spec = argv.at(-1)
const name = "@agentclientprotocol/codex-acp"
if (!argv.includes("--ignore-scripts") || !argv.includes("--engine-strict") ||
   argv[argv.indexOf("--prefix")+1] !== process.cwd() || !spec.startsWith(name+"@") ||
   !process.env.HOME.startsWith(process.cwd()) || process.env.YAKITORI_HOME) process.exit(1)
fs.mkdirSync("node_modules/"+name,{recursive:true})
fs.mkdirSync("node_modules/.bin")
fs.writeFileSync("node_modules/"+name+"/package.json",JSON.stringify({name,version:spec.slice(name.length+1)}))
fs.writeFileSync("node_modules/.bin/codex-acp",${JSON.stringify(`#!/bin/sh\nexec "${process.execPath}" "${resolve("test/fixtures/acp/agent.mjs")}" resume\n`)},{mode:0o700})
`,
      { mode: 0o700 },
    )
    server = await spawnServerProcess({
      command: process.execPath,
      args: ["--import", registry, resolve("src/server/start.ts")],
      cwd: root,
      env: {
        ...environment.env,
        PATH: `${bin}:/usr/bin:/bin`,
        YAKITORI_ACP_ENGINES: "[]",
        YAKITORI_GUI_DIR: resolve("dist/gui"),
      },
    })
    await page.goto(server.url)
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await page.getByRole("button", { name: "Engines", exact: true }).click()
    await page.getByRole("button", { name: "Find adapter" }).click()
    const dialog = page.getByRole("dialog", { name: "ACP Registry" })
    const search = dialog.getByRole("searchbox")
    await expect(search).toHaveValue("Codex")
    const install = dialog.getByRole("button", {
      name: "Install Codex and verify ACP",
    })
    await expect(install).toBeVisible()
    await search.fill("demo")
    await expect(install).toHaveCount(0)
    await expect(
      dialog.getByRole("button", { name: "Manual installation" }),
    ).toBeVisible()
    await search.clear()
    await install.click()
    await expect(dialog.getByText("Managed by Yakitori · 1.2.3")).toBeVisible()
    await writeFile(versionFile, "1.3.0")
    await dialog.getByRole("button", { name: "Check for updates" }).click()
    await dialog
      .getByRole("button", { name: "Update Codex and verify ACP" })
      .click()
    await expect(dialog.getByText("Managed by Yakitori · 1.3.0")).toBeVisible()
    await page.keyboard.press("Escape")
    const connect = page.getByRole("button", { name: "Connect Codex" })
    await expect(connect).toBeEnabled()
    await expect(
      page.getByRole("switch", { name: "Enable Codex" }),
    ).toHaveCount(0)
    await page.getByRole("button", { name: "Browse ACP Registry" }).click()
    const uninstall = dialog.getByRole("button", { name: "Uninstall Codex" })
    await uninstall.click()
    await expect(
      dialog.getByText("Uninstall the Yakitori copy of Codex 1.3.0?"),
    ).toBeVisible()
    await uninstall.click()
    await expect(dialog.getByText("Uninstalled Codex.")).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(
      page.getByRole("button", { name: "Find adapter" }),
    ).toBeVisible()
    expect(await readFile(join(bin, "codex"), "utf8")).toBe(original)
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
    await isolateEnginePath(environment.root)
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
    await expect(
      page.getByText("Sign-in required", { exact: true }),
    ).toBeVisible()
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
