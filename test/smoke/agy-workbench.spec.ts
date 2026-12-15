import { mkdir, realpath, rmdir } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { expect, test } from "@playwright/test"
import { spawnServerProcess } from "../../src/desktop/server-process.ts"
import { createAppRpcClient } from "../../src/gui/lib/rpc-client.ts"
import { projectEngineSession } from "../../src/shared/acp-execution-view.ts"
import { selectAntigravityTestModel } from "./agy-session.ts"
import { createSmokeEnvironment } from "./fixtures.ts"

function startAntigravity(
  environment: Awaited<ReturnType<typeof createSmokeEnvironment>>,
  fixture?: string,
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
          command: fixture
            ? process.execPath
            : (process.env.YAKITORI_AGY_BIN ?? "agy"),
          args: fixture ? [fixture] : ["acp"],
          env: fixture
            ? {}
            : {
                HOME: homedir(),
                XDG_CONFIG_HOME:
                  process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"),
              },
        },
      ]),
    },
  })
}

for (const live of [false, true]) {
  test(`answers Antigravity input requests in the conversation (${live ? "local agy" : "ACP fixture"})`, async ({
    page,
    context,
  }) => {
    test.skip(
      live && process.env.YAKITORI_TEST_AGY !== "1",
      "Requires authenticated local agy",
    )
    test.setTimeout(live ? 150_000 : 60_000)
    const environment = await createSmokeEnvironment()
    try {
      const server = await startAntigravity(
        environment,
        live ? undefined : resolve("test/fixtures/acp/elicitation.mjs"),
      )
      try {
        const model = live && process.env.YAKITORI_TEST_AGY_MODEL
        if (model) {
          const client = createAppRpcClient({ apiBase: server.url })
          try {
            const title = "Antigravity input acceptance"
            const snapshot = await client.request("engineSession/create", {
              engineId: "agy",
              title,
              cwd: join(environment.root, "workspace"),
            })
            const control = projectEngineSession(snapshot).chrome.controls.find(
              (entry) => entry.id === "model",
            )
            const option = control?.options.find(
              (entry) => entry.value === model,
            )
            if (!control || !option)
              throw new Error(
                `Antigravity did not offer the requested model ${model}`,
              )
            await page.goto(server.url)
            await page.getByRole("button", { name: title, exact: true }).click()
            const picker = page.getByRole("button", {
              name: "Select model and effort",
              exact: true,
            })
            await picker.click()
            await page
              .getByRole("button", { name: option.label, exact: true })
              .click()
            await expect(picker).toHaveText(option.label)
          } finally {
            client.close()
          }
        } else {
          await page.goto(server.url)
          await page
            .getByRole("button", {
              name: "New session in workspace",
              exact: true,
            })
            .click()
          await page
            .getByRole("combobox", { name: "New session engine" })
            .click()
          await page
            .getByRole("option", { name: "Antigravity", exact: true })
            .click()
        }
        const editor = page.getByRole("textbox", { name: "Message the Mate" })
        const send = async (message: string) => {
          await editor.fill(message)
          await page.getByRole("button", { name: "Send", exact: true }).click()
        }
        const requests = page.getByRole("region", {
          name: "Requests for input",
        })
        const transcript = page.getByRole("region", {
          name: "Engine conversation",
        })
        await send(
          live
            ? "Invoke your built-in ask_question tool now. Ask me to choose between the two options Tea and Coffee. Use no other tools. After I answer, reply with just my chosen word."
            : "form",
        )
        const choice = transcript.getByRole("radio", {
          name: "Coffee",
          exact: true,
        })
        await expect(choice).toBeVisible({ timeout: 75_000 })
        if (!live) {
          const custom = requests.getByRole("textbox")
          await custom.fill("Hot cocoa")
          await editor.fill("Unsent follow-up")
          await expect(
            requests.getByText("Other", { exact: true }),
          ).toHaveCount(0)
        }
        await choice.click()
        await expect(choice).toBeChecked()
        await requests
          .getByRole("button", { name: "Send answers", exact: true })
          .click()
        await expect(
          transcript.getByText(
            live ? "Coffee" : '{"action":"accept","content":{"q1":"2"}}',
            { exact: true },
          ),
        ).toBeVisible({ timeout: 60_000 })
        if (live) return
        await expect(editor).toHaveText("Unsent follow-up")
        await expect(
          transcript.getByText("Answered", { exact: true }),
        ).toBeVisible()
        await send("silent-form")
        await requests.getByRole("button", { name: "Skip questions" }).click()
        await expect(
          page.getByRole("button", { name: "Send", exact: true }),
        ).toBeVisible()
        await expect(
          transcript.getByText("Skipped", { exact: true }),
        ).toBeVisible()
        await send("url")
        const authorize = requests.getByRole("button", {
          name: "Open example.test",
        })
        await expect(authorize).toBeVisible()
        await expect(requests.getByText("Current turn")).toBeVisible()
        expect(context.pages()).toHaveLength(1)
        const target = "https://example.test/complete?state=private"
        await context.route(target, (route) =>
          route.fulfill({ body: "Fixture authorization" }),
        )
        const opened = context.waitForEvent("page")
        await authorize.click()
        const popup = await opened
        await popup.waitForURL(target)
        await popup.close()
        await requests.getByRole("button", { name: "Done" }).click()
        await expect(
          transcript.getByText('{"action":"accept"}', { exact: true }),
        ).toBeVisible()

        await send("background-url")
        await expect(requests.getByText("Background activity")).toBeVisible()
        await requests.getByRole("button", { name: "Decline" }).click()
        await expect(requests).toHaveCount(0)
      } finally {
        await server.stop()
      }
    } finally {
      await environment.cleanup()
    }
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
        await selectAntigravityTestModel(client, session.id)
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
    const dialog = page.getByRole("dialog", {
      name: "Antigravity session history",
    })
    const transcript = page.getByRole("region", { name: "Engine conversation" })
    async function openHistory(
      cwd: string,
      expected: readonly string[],
      alreadyImported = false,
    ) {
      await page.getByRole("button", { name: "Settings", exact: true }).click()
      await page.getByRole("button", { name: "Engines", exact: true }).click()
      await page
        .getByRole("button", {
          name: "Session history for Antigravity",
          exact: true,
        })
        .click()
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
      await selectAntigravityTestModel(client, session.id)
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

test("restores real Antigravity history and promotes a persistent side chat after its reply", async ({
  page,
}) => {
  test.skip(
    process.env.YAKITORI_TEST_AGY !== "1",
    "Requires authenticated local agy",
  )
  test.setTimeout(300_000)
  const environment = await createSmokeEnvironment()
  let server: Awaited<ReturnType<typeof startAntigravity>> | undefined
  let client: ReturnType<typeof createAppRpcClient> | undefined
  try {
    server = await startAntigravity(environment)
    client = createAppRpcClient({ apiBase: server.url })
    const cwd = await realpath(environment.root)
    const { project } = await client.request("project/create", {
      name: "Antigravity side chat acceptance",
      roots: [cwd],
    })

    async function reply(
      rpc: ReturnType<typeof createAppRpcClient>,
      sessionId: string,
      prompt: string,
      expected: string,
    ) {
      const result = await rpc.request("engineSession/send", {
        sessionId,
        requestId: crypto.randomUUID(),
        text: prompt,
      })
      if (result.status !== "accepted")
        throw new Error(
          `Antigravity did not start the prompt: ${result.status === "rejected" ? result.reason : result.status}`,
        )
      await expect
        .poll(
          async () => {
            const snapshot = await rpc.request("engineSession/read", {
              sessionId,
            })
            const status = snapshot.events.findLast(
              ({ event }) =>
                event.type === "turn.status" && event.turnId === result.turnId,
            )?.event
            const text = projectEngineSession(snapshot)
              .executionView.entries.flatMap((entry) =>
                entry.kind === "assistant" && entry.turnId === result.turnId
                  ? [entry.text]
                  : [],
              )
              .join("")
              .trim()
            return {
              status:
                status?.type === "turn.status" ? status.status : undefined,
              text,
            }
          },
          { timeout: 85_000, intervals: [500, 1500, 3000] },
        )
        .toEqual({ status: "completed", text: expected })
    }

    const marker = crypto.randomUUID().slice(0, 8).toUpperCase()
    const original = await client.request("engineSession/create", {
      engineId: "agy",
      title: "Original Antigravity history",
      projectId: project.id,
      cwd,
    })
    await selectAntigravityTestModel(client, original.session.id)
    const originalToken = `ORIGINAL${marker}`
    await reply(
      client,
      original.session.id,
      `Reply with exactly ${originalToken}. Do not use tools.`,
      originalToken,
    )
    expect(
      await client.request("engineSession/delete", {
        sessionId: original.session.id,
      }),
    ).toEqual({ deleted: true })

    let historyId: string | undefined
    let cursor: string | undefined
    do {
      const history = await client.request("engineHistory/list", {
        engineId: "agy",
        refresh: true,
        ...(cursor ? { cursor } : {}),
      })
      historyId = history.sessions.find(
        (session) => session.cwd === cwd,
      )?.historyId
      cursor = history.nextCursor
    } while (!historyId && cursor)
    if (!historyId)
      throw new Error(
        "Antigravity did not list the conversation it just completed",
      )
    const parent = await client.request("engineHistory/open", {
      engineId: "agy",
      historyId,
    })
    expect(parent.id).not.toBe(original.session.id)
    const restored = await client.request("engineSession/read", {
      sessionId: parent.id,
    })
    expect(projectEngineSession(restored).executionView.entries).toContainEqual(
      expect.objectContaining({ kind: "assistant", text: originalToken }),
    )

    const { session: side } = await client.request(
      "engineSession/createSideChat",
      {
        parentSessionId: parent.id,
        requestId: crypto.randomUUID(),
      },
    )
    await selectAntigravityTestModel(client, side.id)
    expect(side.inheritedContext?.summary).toContain(
      `assistant: ${originalToken}`,
    )
    expect(
      (
        await client.request("workbench/list", { projectId: project.id })
      ).sessions.map((row) => row.id),
    ).toEqual([parent.id])
    await reply(
      client,
      side.id,
      "Reply with exactly the code beginning with ORIGINAL from the frozen parent conversation. Do not use tools.",
      originalToken,
    )
    expect(
      (await client.request("engineSession/read", { sessionId: parent.id }))
        .session.sideChats,
    ).toContainEqual(
      expect.objectContaining({
        id: side.id,
        running: false,
        latestCompletionSeq: expect.any(Number),
      }),
    )
    await client.request("engineSession/promote", { sessionId: side.id })
    const { session: attached } = await client.request(
      "engineSession/createSideChat",
      {
        parentSessionId: parent.id,
        requestId: crypto.randomUUID(),
      },
    )
    expect(
      await client.request("engineSession/delete", { sessionId: parent.id }),
    ).toEqual({ deleted: true })
    await expect(
      client.request("engineSession/read", { sessionId: attached.id }),
    ).rejects.toThrow(/not found/i)

    client.close()
    await server.stop()
    server = await startAntigravity(environment)
    client = createAppRpcClient({ apiBase: server.url })
    const { sessions } = await client.request("workbench/list", {
      projectId: project.id,
    })
    expect(sessions.map((row) => row.id)).toEqual([side.id])
    const title = sessions[0]?.title
    if (!title)
      throw new Error("The promoted conversation has no sidebar title")
    await page.goto(server.url)
    const row = page.getByRole("button", { name: title, exact: true })
    if (!(await row.isVisible())) {
      const group = page.getByRole("button", {
        name: project.name,
        exact: true,
      })
      if ((await group.getAttribute("aria-expanded")) === "false")
        await group.click()
    }
    await row.click()
    await expect(
      page
        .getByRole("region", { name: "Engine conversation" })
        .getByText(originalToken, { exact: true }),
    ).toBeVisible()
    expect(
      await client.request("engineSession/delete", { sessionId: side.id }),
    ).toEqual({ deleted: true })
    expect(
      (await client.request("workbench/list", { projectId: project.id }))
        .sessions,
    ).toEqual([])
  } finally {
    client?.close()
    try {
      await server?.stop()
    } finally {
      await environment.cleanup()
    }
  }
})
