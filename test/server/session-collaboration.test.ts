import { once } from "node:events"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { expect, it, onTestFinished } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import {
  ModelStopReason,
  type ModelRequest,
} from "../../src/runtime/models/model.ts"
import type { AcpMcpServer } from "../../src/server/engines/acp/session-mcp.ts"
import { projectEngineSession } from "../../src/shared/acp-execution-view.ts"
import { toolContentText } from "../../src/runtime/models/model-tool-content.ts"
import { createYakitoriApplication } from "../../src/server/application.ts"
import type { YakitoriApplicationOptions } from "../../src/server/application-options.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { createRpcTestClient } from "../support/rpc-test-client.ts"

async function openEngine({
  providers,
  mode,
}: {
  mode?: string
  providers: Pick<
    YakitoriApplicationOptions,
    "provider" | "model" | "stream" | "acpEngines"
  >
}) {
  const rootDir = await mkdtemp(join(tmpdir(), "yakitori-collab-"))
  const descriptors = join(rootDir, "servers.json")
  onTestFinished(() => rm(rootDir, { recursive: true, force: true }))
  const app = await createYakitoriApplication({
    rootDir,
    workspace: rootDir,
    provider: "faux",
    ...providers,
    acpEngines: [
      ...(providers.acpEngines ?? []),
      ...(mode
        ? [
            {
              id: "fixture",
              label: "Caller",
              command: process.execPath,
              args: [resolve("test/fixtures/acp/agent.mjs"), mode],
              env: { ACP_TEST_MCP_SERVERS: descriptors },
            },
          ]
        : []),
    ],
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
  return { app, rpc, descriptors }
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

it("the MCP caller is bound to the active ACP turn and can create, retry and follow up with a native session or another ACP engine", async () => {
  const sampled: ModelRequest[] = []
  const { app, rpc, descriptors } = await openEngine({
    mode: "config-bypass",
    providers: {
      provider: "openai",
      model: "gpt-6-sol",
      acpEngines: [reviewer],
      stream: async function* (request) {
        sampled.push(request)
        yield {
          type: "response",
          response: {
            stopReason: ModelStopReason.EndTurn,
            content: [{ type: "text", text: `review ${sampled.length}` }],
          },
        }
      },
    },
  })
  const {
    session: { id: sessionId },
  } = await rpc.request("engineSession/create", {
    engineId: "fixture",
  })
  const servers: AcpMcpServer[] = JSON.parse(
    await readFile(descriptors, "utf8"),
  )
  const entry = servers.find(({ name }) => name === "yakitori")
  if (!entry || "type" in entry) throw new Error("Missing session relay")
  const client = new Client({ name: "caller", version: "1" })
  onTestFinished(() => client.close())
  await client.connect(
    new StdioClientTransport({
      command: entry.command,
      args: [...entry.args],
      env: Object.fromEntries(
        entry.env.map(({ name, value }) => [name, value]),
      ),
      stderr: "ignore",
    }),
  )
  async function start() {
    const result = await rpc.request("engineSession/send", {
      sessionId,
      requestId: crypto.randomUUID(),
      text: "cancel",
    })
    if (result.status !== "accepted") throw new Error("Expected active turn")
    return { sessionId, turnId: result.turnId }
  }
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args })
    if (result.isError) throw new Error(JSON.stringify(result.content))
    const first = Array.isArray(result.content) ? result.content[0] : undefined
    return JSON.parse(first.text)
  }
  const { tools } = await client.listTools()
  expect(
    tools
      .map(({ name, annotations }) => [name, annotations?.readOnlyHint])
      .sort(),
  ).toEqual([
    ["create_thread", false],
    ["list_models", true],
    ["list_threads", true],
    ["read_thread", true],
    ["send_message_to_thread", false],
    ["wait_threads", true],
  ])
  await expect(call("list_models", {})).rejects.toThrow("foreground")
  const turn = await start()
  const denied = call("create_thread", task)
  const pending = async () =>
    projectEngineSession(await rpc.request("engineSession/read", { sessionId }))
      .permissions[0]
  await expect
    .poll(pending)
    .toMatchObject({ turnId: turn.turnId, background: false })
  const permission = await pending()
  if (!permission) throw new Error("Missing host permission")
  await rpc.request("engineSession/respondPermission", {
    ...turn,
    requestId: permission.requestId,
    optionId: "reject_once",
  })
  await expect(denied).rejects.toThrow("not approved")
  const stop = new AbortController()
  const reading = client.callTool({ name: "list_threads" }, undefined, {
    signal: stop.signal,
  })
  await expect.poll(pending).toMatchObject({ turnId: turn.turnId })
  stop.abort()
  await expect(reading).rejects.toThrow()
  await expect.poll(pending).toBeUndefined()
  await rpc.request("engineSession/cancel", turn)
  await expect
    .poll(
      async () =>
        (await rpc.request("engineSession/read", { sessionId })).session
          .activity?.activeTurnId,
    )
    .toBeUndefined()
  expect(
    await rpc.request("engineSession/configure", {
      sessionId,
      configId: "access",
      value: "full-access",
    }),
  ).toBe(true)
  const active = await start()
  try {
    const models = await call("list_models", { engine: "yakitori" })
    expect(models.engines[0].models).toContainEqual(
      expect.objectContaining({
        id: "openai/gpt-6-sol",
        efforts: expect.arrayContaining(["xhigh"]),
      }),
    )
    const external = await call("list_models", { engine: "reviewer" })
    expect(external.engines[0].models).toContainEqual(
      expect.objectContaining({ id: "slow", efforts: ["high", "max"] }),
    )
    const native = {
      ...task,
      engine: "yakitori",
      model: "openai/gpt-6-sol",
      reasoning_effort: "xhigh",
    }
    const created = await call("create_thread", native)
    const receipt = {
      thread_id: created.threadId,
      turn_id: created.turnId,
      request_id: created.requestId,
    }
    const result = await call("wait_threads", { requests: [receipt] })
    expect(result.results[0]).toMatchObject({
      status: "completed",
      consumed: true,
    })
    const answer = await call("read_thread", {
      thread_id: created.threadId,
      item_id: result.results[0].answerItemIds[0],
    })
    expect(answer.items[0].text).toContain("review 1")
    expect(await call("create_thread", native)).toMatchObject({
      threadId: created.threadId,
      turnId: created.turnId,
      delivery: "replayed",
    })
    await expect(call("create_thread", task)).rejects.toThrow(
      "request_conflict",
    )
    const follow = await call("send_message_to_thread", {
      thread_id: created.threadId,
      request_id: "more",
      message: "Check again",
    })
    expect(
      (
        await call("wait_threads", {
          requests: [
            { ...receipt, turn_id: follow.turnId, request_id: "more" },
          ],
        })
      ).results[0].status,
    ).toBe("completed")
    expect(sampled).toHaveLength(2)
    for (const request of sampled)
      expect(request.target).toMatchObject({
        model: "gpt-6-sol",
        effort: "xhigh",
      })
    expect(sampled[0]?.messages).toContainEqual(
      expect.objectContaining({
        role: "developer",
        context: expect.objectContaining({ sourceThreadId: sessionId }),
      }),
    )
    expect(
      (await app.threadStore.readThread(created.threadId))?.metadata
        .parentThreadId,
    ).toBeUndefined()
    await expect(
      call("create_thread", {
        ...task,
        request_id: "bad",
        reasoning_effort: "low",
      }),
    ).rejects.toThrow("thought_level")
    const other = await call("create_thread", {
      ...task,
      request_id: "external",
    })
    expect(other.threadId).not.toBe(created.threadId)
    const list = await call("list_threads", { search_term: task.title })
    expect(
      list.threads
        .map((thread: { threadId: string }) => thread.threadId)
        .sort(),
    ).toEqual([created.threadId, other.threadId].sort())
  } finally {
    await rpc.request("engineSession/cancel", active)
  }
})
