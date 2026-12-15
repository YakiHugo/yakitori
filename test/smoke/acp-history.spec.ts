import { mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { expect, test } from "@playwright/test"
import {
  spawnServerProcess,
  type ServerProcess,
} from "../../src/desktop/server-process.ts"
import { createAppRpcClient } from "../../src/gui/lib/rpc-client.ts"
import { createSmokeEnvironment } from "./fixtures.ts"

test("opens a paginated engine history, continues the original conversation and reuses its project row", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  let client: ReturnType<typeof createAppRpcClient> | undefined
  try {
    const originalCwd = join(environment.root, "original")
    await mkdir(originalCwd)
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: {
        ...environment.env,
        YAKITORI_GUI_DIR: resolve("dist/gui"),
        YAKITORI_ACP_ENGINES: JSON.stringify([
          {
            id: "history",
            label: "History ACP",
            command: process.execPath,
            args: [resolve("test/fixtures/acp/agent.mjs"), "history"],
            env: { ACP_HISTORY_CWD: originalCwd },
          },
        ]),
      },
    })
    client = createAppRpcClient({ apiBase: server.url })
    const { project } = await client.request("project/create", {
      name: "Original project",
      roots: [originalCwd],
    })
    await page.goto(server.url)
    await expect(
      page.getByRole("button", { name: /Engine history|Session history/ }),
    ).toHaveCount(0)
    const openHistoryDialog = async () => {
      await page.getByRole("button", { name: "Settings", exact: true }).click()
      await page.getByRole("button", { name: "Engines", exact: true }).click()
      await page
        .getByRole("button", {
          name: "Session history for History ACP",
          exact: true,
        })
        .click()
    }
    await openHistoryDialog()
    const catalog = page.getByRole("dialog", {
      name: "History ACP session history",
    })
    await expect(
      catalog.getByRole("button", { name: "History notes", exact: true }),
    ).toContainText(originalCwd)
    await catalog
      .getByRole("button", { name: "Load more conversations" })
      .click()
    await expect(
      catalog.getByRole("button", { name: "Older history", exact: true }),
    ).toBeVisible()
    expect((await client.request("workbench/list", {})).sessions).toEqual([])
    await catalog
      .getByRole("button", { name: "History notes", exact: true })
      .click()
    const transcript = page.getByRole("region", { name: "Engine conversation" })
    await expect(
      transcript.getByText("Earlier historical question", { exact: true }),
    ).toBeVisible()
    await expect(
      transcript.getByText("Saved history reply", { exact: true }),
    ).toBeVisible()
    await page
      .getByRole("textbox", { name: "Message the Mate" })
      .fill("continue history")
    await page.getByRole("button", { name: "Send", exact: true }).click()
    await expect(
      transcript.getByText("Continued original history", { exact: true }),
    ).toBeVisible()
    await expect(transcript).toContainText(
      /Saved history reply.*Continued original history/s,
    )
    const { sessions } = await client.request("workbench/list", {
      projectId: project.id,
    })
    expect(sessions).toMatchObject([
      {
        engineId: "history",
        workingDirectory: originalCwd,
        projectId: project.id,
      },
    ])
    await page.reload()
    await openHistoryDialog()
    const existing = catalog.getByRole("button", {
      name: "History notes",
      exact: true,
    })
    await expect(existing).toContainText("In workbench")
    await existing.click()
    await expect(
      transcript.getByText("Continued original history", { exact: true }),
    ).toBeVisible()
    expect(
      (await client.request("workbench/list", {})).sessions.map((s) => s.id),
    ).toEqual(sessions.map((s) => s.id))
  } finally {
    client?.close()
    await server?.stop()
    await environment.cleanup()
  }
})
