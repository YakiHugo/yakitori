import { readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { expect, test } from "@playwright/test"
import {
  type ServerProcess,
  spawnServerProcess,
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

test("keeps one editable draft across engine drags, clicks and menu selections", async ({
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
            { id: "gemini", label: "Gemini CLI" },
            { id: "cursor", label: "Cursor" },
            { id: "opencode", label: "OpenCode" },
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
    await editor.fill("第一段")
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
    await expect(editor).toHaveText("第一段")
    expect((await codex.boundingBox())?.x).toBeLessThan(center.x)
    await page.mouse.up()
    await expect(picker).toHaveText("Codex")
    await expect(editor).toBeFocused()
    await page.keyboard.insertText("，第二段")
    await expect(editor).toHaveText("第一段，第二段")
    await claude.click()
    await expect(picker).toHaveText("Claude Code")
    await expect(editor).toHaveText("第一段，第二段")
    await page.getByRole("button", { name: "Switch to Yakitori" }).click()
    await expect(editor).toBeFocused()
    await page.keyboard.insertText("，第三段")
    await expect(editor).toHaveText("第一段，第二段，第三段")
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
    await expect(editor).toHaveText("第一段，第二段，第三段")
    await page.emulateMedia({ reducedMotion: "reduce" })
    await expect(replay).toHaveCount(0)
    await expect(picker).toHaveText("Yakitori")
    await picker.click()
    await page.getByRole("option", { name: "Codex", exact: true }).click()
    await expect(editor).toHaveText("第一段，第二段，第三段")
    await picker.click()
    await page.keyboard.press("End")
    await expect(
      page.getByRole("option", { name: "Manage engines" }),
    ).toBeFocused()
    await page.keyboard.press("ArrowUp")
    await expect(page.getByRole("option", { name: "OpenCode" })).toBeFocused()
    await page.keyboard.press("Enter")
    await expect(picker).toHaveText("OpenCode")
    await expect(editor).toBeFocused()
    await page.keyboard.insertText("。")
    await expect(editor).toHaveText("第一段，第二段，第三段。")
    await picker.click()
    await page.getByRole("option", { name: "Manage engines" }).click()
    const favorites = page.getByRole("region", { name: "Favorite engines" })
    await expect(
      favorites.getByRole("button", { name: "OpenCode" }),
    ).toBeDisabled()
    await page.getByRole("button", { name: "Back to app" }).click()
    await expect(picker).toHaveText("OpenCode")
    await expect(editor).toHaveText("第一段，第二段，第三段。")
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})

test("a draft switched to Yakitori goes to a new session while the previous ACP turn is running", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  let client: ReturnType<typeof createAppRpcClient> | undefined
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: {
        ...environment.env,
        YAKITORI_GUI_DIR: resolve("dist/gui"),
        YAKITORI_ACP_ENGINES: JSON.stringify([
          {
            id: "antigravity",
            label: "Antigravity",
            command: process.execPath,
            args: [resolve("test/fixtures/acp/agent.mjs"), "steering"],
          },
        ]),
      },
    })
    client = createAppRpcClient({ apiBase: server.url })
    await page.goto(server.url)
    const editor = page.getByRole("textbox", { name: "Message the Mate" })
    const picker = page.getByRole("combobox", { name: "New session engine" })
    await picker.click()
    await page.getByRole("option", { name: "Antigravity", exact: true }).click()
    await editor.fill("hold for steer")
    await editor.press("Enter")
    await expect(page.getByText("Original prompt is running.")).toBeVisible()
    const [previous] = (await client.request("engineSession/list", {})).sessions
    if (!previous) throw new Error("Missing running session")
    await editor.fill("Keep in the first conversation")
    await page.getByRole("button", { name: "New session", exact: true }).click()
    await expect(picker).toHaveText("Antigravity")
    await expect(editor).toBeEmpty()
    await editor.fill("帮我看看")
    await picker.click()
    await page.getByRole("option", { name: "Yakitori", exact: true }).click()
    await expect(editor).toBeFocused()
    await page.keyboard.insertText("新的会话")
    await page.keyboard.press("Enter")
    const main = page.getByRole("main")
    await expect(
      main.getByText("帮我看看新的会话", { exact: true }),
    ).toBeVisible()
    await expect(
      main.getByText("Hello from faux.", { exact: true }),
    ).toBeVisible()
    const original = await client.request("engineSession/read", {
      sessionId: previous.id,
    })
    expect(original.requests.map(({ input }) => input.text)).toEqual([
      "hold for steer",
    ])
    await page.locator(`[data-drag-id="${previous.id}"]`).click()
    await expect(editor).toHaveText("Keep in the first conversation")
    await expect(main.getByText("Original prompt is running.")).toBeVisible()
  } finally {
    client?.close()
    await server?.stop()
    await environment.cleanup()
  }
})

test("a lost create reply cannot steer a running session from a new welcome draft", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  let client: ReturnType<typeof createAppRpcClient> | undefined
  let interrupted: { id: string; reject(): void } | undefined
  await page.routeWebSocket("**/rpc", (socket) => {
    const peer = socket.connectToServer()
    let create: number | undefined
    socket.onMessage((message) => {
      if (!interrupted && typeof message === "string") {
        const frame = JSON.parse(message)
        if (frame.method === "engineSession/create") create = frame.id
      }
      peer.send(message)
    })
    peer.onMessage((message) => {
      if (create !== undefined && typeof message === "string") {
        const frame = JSON.parse(message)
        if (frame.id === create) {
          create = undefined
          interrupted = {
            id: frame.result.session.id,
            reject: () =>
              socket.send(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: frame.id,
                  error: { code: -32603, message: "Create reply lost" },
                }),
              ),
          }
          return
        }
      }
      socket.send(message)
    })
  })
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: {
        ...environment.env,
        YAKITORI_GUI_DIR: resolve("dist/gui"),
        YAKITORI_ACP_ENGINES: JSON.stringify([
          {
            id: "antigravity",
            label: "Antigravity",
            command: process.execPath,
            args: [resolve("test/fixtures/acp/agent.mjs"), "steering"],
          },
        ]),
      },
    })
    const rpc = createAppRpcClient({ apiBase: server.url })
    client = rpc
    await page.goto(server.url)
    const editor = page.getByRole("textbox", { name: "Message the Mate" })
    const picker = page.getByRole("combobox", { name: "New session engine" })
    const newSession = page.getByRole("button", {
      name: "New session",
      exact: true,
    })
    await picker.click()
    await page.getByRole("option", { name: "Antigravity", exact: true }).click()
    await editor.fill("Interrupted first prompt")
    await editor.press("Enter")
    await expect.poll(() => interrupted?.id).toBeTruthy()
    if (!interrupted) throw new Error("No creation reply")
    const sessionId = interrupted.id
    await newSession.click()
    interrupted.reject()
    await expect(
      page.getByRole("button", { name: "Restore draft" }),
    ).toBeVisible()
    await page.locator(`[data-drag-id="${sessionId}"]`).click()
    await editor.fill("hold for steer")
    // The composer accepts edits while the selected session is still loading.
    await expect(
      page.getByRole("button", { name: "Send", exact: true }),
    ).toBeEnabled()
    await editor.press("Enter")
    await expect(page.getByText("Original prompt is running.")).toBeVisible()
    await newSession.click()
    await picker.click()
    await page.getByRole("option", { name: "Yakitori", exact: true }).click()
    await editor.fill("新的")
    await picker.click()
    await page.getByRole("option", { name: "Antigravity", exact: true }).click()
    await expect(editor).toBeFocused()
    await page.keyboard.insertText("问题")
    await expect(editor).toHaveText("新的问题")
    await editor.press("Enter")
    await expect
      .poll(async () => {
        const { sessions } = await rpc.request("engineSession/list", {})
        const other = sessions.find(({ id }) => id !== sessionId)
        if (!other) return []
        const read = await rpc.request("engineSession/read", {
          sessionId: other.id,
        })
        return read.requests.map(({ input }) => input.text)
      })
      .toEqual(["新的问题"])
    const original = await rpc.request("engineSession/read", { sessionId })
    expect(original.requests.map(({ input }) => input.text)).toEqual([
      "hold for steer",
    ])
  } finally {
    client?.close()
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
    await expect(page.getByText("v1.0.0", { exact: true })).toBeVisible()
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
    // Setup must stay reachable once both sides of the picker are occupied.
    await page.getByRole("button", { name: "Add engine", exact: true }).click()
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

test("offers one product, verifies fallback, and moves new conversations to the verified direct connection", async ({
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
    const connect = page.getByRole("button", {
      name: "Connect Codex",
      exact: true,
    })
    await expect(connect).toBeEnabled()
    await expect(
      page.getByRole("button", { name: /^Connect Codex/ }),
    ).toHaveCount(1)
    const cli = join(bin, "codex")
    await writeFile(cli, "#!/bin/sh\necho 'unsupported CLI' >&2\nexit 1\n")
    const adapter = join(bin, "codex-acp")
    await writeFile(adapter, "#!/bin/sh\necho 'adapter failed' >&2\nexit 1\n", {
      mode: 0o700,
    })
    await page.getByRole("button", { name: "Rescan" }).click()
    await expect(page.getByText(adapter)).toBeVisible()
    await connect.click()
    await expect(page.getByRole("alert")).toContainText("unsupported CLI")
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
    await writeFile(
      cli,
      `#!/bin/sh\nexec "${process.execPath}" "${resolve("test/fixtures/codex-app-server.mjs")}"\n`,
    )
    await page.getByRole("button", { name: "Update connection" }).click()
    await expect(
      page.getByText("Previous connections · Used by existing sessions"),
    ).toBeVisible()
    await expect(
      page.getByRole("button", { name: "Codex", exact: true }),
    ).toHaveCount(1)
    await expect(connect).toHaveCount(0)
    expect(
      await readFile(join(environment.root, "home", "config.toml"), "utf8"),
    ).toContain("codex-app-server")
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
    await page.getByRole("button", { name: "Browse ACP Registry" }).click()
    const dialog = page.getByRole("dialog", { name: "ACP Registry" })
    const search = dialog.getByRole("searchbox")
    await search.fill("Codex")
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
    const connect = page.getByRole("button", {
      name: "Connect Codex",
      exact: true,
    })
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
    await expect(connect).toBeEnabled()
    await expect(page.getByText(/Fallback: .*codex-acp/)).toHaveCount(0)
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
