import { mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { expect, test } from "@playwright/test"
import { spawnServerProcess } from "../../src/desktop/server-process.ts"
import { createAppRpcClient } from "../../src/gui/lib/rpc-client.ts"
import { createSmokeEnvironment } from "./fixtures.ts"

test("independent local Antigravity sessions survive closing a sibling and reconnecting the workbench", async ({
  page,
}) => {
  test.skip(
    process.env.YAKITORI_TEST_AGY !== "1",
    "Requires the local authenticated Antigravity CLI",
  )
  test.setTimeout(240_000)
  const environment = await createSmokeEnvironment()
  try {
    const server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: {
        ...environment.env,
        YAKITORI_GUI_DIR: resolve("dist/gui"),
        YAKITORI_ACP_ENGINES: JSON.stringify([
          {
            id: "agy",
            label: "Antigravity",
            command: process.env.YAKITORI_AGY_BIN ?? "agy",
            args: ["acp"],
            env: {
              HOME: homedir(),
              XDG_CONFIG_HOME:
                process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"),
            },
          },
        ]),
      },
    })
    const client = createAppRpcClient({ apiBase: server.url })
    try {
      async function openProjectSession(letter: string) {
        const cwd = join(environment.root, letter)
        await mkdir(cwd)
        const title = `Acceptance ${letter}`
        const { project } = await client.request("project/create", {
          name: `${title} project`,
          roots: [cwd],
        })
        const { session } = await client.request("engineSession/create", {
          engineId: "agy",
          cwd,
          projectId: project.id,
          title,
        })
        const { cursor } = await client.request("engineSession/subscribe", {
          sessionId: session.id,
        })
        return { title, session, cursor }
      }
      const [a, b] = await Promise.all([
        openProjectSession("A"),
        openProjectSession("B"),
      ])
      async function complete(target: typeof a, token: string, send = true) {
        const sessionId = target.session.id
        if (send)
          expect(
            await client.request("engineSession/send", {
              sessionId,
              requestId: crypto.randomUUID(),
              text: `Reply with exactly ${token}. Do not use tools.`,
            }),
          ).toMatchObject({ status: "accepted" })
        let text = ""
        let status = ""
        await expect
          .poll(
            async () => {
              const { changes } = await client.request(
                "engineSession/changes",
                { sessionId, afterSeq: target.cursor },
              )
              for (const change of changes) {
                expect(change.seq).toBe(target.cursor + 1)
                target.cursor = change.seq
                const event = change.event?.event
                if (event?.type === "turn.status") status = event.status
                if (
                  event?.type === "session.update" &&
                  event.update.sessionUpdate === "agent_message_chunk"
                ) {
                  const content = event.update.content
                  if (
                    typeof content === "object" &&
                    content !== null &&
                    "text" in content &&
                    typeof content.text === "string"
                  )
                    text += content.text
                }
              }
              return { status, text: text.trim() }
            },
            { timeout: 85_000, intervals: [500, 1500, 3000] },
          )
          .toEqual({ status: "completed", text: token })
      }
      await Promise.all([complete(a, "ALPHA"), complete(b, "BRAVO")])
      await page.goto(server.url)
      const row = page.getByRole("button", { name: b.title, exact: true })
      if (!(await row.isVisible())) {
        const group = page.getByRole("button", {
          name: `${b.title} project`,
          exact: true,
        })
        if ((await group.getAttribute("aria-expanded")) === "false")
          await group.click()
      }
      await row.click()
      await expect(
        page
          .getByRole("region", { name: "Engine conversation" })
          .getByText("BRAVO", { exact: true }),
      ).toBeVisible()
      await page.reload()
      await expect(
        page
          .getByRole("region", { name: "Engine conversation" })
          .getByText("BRAVO", { exact: true }),
      ).toBeVisible()
      expect(
        await client.request("engineSession/delete", {
          sessionId: a.session.id,
        }),
      ).toEqual({ deleted: true })
      const composer = page.getByRole("textbox", { name: "Message the Mate" })
      await composer.fill("Reply with exactly CHARLIE. Do not use tools.")
      await page.getByRole("button", { name: "Send", exact: true }).click()
      await complete(b, "CHARLIE", false)
      await expect(
        page
          .getByRole("region", { name: "Engine conversation" })
          .getByText("CHARLIE", { exact: true }),
      ).toBeVisible()
      const { sessions: remaining } = await client.request("workbench/list", {})
      expect(remaining.map((s) => s.id)).toContain(b.session.id)
      expect(remaining.map((s) => s.id)).not.toContain(a.session.id)
    } finally {
      client.close()
      await server.stop()
    }
  } finally {
    await environment.cleanup()
  }
})
