import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { expect, it, onTestFinished } from "vitest"
import { ModelStopReason } from "../../src/runtime/models/model.ts"
import { toolContentText } from "../../src/runtime/models/model-tool-content.ts"
import { createYakitoriApplication } from "../../src/server/application.ts"
import type { YakitoriApplicationOptions } from "../../src/server/application-options.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { createRpcTestClient } from "../support/rpc-test-client.ts"

async function openEngine({
  providers,
}: {
  providers: Pick<
    YakitoriApplicationOptions,
    "provider" | "model" | "stream" | "acpEngines"
  >
}) {
  const rootDir = await mkdtemp(join(tmpdir(), "yakitori-collab-"))
  onTestFinished(() => rm(rootDir, { recursive: true, force: true }))
  const app = await createYakitoriApplication({
    rootDir,
    workspace: rootDir,
    provider: "faux",
    ...providers,
  })
  onTestFinished(() => app.close())
  const server = app.createHttpServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing port")
  const rpc = await createRpcTestClient(`http://127.0.0.1:${address.port}`)
  onTestFinished(async () => {
    rpc.close()
    await new Promise<void>((done) => server.close(() => done()))
  })
  return { app, rpc }
}

const reviewer = {
  id: "reviewer",
  label: "Reviewer",
  command: process.execPath,
  args: [resolve("test/fixtures/acp/catalog-session.mjs"), "collaboration"],
}
const task = {
  engine: "reviewer",
  model: "slow",
  reasoning_effort: "max",
  message: "Please check the change",
  request_id: "check",
  title: "Independent review",
}

it("a native turn creates a visible ACP session, selects the new model's effort and reads its observed answer", async () => {
  const results: string[] = []
  const { app, rpc } = await openEngine({
    providers: {
      acpEngines: [reviewer],
      stream: async function* (request) {
        const last = request.messages.at(-1)
        if (last?.role === "tool") results.push(toolContentText(last.content))
        const receipt = results[0] ? JSON.parse(results[0]) : undefined
        const calls = [
          { name: "create_thread", input: task },
          {
            name: "wait_threads",
            input: {
              requests: [
                {
                  thread_id: receipt?.threadId,
                  turn_id: receipt?.turnId,
                  request_id: task.request_id,
                },
              ],
            },
          },
          {
            name: "read_thread",
            input: {
              thread_id: receipt?.threadId,
              item_id: results[1]
                ? JSON.parse(results[1]).results[0].answerItemIds[0]
                : undefined,
            },
          },
        ]
        const call = calls[results.length]
        yield {
          type: "response",
          response: call
            ? {
                stopReason: ModelStopReason.ToolUse,
                content: [
                  {
                    type: "tool_call",
                    id: `action_${results.length}`,
                    ...call,
                  },
                ],
              }
            : {
                stopReason: ModelStopReason.EndTurn,
                content: [{ type: "text", text: "done" }],
              },
        }
      },
    },
  })
  const created = await app.handlers.createSession()
  if (!created.ok) throw new Error(created.error.message)
  const sessionId = created.value.session.id
  const admitted = await app.handlers.admitInput({
    sessionId,
    requestId: "start",
    content: inputFixture([{ type: "text", text: "delegate" }]),
  })
  expect(admitted.ok).toBe(true)
  await expect
    .poll(() => app.threadManager.getThread(sessionId)?.snapshot().activeTurnId)
    .toBeUndefined()
  expect(results.map((text) => JSON.parse(text))).toMatchObject([
    {
      accepted: true,
      engine: "reviewer",
      model: "slow",
      reasoningEffort: "max",
    },
    { results: [{ status: "completed", consumed: null }] },
    {
      items: [
        {
          role: "assistant",
          text: expect.stringContaining("Answered by slow/max"),
        },
      ],
    },
  ])
  const receipt = JSON.parse(results[0] ?? "")
  const snapshot = await rpc.request("engineSession/read", {
    sessionId: receipt.threadId,
  })
  expect(snapshot.requests).toHaveLength(1)
  expect(snapshot.requests[0]?.input.text).toContain(sessionId)
  expect(snapshot.session.selectedModel).toBe("slow")
  expect(await app.handlers.listWorkbench()).toMatchObject({
    ok: true,
    value: {
      sessions: expect.arrayContaining([
        expect.objectContaining({
          id: receipt.threadId,
          engineId: "reviewer",
          title: task.title,
        }),
      ]),
    },
  })
})
