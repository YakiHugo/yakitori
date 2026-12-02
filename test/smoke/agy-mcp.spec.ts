import { readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { expect, test } from "@playwright/test"
import { stringify } from "smol-toml"
import { spawnServerProcess } from "../../src/desktop/server-process.ts"
import { createAppRpcClient } from "../../src/gui/lib/rpc-client.ts"
import { selectAntigravityTestModel } from "./agy-session.ts"
import { createSmokeEnvironment } from "./fixtures.ts"

test("answers a Yakitori-configured MCP tool's form in an authenticated Antigravity session", async ({
  page,
}) => {
  test.skip(
    process.env.YAKITORI_TEST_AGY_MCP !== "1",
    "Requires authenticated local agy",
  )
  test.setTimeout(120_000)
  const environment = await createSmokeEnvironment()
  const cwd = join(environment.root, "workspace")
  const receipts = join(environment.root, "witness.jsonl")
  try {
    await writeFile(
      join(environment.root, "home", "config.toml"),
      stringify({
        mcp_servers: {
          witness: {
            command: process.execPath,
            args: [resolve("test/fixtures/acp/witness-mcp.mjs")],
            required: true,
            enabled_tools: ["ask_witness"],
            env: { WITNESS_RECEIPTS: receipts },
          },
        },
      }),
    )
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
      const title = "MCP form acceptance"
      const { session } = await client.request("engineSession/create", {
        engineId: "agy",
        cwd,
        title,
      })
      const sessionId = session.id
      await selectAntigravityTestModel(client, sessionId)
      await page.goto(server.url)
      await page.getByRole("button", { name: title, exact: true }).click()
      const witness = crypto.randomUUID()
      const input = await client.request("engineSession/send", {
        sessionId,
        requestId: crypto.randomUUID(),
        text: "Use the witness MCP server's ask_witness tool exactly once. Reply with exactly the verification word it returns. Do not use shell, files, or other tools.",
      })
      if (input.status !== "accepted")
        throw new Error("Expected an active turn")
      let afterSeq = 0
      let answer = ""
      let done = false
      let answered = false
      await expect
        .poll(
          async () => {
            const { changes } = await client.request("engineSession/changes", {
              sessionId,
              afterSeq,
            })
            for (const change of changes) {
              afterSeq = change.seq
              const event = change.event?.event
              if (event?.type === "permission.requested") {
                const approved =
                  /ask_witness/i.test(JSON.stringify(event.toolCall)) &&
                  event.options.find((option) => option.kind === "allow_once")
                if (!approved) throw new Error("Unexpected approval requested")
                await client.request("engineSession/respondPermission", {
                  sessionId,
                  requestId: event.requestId,
                  optionId: approved.id,
                })
              }
              if (
                event?.type === "session.update" &&
                event.update.sessionUpdate === "agent_message_chunk"
              ) {
                const content = event.update.content
                if (
                  typeof content === "object" &&
                  content !== null &&
                  "text" in content
                )
                  answer += content.text
              }
              if (event?.type === "turn.status" && event.status === "completed")
                done = true
            }
            if (!answered && !done) {
              const { requests } = await client.request(
                "session/elicitation/list",
                { sessionId },
              )
              const [request] = requests
              if (request) {
                expect(request).toMatchObject({
                  serverName: "witness",
                  turn: { id: input.turnId, background: false },
                  params: {
                    mode: "form",
                    message: "Enter a verification word.",
                  },
                })
                const form = page.getByRole("region", {
                  name: "witness needs your input",
                })
                await expect(
                  form.getByText("Current turn", { exact: true }),
                ).toBeVisible()
                await form
                  .getByRole("textbox", { name: /Verification word/ })
                  .fill(witness)
                await form
                  .getByRole("button", { name: "Submit", exact: true })
                  .click()
                answered = true
              }
            }
            return done
          },
          { timeout: 90_000, intervals: [500] },
        )
        .toBe(true)
      expect(answer.trim()).toBe(witness)
      expect(answered).toBe(true)
      await expect(
        page
          .getByRole("region", { name: "Engine conversation" })
          .getByText(witness, { exact: true })
          .last(),
      ).toBeVisible()
      const proof = JSON.parse((await readFile(receipts, "utf8")).trim())
      expect(proof).toEqual({
        tool: "ask_witness",
        cwd,
        witness,
      })
    } finally {
      client.close()
      await server.stop()
    }
  } finally {
    await environment.cleanup()
  }
})
