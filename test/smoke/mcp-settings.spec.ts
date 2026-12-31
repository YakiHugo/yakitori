import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { expect, test } from "@playwright/test"
import { parse, stringify } from "smol-toml"
import {
  spawnServerProcess,
  type ServerProcess,
} from "../../src/desktop/server-process.ts"
import { createSmokeEnvironment } from "./fixtures.ts"

test("edits server definitions and overrides only tool policy in the selected project", async ({
  page,
}, info) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  try {
    const home = environment.env.YAKITORI_HOME
    const root = environment.env.YAKITORI_WORKSPACE
    if (!home || !root) throw new Error("Missing isolated smoke directories")
    await mkdir(home, { recursive: true })
    const userFile = join(home, "config.toml")
    const localFile = join(root, ".yakitori", "config.toml")
    const userSource = `# User note\n${stringify({
      projects: { [root]: { trust_level: "trusted" } },
      mcp_servers: {
        witness: {
          command: process.execPath,
          args: [resolve("test/fixtures/acp/witness-mcp.mjs")],
        },
        docs: { url: "https://docs.example.org/mcp", enabled: false },
      },
    })}`
    await writeFile(userFile, userSource)
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    await page.setViewportSize({ width: 1160, height: 1030 })
    await page.goto(server.url)
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true })
    await button("Switch to Smoke ACP").click()
    const editor = page.getByRole("textbox", { name: "Message the Mate" })
    await editor.fill("/mcp")
    await editor.press("Enter")
    const panel = page.getByRole("region", { name: "MCP status" })
    await expect(panel.getByText("witness", { exact: true })).toBeVisible()
    await panel.getByRole("button", { name: "Close" }).click()
    await button("Switch to Yakitori").click()
    await button("Settings").click()
    await button("Extensions").click()
    await button("MCP").click()
    await button("workspace").click()
    await button("Tools for witness").click()
    await button("Discover tools").click()
    const tool = page.getByRole("switch", { name: "ask_witness" })
    await tool.click()
    await expect(
      page.getByText("Project override", { exact: true }),
    ).toBeVisible()
    await expect(tool).not.toBeChecked()
    expect(parse(await readFile(localFile, "utf8"))).toEqual({
      mcp_servers: { witness: { disabled_tools: ["ask_witness"] } },
    })
    expect(await readFile(userFile, "utf8")).toBe(userSource)
    await page.screenshot({
      path: info.outputPath("project.png"),
      animations: "disabled",
    })
    const file = page.getByRole("complementary", {
      name: "Workspace",
      exact: true,
    })
    const source = file.getByRole("textbox", { name: "Edit config.toml" })
    await button("Open config.toml").click()
    await expect(source).toBeFocused()
    await expect(page.getByRole("dialog")).toHaveCount(0)
    await expect(button("Open config.toml")).toBeVisible()
    await page.keyboard.insertText("# project note\n")
    await button("Open config.toml").click()
    await expect(source).toContainText("# project note")
    await expect(page.getByRole("tab", { name: /config\.toml/ })).toHaveCount(1)
    await source.focus()
    await page.keyboard.press("Escape")
    await button("Keep editing").click()
    await expect(source).toBeFocused()
    await page.keyboard.press("ControlOrMeta+s")
    await expect(file.getByRole("button", { name: "Saved" })).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(file).toBeHidden()
    await expect(button("Open config.toml")).toBeFocused()
    expect(await readFile(localFile, "utf8")).toContain("# project note")
    expect(await readFile(userFile, "utf8")).toBe(userSource)
    await button("Global").click()
    await button("Tools for witness").click()
    await button("Edit witness").click()
    await button("Delete").click()
    await button("Delete").click()
    await expect(page.getByRole("alert")).toContainText(
      "Restore inheritance for witness",
    )
    expect(await readFile(userFile, "utf8")).toBe(userSource)
    await button("Cancel").click()
    await button("workspace").click()
    await button("Tools for witness").click()
    await button("Restore inheritance").click()
    await expect(
      page.getByText("Project override", { exact: true }),
    ).toHaveCount(0)
    expect(
      parse(await readFile(localFile, "utf8")).mcp_servers,
    ).not.toHaveProperty("witness")
    const openAddMcp = async () => {
      await button("Add").click()
      await page.getByRole("menuitem", { name: "Add MCP server" }).click()
    }
    await button("Trusted project").click()
    await button("Stop trusting").click()
    await expect(button("Trust this project…")).toBeVisible()
    await button("Add").click()
    await expect(
      page.getByRole("menuitem", { name: "Add MCP server" }),
    ).toBeDisabled()
    await page.keyboard.press("Escape")
    await expect(
      page.getByRole("switch", { name: "Enable witness" }),
    ).toBeDisabled()
    await button("Open config.toml").click()
    await expect(file.getByText("Read only")).toBeVisible()
    await expect(source).toHaveAttribute("aria-readonly", "true")
    await page.keyboard.press("Escape")
    await button("Browse catalog").click()
    await expect(button("Connect Notion")).toBeDisabled()
    await button("Trust this project…").click()
    await button("Trust this project").click()
    await expect(button("Trusted project")).toBeVisible()
    await expect(button("Connect Notion")).toBeEnabled()
    await button("Global").click()
    await openAddMcp()
    const dialog = page.getByRole("dialog")
    await expect(dialog.getByRole("textbox")).toHaveCount(1)
    await dialog.getByRole("textbox").fill("https://tasks.example.org/mcp")
    await expect(dialog.getByText("Add as tasks")).toBeVisible()
    await dialog.screenshot({
      path: info.outputPath("add.png"),
      animations: "disabled",
    })
    await dialog.getByRole("button", { name: "Add", exact: true }).click()
    await button("Edit tasks").click()
    await page.getByLabel("Server URL").fill("https://tasks.example.org/v2")
    await page.screenshot({
      path: info.outputPath("editor.png"),
      animations: "disabled",
    })
    const external = `# Another editor\n${await readFile(userFile, "utf8")}`
    await writeFile(userFile, external)
    await button("Save").click()
    await expect(page.getByRole("alert")).toContainText(
      "Configuration changed elsewhere",
    )
    await expect(page.getByLabel("Server URL")).toHaveValue(
      "https://tasks.example.org/v2",
    )
    expect(await readFile(userFile, "utf8")).toBe(external)
    await button("Cancel").click()
    await button("Reload settings").click()
    await button("Tools for tasks").click()
    await button("Edit tasks").click()
    await page.getByLabel("Server URL").fill("https://tasks.example.org/v2")
    await button("Save").click()
    await page.getByRole("switch", { name: "Enable tasks" }).click()
    await expect(
      page.getByRole("switch", { name: "Enable tasks" }),
    ).not.toBeChecked()
    expect(parse(await readFile(userFile, "utf8")).mcp_servers).toMatchObject({
      tasks: { url: "https://tasks.example.org/v2", enabled: false },
    })
    await button("Edit tasks").click()
    await button("Delete").click()
    await button("Delete").click()
    await expect(button("Edit tasks")).toHaveCount(0)
    const final = await readFile(userFile, "utf8")
    expect(final).toContain("# Another editor")
    expect(final).toContain("# User note")
    expect(parse(final)).toEqual(parse(userSource))
    await openAddMcp()
    await dialog
      .getByRole("textbox")
      .fill('npx -y @modelcontextprotocol/server-filesystem "/tmp/My Files"')
    await expect(dialog.getByText(/Only use commands you trust/)).toBeVisible()
    await dialog.getByRole("button", { name: "Add", exact: true }).click()
    await expect(button("Edit filesystem")).toBeVisible()
    expect(parse(await readFile(userFile, "utf8")).mcp_servers).toMatchObject({
      filesystem: {
        command: "npx",
        args: [
          "-y",
          "@modelcontextprotocol/server-filesystem",
          "/tmp/My Files",
        ],
      },
    })

    const beforeMarketplace = await readFile(userFile, "utf8")
    await button("Browse catalog").click()
    await button("Docs & research").click()
    await expect(button("Connect Figma")).toHaveCount(0)
    const search = page.getByRole("searchbox", { name: "Search services" })
    await search.fill("github")
    await expect(button("Connect Microsoft Learn")).toHaveCount(0)
    await button("workspace").click()
    await expect(search).toHaveValue("github")
    await expect(button("Docs & research")).toHaveAttribute(
      "aria-pressed",
      "true",
    )
    await button("Connect DeepWiki").click()
    await expect(button("Manage DeepWiki")).toBeVisible()
    await expect(dialog).toHaveCount(0)
    expect(parse(await readFile(localFile, "utf8")).mcp_servers).toEqual({
      deepwiki: { url: "https://mcp.deepwiki.com/mcp" },
    })
    expect(await readFile(userFile, "utf8")).toBe(beforeMarketplace)
    await button("Manage DeepWiki").click()
    await expect(button("Edit deepwiki")).toBeVisible()
    await expect(button("Log in to deepwiki")).toHaveCount(0)
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})

test("manages skills and isolates project hook trust in user config", async ({
  page,
}, info) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  try {
    const home = environment.env.YAKITORI_HOME
    const root = environment.env.YAKITORI_WORKSPACE
    if (!home || !root) throw new Error("Missing isolated smoke directories")
    await mkdir(join(root, ".agents", "skills", "repo-guide"), {
      recursive: true,
    })
    await writeFile(
      join(root, ".agents", "skills", "repo-guide", "SKILL.md"),
      "---\nname: repo-guide\ndescription: Repository workflow conventions.\n---\n# Repo Guide\nRun pnpm test before opening a PR.\n",
    )
    await mkdir(join(root, ".yakitori"), { recursive: true })
    const userFile = join(home, "config.toml")
    const localFile = join(root, ".yakitori", "config.toml")
    await writeFile(
      userFile,
      stringify({
        projects: { [root]: { trust_level: "trusted" } },
        hooks: {
          SessionStart: [
            {
              hooks: [
                {
                  type: "command",
                  command: "echo session-started",
                  timeout_ms: 5000,
                },
              ],
            },
          ],
        },
      }),
    )
    const projectConfig = stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: "shell",
            hooks: [
              {
                type: "command",
                command: "echo project-guard",
                timeout_ms: 5000,
              },
            ],
          },
        ],
      },
    })
    await writeFile(localFile, projectConfig)

    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    await page.setViewportSize({ width: 1160, height: 900 })
    await page.goto(server.url)
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true })
    await button("Settings").click()
    await button("Extensions").click()

    await expect(page.getByText("Repo Guide")).toBeVisible()
    await page.screenshot({
      path: info.outputPath("extensions-skills.png"),
      animations: "disabled",
    })
    await page.getByText("Repo Guide").click()
    const skillDialog = page.getByRole("dialog", { name: "Repo Guide" })
    await expect(
      skillDialog.getByText(/Run pnpm test before opening a PR\./),
    ).toBeVisible()
    await skillDialog.getByRole("button", { name: "Close", exact: true }).first().click()
    const skillToggle = page.getByRole("switch", {
      name: "Enable repo-guide",
    })
    await skillToggle.click()
    await expect(skillToggle).not.toBeChecked()
    await expect(page.getByText("Repo Guide")).toBeVisible()

    await button("Hooks").click()
    await expect(page.getByText("echo project-guard")).toBeVisible()
    await expect(page.getByText("echo session-started")).toBeVisible()
    await page.screenshot({
      path: info.outputPath("extensions-hooks.png"),
      animations: "disabled",
    })
    const projectRow = page
      .locator("li.ext-row")
      .filter({ hasText: "echo project-guard" })
    await projectRow.getByRole("button", { name: "Review", exact: true }).click()
    const reviewDialog = page.getByRole("dialog", { name: "Review hook" })
    await expect(reviewDialog.getByText("echo project-guard")).toBeVisible()
    await reviewDialog
      .getByRole("button", { name: "Trust and enable", exact: true })
      .click()
    await expect(
      page.getByRole("switch", { name: "Enable echo project-guard" }),
    ).toBeChecked()
    expect(await readFile(localFile, "utf8")).toBe(projectConfig)
    expect(parse(await readFile(userFile, "utf8"))).toMatchObject({
      hooks: {
        state: expect.any(Object),
      },
    })
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})
