import { mkdir, realpath, rmdir } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { expect, test } from "@playwright/test"
import { spawnServerProcess } from "../../src/desktop/server-process.ts"
import { createAppRpcClient } from "../../src/gui/lib/rpc-client.ts"
import { createSmokeEnvironment } from "./fixtures.ts"

function startAntigravity(
  environment: Awaited<ReturnType<typeof createSmokeEnvironment>>,
) {
  return spawnServerProcess({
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
}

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
    const server = await startAntigravity(environment)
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

test("takes over both existing Antigravity acceptance conversations and continues after restart", async ({
  page,
}) => {
  const previous = process.env.YAKITORI_TEST_AGY_HISTORY_ROOT
  test.skip(
    !previous,
    "Requires the temporary root of a completed two-session Antigravity acceptance run",
  )
  test.setTimeout(240_000)
  if (
    !previous ||
    !basename(previous).startsWith("yakitori-smoke-") ||
    (await realpath(dirname(previous))) !== (await realpath(tmpdir()))
  )
    throw new Error(
      "Expected the temporary project root of the earlier acceptance run",
    )

  const environment = await createSmokeEnvironment()
  const restored: string[] = []
  let server: Awaited<ReturnType<typeof startAntigravity>> | undefined
  let client: ReturnType<typeof createAppRpcClient> | undefined
  try {
    // The original smoke removed these empty workspaces, but the engine still owns both histories.
    for (const cwd of [previous, join(previous, "A"), join(previous, "B")]) {
      if ((await mkdir(cwd, { recursive: true })) !== undefined)
        restored.push(cwd)
    }
    server = await startAntigravity(environment)
    client = createAppRpcClient({ apiBase: server.url })
    await page.goto(server.url)
    const historyButton = page.getByRole("button", {
      name: "Engine history",
      exact: true,
    })
    const dialog = page.getByRole("dialog", { name: "Engine history" })
    const transcript = page.getByRole("region", { name: "Engine conversation" })
    async function openHistory(
      cwd: string,
      expected: readonly string[],
      alreadyImported = false,
    ) {
      await historyButton.click()
      const row = dialog
        .getByRole("button")
        .filter({ has: page.getByText(cwd, { exact: true }) })
      const more = dialog.getByRole("button", {
        name: "Load more conversations",
      })
      await expect(dialog.getByRole("list")).toBeVisible({ timeout: 45_000 })
      while (!(await row.count()) && (await more.isVisible())) {
        await more.click()
        await expect(
          dialog.getByText("Loading sessions…", { exact: true }),
        ).toHaveCount(0, { timeout: 45_000 })
      }
      await expect(row).toHaveCount(1)
      if (alreadyImported) await expect(row).toContainText("In workbench")
      await row.click()
      for (const token of expected)
        await expect(
          transcript.getByText(token, { exact: true }).first(),
        ).toBeVisible({ timeout: 30_000 })
    }
    async function checkRememberedReply(
      ordinal: "first" | "second",
      expectedWord: string,
    ) {
      const marker = crypto.randomUUID().slice(0, 8)
      const prompt = `What exact one-word answer did I ask for in my ${ordinal} message in this conversation? Reply with that word followed by a space and ${marker}. Do not use tools.`
      await page.getByRole("textbox", { name: "Message the Mate" }).fill(prompt)
      await page.getByRole("button", { name: "Send", exact: true }).click()
      await expect(
        transcript.getByText(`${expectedWord} ${marker}`, { exact: true }),
      ).toBeVisible({ timeout: 85_000 })
    }
    const sessionIds: string[] = []
    for (const [letter, expected] of [
      ["A", ["ALPHA"]],
      ["B", ["BRAVO", "CHARLIE"]],
    ] as const) {
      const cwd = join(previous, letter)
      const { project } = await client.request("project/create", {
        name: `Acceptance ${letter}`,
        roots: [cwd],
      })
      await openHistory(cwd, expected)
      const { sessions } = await client.request("workbench/list", {
        projectId: project.id,
      })
      expect(sessions).toHaveLength(1)
      const session = sessions[0]
      if (!session || session.workingDirectory !== cwd)
        throw new Error(
          "Acquired conversation did not open in its original project",
        )
      sessionIds.push(session.id)
      if (letter === "A") await checkRememberedReply("first", "ALPHA")
    }
    client.close()
    await page.goto("about:blank")
    await server.stop()
    server = await startAntigravity(environment)
    client = createAppRpcClient({ apiBase: server.url })
    await page.goto(server.url)
    await openHistory(join(previous, "B"), ["BRAVO", "CHARLIE"], true)
    await checkRememberedReply("second", "CHARLIE")
    expect(
      (await client.request("workbench/list", {})).sessions
        .map((s) => s.id)
        .sort(),
    ).toEqual(sessionIds.sort())
  } finally {
    client?.close()
    try {
      await server?.stop()
    } finally {
      await environment.cleanup()
      for (const cwd of restored.reverse()) await rmdir(cwd)
    }
  }
})
