import { existsSync } from "node:fs"
import { mkdir, symlink, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { expect, test } from "@playwright/test"
import {
  spawnServerProcess,
  type ServerProcess,
} from "../../src/desktop/server-process.ts"
import { createAppRpcClient } from "../../src/gui/lib/rpc-client.ts"
import { createSmokeEnvironment } from "./fixtures.ts"

test("opens the actual result conversation from a scheduled task's run history", async ({
  page,
}) => {
  const env = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: env.root,
      env: { ...env.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    await page.goto(server.url)
    await page.getByRole("button", { name: "Automations", exact: true }).click()
    const dialog = page.getByRole("dialog")
    await dialog.getByRole("button", { name: "New automation" }).click()
    await dialog.getByLabel("Task description").fill("Morning summary")
    await dialog.getByLabel("Repeat").selectOption("Interval")
    await dialog.getByLabel("Run in").selectOption("dedicated")
    await dialog.getByRole("button", { name: "Create", exact: true }).click()
    await dialog.getByRole("button", { name: "Run now" }).click()
    await expect(dialog.getByText("Finished", { exact: true })).toBeVisible()
    await dialog.getByRole("button", { name: "Open conversation" }).click()
    await expect(
      page.getByRole("main").getByText("Hello from faux.", { exact: true }),
    ).toBeVisible()
  } finally {
    await server?.stop()
    await env.cleanup()
  }
})

test("hides a deleting ACP conversation while the engine confirms cancellation", async ({
  page,
}) => {
  const env = await createSmokeEnvironment()
  const gate = join(env.root, "finish-cancel")
  let server: ServerProcess | undefined
  let client: ReturnType<typeof createAppRpcClient> | undefined
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: env.root,
      env: {
        ...env.env,
        YAKITORI_GUI_DIR: resolve("dist/gui"),
        ACP_CANCEL_GATE: gate,
      },
    })
    const rpc = createAppRpcClient({ apiBase: server.url })
    client = rpc
    const [project] = (await rpc.request("project/list", {})).projects
    if (!project) throw new Error("Missing smoke project")
    const title = "ACP cancellation pending"
    const { session } = await rpc.request("engineSession/create", {
      engineId: "smoke-acp",
      projectId: project.id,
      title,
    })
    await rpc.request("engineSession/send", {
      sessionId: session.id,
      requestId: "running",
      text: "cancel",
    })

    await page.goto(server.url)
    const row = page.getByRole("button", { name: title, exact: true })
    await row.click()
    const heading = page.getByRole("heading", { name: title, exact: true })
    await expect(heading).toBeVisible()
    await row.click({ button: "right" })
    await page.getByRole("menuitem", { name: "Delete conversation" }).click()
    const dialog = page.getByRole("dialog", { name: "Delete conversation?" })
    await dialog.getByRole("button", { name: "Confirm" }).click()

    await expect.poll(() => existsSync(`${gate}.requested`)).toBe(true)
    await expect(dialog).toHaveCount(0)
    await expect(row).toHaveCount(0)
    await expect(heading).toBeVisible()
    expect(
      (await rpc.request("engineSession/read", { sessionId: session.id }))
        .session.id,
    ).toBe(session.id)

    await writeFile(gate, "")
    await expect(heading).toHaveCount(0)
    await expect(row).toHaveCount(0)
    await expect(
      rpc.request("engineSession/read", { sessionId: session.id }),
    ).rejects.toThrow("not found")
  } finally {
    await writeFile(gate, "")
    client?.close()
    await server?.stop()
    await env.cleanup()
  }
})

test("localizes engine modes and commits an effort drag on release", async ({
  page,
}) => {
  const env = await createSmokeEnvironment()
  const agy = join(env.root, "bin", "agy")
  let server: ServerProcess | undefined
  let client: ReturnType<typeof createAppRpcClient> | undefined
  try {
    await symlink(process.execPath, agy)
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: env.root,
      env: {
        ...env.env,
        YAKITORI_GUI_DIR: resolve("dist/gui"),
        YAKITORI_ACP_ENGINES: JSON.stringify([
          {
            id: "smoke-acp",
            label: "Smoke ACP",
            command: agy,
            args: [
              resolve("test/fixtures/acp/agent.mjs"),
              "agy-permissions",
              "acp",
            ],
          },
        ]),
      },
    })
    client = createAppRpcClient({ apiBase: server.url })
    const [project] = (await client.request("project/list", {})).projects
    if (!project) throw new Error("Missing smoke project")
    await client.request("engineSession/create", {
      engineId: "smoke-acp",
      projectId: project.id,
      title: "ACP effort settings",
    })

    await page.goto(server.url)
    await page
      .getByRole("button", { name: "ACP effort settings", exact: true })
      .click()
    const mode = page.getByRole("combobox", {
      name: /^Approval mode:/,
    })
    await expect(mode).toHaveText("Auto review")
    await mode.press("Enter")
    await expect(page.getByRole("listbox").getByRole("option")).toHaveCount(4)
    for (const name of [
      "Request approval",
      "Accept edits",
      "Auto review",
      "Bypass",
    ]) {
      await expect(
        page.getByRole("option", { name, exact: true }),
      ).toBeVisible()
    }
    await page.getByRole("option", { name: "Bypass", exact: true }).click()
    await expect(mode).toHaveText("Bypass")
    const picker = page.getByRole("button", {
      name: "Select model and effort",
      exact: true,
    })
    await expect(picker).toHaveText("Fixture ModelFast")
    await picker.click()
    const slider = page.getByRole("slider", { name: "Reasoning effort" })
    await expect(slider).toHaveAttribute("aria-valuetext", "Fast")
    const bounds = await slider.boundingBox()
    if (!bounds) throw new Error("Missing effort slider")
    const y = bounds.y + bounds.height / 2
    await page.mouse.move(bounds.x + 14, y)
    await page.mouse.down()
    await page.mouse.move(bounds.x + bounds.width - 14, y, { steps: 5 })
    await expect(slider).toHaveAttribute("aria-valuetext", "Deep")
    await expect(picker).toHaveText("Fixture ModelFast")
    await page.mouse.up()
    await expect(picker).toHaveText("Fixture ModelDeep")
    await expect(picker).toBeEnabled()
    await page.keyboard.press("Escape")
    await expect(slider).toBeHidden()
    await expect(picker).toBeFocused()

    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await page.getByRole("combobox", { name: "Language", exact: true }).click()
    await page.getByRole("option", { name: "简体中文", exact: true }).click()
    await page.getByRole("button", { name: "返回应用", exact: true }).click()
    const chineseMode = page.getByRole("combobox", {
      name: "权限模式：跳过审批",
    })
    await expect(chineseMode).toHaveText("跳过审批")
    await chineseMode.press("Enter")
    await expect(
      page.getByRole("option", { name: "自动审核", exact: true }),
    ).toBeVisible()
    await page.getByRole("option", { name: "请求批准", exact: true }).click()
    await expect(
      page.getByRole("combobox", { name: "权限模式：请求批准" }),
    ).toBeVisible()
  } finally {
    client?.close()
    await server?.stop()
    await env.cleanup()
  }
})

for (const mode of ["config", "steering"] as const) {
  test(`uses the draft catalog and submits while an ACP turn is running (${mode})`, async ({
    page,
  }) => {
    const env = await createSmokeEnvironment()
    let server: ServerProcess | undefined
    try {
      server = await spawnServerProcess({
        command: process.execPath,
        args: [resolve("src/server/start.ts")],
        cwd: env.root,
        env: {
          ...env.env,
          YAKITORI_GUI_DIR: resolve("dist/gui"),
          YAKITORI_ACP_ENGINES: JSON.stringify([
            {
              id: "smoke-acp",
              label: "Smoke ACP",
              command: process.execPath,
              args: [resolve("test/fixtures/acp/agent.mjs"), mode],
            },
          ]),
        },
      })
      await page.goto(server.url)
      await page
        .getByRole("button", { name: "New session in workspace", exact: true })
        .click()
      await page.getByRole("combobox", { name: "New session engine" }).click()
      await page.getByRole("option", { name: "Smoke ACP", exact: true }).click()
      const editor = page.getByRole("textbox", { name: "Message the Mate" })
      const settings = page.getByRole("button", {
        name: "Engine settings",
        exact: true,
      })
      if (mode === "config") {
        await expect(settings).toHaveText("Fast")
        await settings.click()
        await page
          .getByRole("slider", { name: "Reasoning effort" })
          .press("ArrowRight")
        await expect(settings).toHaveText("Deep")
        await page.keyboard.press("Escape")
      }
      await editor.fill(mode === "config" ? "permission" : "hold for steer")
      await editor.press("Enter")
      if (mode === "config") {
        await expect(settings).toHaveText("Deep")
        await expect(settings).toBeDisabled()
        await expect(
          page.getByRole("button", { name: "Allow this" }),
        ).toBeVisible()
        await editor.fill("Initial queued text")
        await editor.press("Enter")
        await expect(
          page.getByRole("button", { name: "Cancel queued input" }),
        ).toBeVisible()
        // Saving the embedded editor must not submit the surrounding composer.
        await editor.fill("Keep this draft")
        await page.getByRole("button", { name: "Edit queued input" }).click()
        await page
          .getByRole("textbox", { name: "Edit queued input" })
          .fill("Queued from the browser")
        await page.getByRole("button", { name: "Save", exact: true }).click()
        await expect(
          page.getByText("Queued from the browser", { exact: true }),
        ).toBeVisible()
        await expect(editor).toHaveText("Keep this draft")
        await page.setViewportSize({ width: 960, height: 600 })
        for (let i = 1; i <= 13; i++) {
          await editor.fill(`Follow-up ${i}`)
          await editor.press("Enter")
          await expect(
            page.getByRole("button", {
              name: `Queued · ${i + 1}`,
              exact: true,
            }),
          ).toBeVisible()
        }
        await page
          .getByRole("button", { name: "Queued · 14" })
          .press("Enter")
        await editor.fill("Keep this draft\n".repeat(12))
        await page
          .getByText("Follow-up 13", { exact: true })
          .scrollIntoViewIfNeeded()
        for (const name of ["Allow this", "Reject", "Interrupt"]) {
          await expect(
            page.getByRole("button", { name, exact: true }),
          ).toBeInViewport({ ratio: 1 })
        }
        await page.getByRole("button", { name: "Queued · 14" }).click()
        await page.getByRole("button", { name: "Allow this" }).click()
        await expect(
          page.getByRole("button", { name: "Cancel queued input" }),
        ).toHaveCount(0)
        await expect(
          page
            .getByRole("region", { name: "Engine conversation" })
            .getByText("Queued from the browser", { exact: true }),
        ).toBeVisible()
      } else {
        await expect(
          page.getByText("Original prompt is running.", { exact: true }),
        ).toBeVisible()
        await editor.fill("steer with permission")
        await editor.press("Enter")
        await expect(
          page
            .getByRole("region", { name: "Engine conversation" })
            .getByText("steer with permission", { exact: true }),
        ).toBeVisible()
        await page.getByRole("button", { name: "Allow this" }).click()
        await expect(
          page.getByRole("button", { name: "Interrupt", exact: true }),
        ).toHaveCount(0)
      }
    } finally {
      await server?.stop()
      await env.cleanup()
    }
  })
}

test("keeps one new-session draft across projects and engines, opens mixed project rows and searches an archived ACP conversation", async ({
  page,
}) => {
  const env = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  let client: ReturnType<typeof createAppRpcClient> | undefined
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: env.root,
      env: { ...env.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    client = createAppRpcClient({ apiBase: server.url })
    const workspace = (await client.request("project/list", {})).projects[0]
    if (!workspace) throw new Error("Missing smoke workspace")
    const other = join(env.root, "other")
    await mkdir(other)
    await client.request("project/create", {
      name: "Other project",
      roots: [other],
    })
    await page.goto(server.url)
    const firstProject = page.getByRole("button", {
      name: "New session in workspace",
      exact: true,
    })
    const secondProject = page.getByRole("button", {
      name: "New session in Other project",
      exact: true,
    })
    const picker = page.getByRole("combobox", { name: "New session engine" })
    const editor = page.getByRole("textbox", { name: "Message the Mate" })
    await firstProject.click()
    await picker.click()
    await page.getByRole("option", { name: "Smoke ACP", exact: true }).click()
    await editor.fill("structured")
    await secondProject.click()
    await expect(picker).toHaveText("Yakitori")
    await expect(editor).toHaveText("structured")
    await picker.click()
    await page.getByRole("option", { name: "Smoke ACP", exact: true }).click()
    await expect(editor).toHaveText("structured")
    await firstProject.click()
    await expect(editor).toHaveText("structured")
    await expect(picker).toHaveText("Smoke ACP")
    await page.getByRole("button", { name: "Send", exact: true }).click()
    await expect(
      page.getByText("The ACP fixture is ready.", { exact: true }),
    ).toBeVisible()
    const { sessions } = await client.request("workbench/list", {
      projectId: workspace.id,
    })
    const external = sessions.find((row) => "engineId" in row)
    expect(external?.workingDirectory).toBe(workspace.roots[0])
    if (!external) throw new Error("Missing ACP row")
    const row = page.locator('[data-sidebar-drag="session"]').filter({
      has: page.locator('.sidebar-session-engine[title="Smoke ACP"]'),
    })
    await expect(row).toHaveCount(1)
    await row.click({ button: "right" })
    await page.getByRole("menuitem", { name: "Rename", exact: true }).click()
    await expect(page.getByRole("dialog")).toHaveCount(0)
    const rename = page.getByRole("textbox", { name: "Rename conversation" })
    await expect(rename).toBeFocused()
    await rename.fill("Archived ACP example")
    await rename.press("Enter")
    await expect(
      page.getByRole("heading", { name: "Archived ACP example" }),
    ).toBeVisible()

    await firstProject.click()
    await picker.click()
    await page.getByRole("option", { name: "Yakitori", exact: true }).click()
    await editor.fill("Native example")
    await page.getByRole("button", { name: "Send", exact: true }).click()
    await expect(
      page.getByText("Hello from faux.", { exact: true }),
    ).toBeVisible()
    await row.click()
    await expect(
      page.getByText("The ACP fixture is ready.", { exact: true }),
    ).toBeVisible()
    await row.click({ button: "right" })
    await page
      .getByRole("menuitem", { name: "Archive conversation", exact: true })
      .click()
    await expect(row).toHaveCount(0)
    await expect(
      page.getByText("This conversation is archived.", { exact: true }),
    ).toBeVisible()
    await page
      .getByRole("button", { name: "Search sessions", exact: true })
      .click()
    const search = page.getByRole("dialog", { name: "Search sessions" })
    await search.getByRole("textbox").fill("Archived ACP example")
    const archivedResult = search.getByRole("button", {
      name: /Archived ACP example/,
    })
    await expect(archivedResult).toContainText("Archived")
    await archivedResult.click()
    await page
      .getByRole("button", { name: "Restore conversation", exact: true })
      .click()
    await expect(row).toHaveCount(1)
    await page.reload()
    await expect(
      page.getByRole("heading", { name: "Archived ACP example" }),
    ).toBeVisible()
    // The independent client deletes the session while this window is viewing it.
    await client.request("engineSession/delete", { sessionId: external.id })
    await expect(
      page.getByRole("heading", { name: "Archived ACP example" }),
    ).toHaveCount(0)
    await expect(row).toHaveCount(0)
    await secondProject.click()
    await expect(picker).toHaveText("Smoke ACP")
  } finally {
    client?.close()
    await server?.stop()
    await env.cleanup()
  }
})

test("archives only the saved project's Active chats after reloading Activity view", async ({
  page,
}) => {
  const env = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  let client: ReturnType<typeof createAppRpcClient> | undefined
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: env.root,
      env: { ...env.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    const rpc = createAppRpcClient({ apiBase: server.url })
    client = rpc
    const [workspace] = (await rpc.request("project/list", {})).projects
    if (!workspace) throw new Error("Missing smoke workspace")
    const root = join(env.root, "review")
    await mkdir(root)
    const { project } = await rpc.request("project/create", {
      name: "Review",
      roots: [root],
    })
    const startChat = async (projectId: string, title: string) => {
      const { session } = await rpc.request("engineSession/create", {
        engineId: "smoke-acp",
        projectId,
        title,
      })
      const turn = await rpc.request("engineSession/send", {
        sessionId: session.id,
        requestId: "hold",
        // The ACP fixture keeps this prompt running until it receives a cancel.
        text: "cancel",
      })
      if (turn.status !== "accepted") throw new Error("Expected a running turn")
      return { sessionId: session.id, turnId: turn.turnId }
    }
    const outside = await startChat(workspace.id, "Workspace chat")
    const target = await startChat(project.id, "Review chat")

    await page.goto(server.url)
    await page
      .getByRole("button", { name: "View activity, active sessions" })
      .click()
    const sessions = page.getByRole("navigation", { name: "Sessions" })
    const active = sessions.getByRole("region", { name: "Active" })
    const activeChat = (name: string) =>
      active.getByRole("button", { name, exact: true })
    await expect(activeChat("Review chat")).toBeVisible()
    await expect(activeChat("Workspace chat")).toBeVisible()
    const options = page.getByRole("button", { name: "Activity view options" })
    await options.click()
    await page.getByRole("menuitem", { name: "Project", exact: true }).click()
    await page
      .getByRole("menuitemradio", { name: project.name, exact: true })
      .click()
    await page.reload()
    await expect(activeChat("Review chat")).toBeVisible()
    await expect(activeChat("Workspace chat")).toHaveCount(0)

    await options.click()
    await page
      .getByRole("menuitem", { name: "Archive chats", exact: true })
      .click()
    const dialog = page.getByRole("dialog", {
      name: /^Archive 1 chat/,
    })
    await dialog.getByRole("button", { name: "Archive", exact: true }).click()
    await expect(dialog).toBeHidden()
    await expect(activeChat("Review chat")).toBeVisible()
    await rpc.request("engineSession/cancel", target)
    await expect(
      sessions.getByRole("button", { name: "Review chat", exact: true }),
    ).toHaveCount(0)
    const archived = await rpc.request("workbench/list", { archived: true })
    expect(archived.sessions.map(({ id }) => id)).toEqual([target.sessionId])
    const kept = await rpc.request("engineSession/read", {
      sessionId: outside.sessionId,
    })
    expect(kept.session.archivePending).toBeUndefined()
  } finally {
    client?.close()
    await server?.stop()
    await env.cleanup()
  }
})

test("updates a visible ACP parent when a side chat completes and promotes the child into the project", async ({
  page,
}) => {
  const env = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  let client: ReturnType<typeof createAppRpcClient> | undefined
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: env.root,
      env: { ...env.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    client = createAppRpcClient({ apiBase: server.url })
    const [project] = (await client.request("project/list", {})).projects
    if (!project) throw new Error("Missing smoke project")
    const { session: parent } = await client.request("engineSession/create", {
      engineId: "smoke-acp",
      projectId: project.id,
      title: "ACP parent",
    })
    const quote = "Parent text for the side conversation."
    const source = await client.request("engineSession/send", {
      sessionId: parent.id,
      requestId: "workbench-parent-quote",
      text: quote,
    })
    expect(source.status).toBe("accepted")
    await page.goto(server.url)
    const parentRow = page.getByRole("button", {
      name: "ACP parent",
      exact: true,
    })
    await parentRow.click()
    const parentHeading = page.getByRole("heading", { name: "ACP parent" })
    await expect(parentHeading).toBeVisible()
    const main = page.getByRole("main")
    const sourceMessage = main
      .locator("[data-context-message-id]")
      .filter({ hasText: quote })
    await expect(sourceMessage).toBeVisible()
    const sourceMessageId = await sourceMessage.getAttribute(
      "data-context-message-id",
    )
    if (!sourceMessageId) throw new Error("Missing parent excerpt source")
    await page
      .getByRole("button", { name: "Show workspace", exact: true })
      .click()
    const sideHistory = page.getByRole("region", { name: "Side chat history" })

    const { session: child } = await client.request(
      "engineSession/createSideChat",
      {
        parentSessionId: parent.id,
        requestId: "workbench-side-chat",
      },
    )
    await client.request("engineSession/send", {
      sessionId: child.id,
      requestId: "workbench-side-reply",
      text: "structured",
      content: {
        kind: "input",
        text: "structured",
        elements: [],
        attachments: [],
        references: [
          {
            id: "workbench-excerpt-reply",
            text: quote,
            anchor: { startOffset: 0, endOffset: quote.length },
            source: {
              kind: "message",
              label: "User message",
              sessionId: parent.id,
              messageId: sourceMessageId,
            },
          },
        ],
      },
    })
    await expect(parentHeading).toBeVisible()
    await expect(
      parentRow.getByRole("status", { name: "Unread result" }),
    ).toBeVisible()
    await expect(
      sideHistory.getByRole("status", { name: "Unread result" }),
    ).toBeVisible()
    const childRow = page.locator('[data-sidebar-drag="session"]').filter({
      has: page.getByText("structured", { exact: true }),
    })
    await expect(childRow).toHaveCount(0)

    await sideHistory
      .getByRole("button", { name: "structured", exact: true })
      .click()
    const side = page.locator("[data-side-chat-id]")
    await expect(side.getByText("The ACP fixture is ready.")).toBeVisible()
    await side.getByText("The ACP fixture is ready.").click()
    await page.keyboard.press("ControlOrMeta+f")
    const sideFind = side.getByRole("searchbox", {
      name: "Find in conversation",
    })
    await expect(sideFind).toBeFocused()
    await expect(main.getByRole("searchbox")).toHaveCount(0)
    await sideFind.fill("structured")
    await expect(side.getByText("1 of 1")).toBeVisible()
    await main.getByRole("textbox").press("ControlOrMeta+f")
    const mainFind = main.getByRole("searchbox", {
      name: "Find in conversation",
    })
    await mainFind.fill("Parent text")
    await expect(main.getByText("1 of 1")).toBeVisible()
    await side.getByRole("button", { name: "Close find" }).click()
    await expect(mainFind).toHaveValue("Parent text")
    await mainFind.press("Escape")
    await expect(
      page.getByRole("button", { name: /^Open excerpt 1 in / }),
    ).toHaveCount(0)
    await side
      .getByRole("region", { name: "Message sources" })
      .getByRole("button", { name: "1 annotation", exact: true })
      .click()
    await expect(
      page.getByRole("dialog", { name: "Annotations" }).getByText(quote),
    ).toBeVisible()
    await side.getByRole("textbox", { name: "Message side chat" }).click()
    await expect(
      parentRow.getByRole("status", { name: "Unread result" }),
    ).toHaveCount(0)
    await client.request("engineSession/send", {
      sessionId: child.id,
      requestId: "workbench-side-followup",
      text: "follow-up navigation check",
    })
    await expect(side.getByText("follow-up navigation check")).toBeVisible()
    const sideNavigation = side.getByRole("navigation", {
      name: "Conversation messages",
    })
    // Narrow docked side chats stay clear of the rail until there is room.
    await expect(sideNavigation).toHaveCount(0)
    await page
      .getByRole("button", { name: "Expand workspace", exact: true })
      .click()
    await expect(sideNavigation).toBeVisible()
    await expect(sideNavigation.locator(".conversation-marker")).toHaveCount(2)
    await sideNavigation.locator(".conversation-marker").first().click()
    await page
      .getByRole("button", { name: "Restore workspace size", exact: true })
      .click()
    await expect(sideNavigation).toHaveCount(0)
    await page
      .getByRole("tablist", { name: "Workspace views" })
      .getByRole("tab", { selected: true })
      .click({ button: "right" })
    await page
      .getByRole("menuitem", { name: "Move to main conversations" })
      .click()

    await expect(childRow).toHaveCount(1)
    await expect(
      page
        .getByRole("main")
        .getByRole("region", { name: "Engine conversation" })
        .getByText("The ACP fixture is ready."),
    ).toBeVisible()
    const mainNavigation = page
      .getByRole("main")
      .getByRole("navigation", { name: "Conversation messages" })
    await expect(mainNavigation).toBeVisible()
    await expect(mainNavigation.locator(".conversation-marker")).toHaveCount(2)
    expect(
      (
        await client.request("workbench/list", { projectId: project.id })
      ).sessions
        .map((session) => session.id)
        .sort(),
    ).toEqual([parent.id, child.id].sort())
  } finally {
    client?.close()
    await server?.stop()
    await env.cleanup()
  }
})
