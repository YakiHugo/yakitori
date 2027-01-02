import { once } from "node:events"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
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
  const configPath = join(rootDir, "config.toml")
  const descriptors = join(rootDir, "servers.json")
  onTestFinished(() => rm(rootDir, { recursive: true, force: true }))
  const app = await createYakitoriApplication({
    rootDir,
    workspace: rootDir,
    userConfigPath: configPath,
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
  return { app, rpc, descriptors, rootDir, configPath }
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

it("isolates managed workers, defers notices until idle and recovers an unfinished receipt without rerunning work", async () => {
  const rootDir = await mkdtemp(join(tmpdir(), "yakitori-tasks-"))
  onTestFinished(() => rm(rootDir, { recursive: true, force: true }))
  const workers = new Map(
    ["one", "two", "three"].map((name) => [
      name,
      Promise.withResolvers<void>(),
    ]),
  )
  const foreground = Promise.withResolvers<void>()
  const calls: { name: string; input: Record<string, string> }[] = []
  const results: string[] = []
  const started = new Set<string>()
  let recovered = false
  let replayed = false
  let hold = false
  const open = () =>
    createYakitoriApplication({
      rootDir,
      workspace: rootDir,
      userConfigPath: join(rootDir, "config.toml"),
      provider: "openai",
      model: "gpt-6-sol",
      stream: async function* (request) {
        const coordinator = request.system.some(
          ({ id }) => id === "mate-super-agent",
        )
        if (!coordinator) {
          if (recovered) replayed = true
          const input = JSON.stringify(request.messages)
          const match = [...workers].find(([name]) =>
            input.includes(`job-${name}`),
          )
          if (!match) throw new Error("Unexpected worker prompt")
          const [name, worker] = match
          started.add(name)
          request.signal?.addEventListener("abort", () => worker?.resolve(), {
            once: true,
          })
          await worker?.promise
          if (request.signal?.aborted) return
        } else {
          const last = request.messages.at(-1)
          if (last?.role === "tool") results.push(toolContentText(last.content))
          const call = calls.shift()
          if (call) {
            yield {
              type: "response",
              response: {
                stopReason: ModelStopReason.ToolUse,
                content: [
                  {
                    type: "tool_call",
                    id: `action_${results.length}`,
                    ...call,
                  },
                ],
              },
            }
            return
          }
          if (hold) await foreground.promise
        }
        yield {
          type: "response",
          response: {
            stopReason: ModelStopReason.EndTurn,
            content: [{ type: "text", text: "done" }],
          },
        }
      },
    })
  let app = await open()
  onTestFinished(async () => {
    foreground.resolve()
    for (const worker of workers.values()) worker.resolve()
    await app.close()
  })
  const create = async () => {
    const created = await app.handlers.createSession()
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    expect(
      await app.handlers.mateMode({ sessionId, mode: "super_agent" }),
    ).toMatchObject({ ok: true })
    return sessionId
  }
  const owner = await create()
  const ask = async (requestId: string, sessionId = owner) => {
    const result = await app.handlers.admitInput({
      sessionId,
      requestId,
      content: inputFixture([{ type: "text", text: requestId }]),
    })
    if (!result.ok) throw new Error(result.error.message)
  }
  const idle = (id: string) =>
    expect
      .poll(() => app.threadManager.getThread(id)?.activeTurnId)
      .toBeUndefined()
  const notices = async () =>
    (await app.threadStore.readThread(owner))?.rollout.flatMap(({ item }) =>
      item.type === "agent_message" ? [item.messageId] : [],
    )
  for (const request_id of ["one", "two"])
    calls.push({
      name: "create_thread",
      input: {
        engine: "yakitori",
        model: "openai/gpt-6-sol",
        message: `job-${request_id}`,
        request_id,
      },
    })
  await ask("delegate")
  await idle(owner)
  expect(results.map((text) => JSON.parse(text))).toMatchObject([
    { taskId: "T1" },
    { taskId: "T2" },
  ])
  await expect.poll(() => started.size).toBe(2)
  expect((await app.handlers.mates?.list())?.conversations).toMatchObject([
    { sessionId: owner, running: 2 },
  ])
  const first = JSON.parse(results[0] ?? "{}")
  const second = JSON.parse(results[1] ?? "{}")
  const other = await create()
  expect((await app.handlers.mates?.page(other, undefined))?.tasks).toEqual([])
  const stop = { name: "manage_task", input: { action: "stop", task_id: "T2" } }
  calls.push(stop)
  await ask("wrong-owner", other)
  await idle(other)
  expect(results.at(-1)).toContain("unknown_task")
  calls.push({
    name: "send_message_to_thread",
    input: { thread_id: second.threadId, message: "unrelated" },
  })
  await ask("foreign-worker", other)
  await idle(other)
  expect(results.at(-1)).toContain("not_idle")
  expect(app.threadManager.getThread(second.threadId)?.activeTurnId).toBe(
    second.turnId,
  )

  hold = true
  calls.push({
    name: "send_message_to_thread",
    input: { thread_id: first.threadId, message: "read only" },
  })
  await ask("supplement")
  await expect.poll(() => results.length).toBe(5)
  expect(JSON.parse(results.at(-1) ?? "{}")).toMatchObject({
    turnId: first.turnId,
    delivery: "steered",
  })
  workers.get("one")?.resolve()
  await idle(first.threadId)
  expect(await notices()).toEqual([])
  await expect
    .poll(
      async () =>
        (await app.handlers.mates?.list())?.conversations.find(
          (chat) => chat.sessionId === owner,
        )?.running,
    )
    .toBe(1)
  foreground.resolve()
  await idle(owner)
  await expect.poll(notices).toHaveLength(1)
  calls.push({
    name: "send_message_to_thread",
    input: { thread_id: first.threadId, message: "late supplement" },
  })
  await ask("late")
  await idle(owner)
  expect(results.at(-1)).toContain("task_finished")
  expect(
    app.threadManager.getThread(first.threadId)?.activeTurnId,
  ).toBeUndefined()
  calls.push(stop)
  await ask("stop-second")
  await idle(owner)
  expect(JSON.parse(results.at(-1) ?? "{}")).toMatchObject({
    status: "requested",
  })
  await idle(second.threadId)
  await expect.poll(notices).toHaveLength(2)
  const accept = {
    name: "manage_task",
    input: { action: "accept", task_id: "T1" },
  }
  calls.push(accept)
  await ask("unread")
  await idle(owner)
  expect(results.at(-1)).toContain("unread_answer")
  calls.push(
    {
      name: "read_thread",
      input: { thread_id: first.threadId, turn_id: first.turnId },
    },
    accept,
  )
  await ask("review")
  await idle(owner)
  expect(JSON.parse(results.at(-1) ?? "{}")).toMatchObject({
    taskId: "T1",
    accepted: true,
  })
  expect(
    (await app.handlers.mates?.page(owner, undefined))?.tasks,
  ).toMatchObject([
    { taskId: "T2", threadId: second.threadId, accepted: false },
    {
      taskId: "T1",
      threadId: first.threadId,
      accepted: true,
      status: "completed",
    },
  ])
  calls.push({
    name: "create_thread",
    input: {
      engine: "yakitori",
      model: "openai/gpt-6-sol",
      message: "job-three",
      request_id: "three",
    },
  })
  await ask("third")
  await idle(owner)
  await expect.poll(() => started.size).toBe(3)
  await app.close()
  recovered = true
  app = await open()
  await expect.poll(notices).toHaveLength(3)
  calls.push({ name: "manage_task", input: { action: "list" } })
  await ask("history")
  await idle(owner)
  expect(JSON.parse(results.at(-1) ?? "{}").tasks).toMatchObject([
    { taskId: "T3", status: "interrupted" },
    { taskId: "T2", status: "interrupted" },
    { taskId: "T1", status: "completed", accepted: true },
  ])
  expect(new Set(await notices()).size).toBe(3)
  expect(replayed).toBe(false)
})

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
  await expect(
    rpc.request("session/mateMode", { sessionId, mode: "super_agent" }),
  ).rejects.toThrow("unavailable")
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
        defaultEffort: "medium",
      }),
    )
    const external = await call("list_models", { engine: "reviewer" })
    expect(external.engines[0].models).toContainEqual(
      expect.objectContaining({
        id: "slow",
        efforts: ["high", "max"],
        defaultEffort: "high",
      }),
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

it("applies user and trusted project thread_defaults to list_models and create_thread while allowing explicit overrides", async () => {
  const sampled: ModelRequest[] = []
  const { rpc, descriptors, rootDir, configPath } = await openEngine({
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
            content: [
              { type: "text", text: `effort ${request.target.effort}` },
            ],
          },
        }
      },
    },
  })
  await writeFile(
    configPath,
    [
      `[projects."${rootDir}"]`,
      'trust_level = "trusted"',
      '[thread_defaults.yakitori."openai/gpt-6-sol"]',
      'reasoning_effort = "high"',
      "[thread_defaults.reviewer.slow]",
      'reasoning_effort = "max"',
      "",
    ].join("\n"),
  )
  await mkdir(join(rootDir, ".yakitori"), { recursive: true })
  const projectConfig = join(rootDir, ".yakitori", "config.toml")
  await writeFile(
    projectConfig,
    [
      '[thread_defaults.yakitori."openai/gpt-6-sol"]',
      'reasoning_effort = "xhigh"',
      "",
    ].join("\n"),
  )
  const {
    session: { id: sessionId },
  } = await rpc.request("engineSession/create", {
    engineId: "fixture",
  })
  expect(
    await rpc.request("engineSession/configure", {
      sessionId,
      configId: "access",
      value: "full-access",
    }),
  ).toBe(true)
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
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args })
    if (result.isError) throw new Error(JSON.stringify(result.content))
    const first = Array.isArray(result.content) ? result.content[0] : undefined
    return JSON.parse(first.text)
  }
  const send = await rpc.request("engineSession/send", {
    sessionId,
    requestId: crypto.randomUUID(),
    text: "cancel",
  })
  if (send.status !== "accepted") throw new Error("Expected active turn")
  const active = { sessionId, turnId: send.turnId }
  try {
    const nativeModels = await call("list_models", { engine: "yakitori" })
    expect(nativeModels.engines[0].models).toContainEqual(
      expect.objectContaining({
        id: "openai/gpt-6-sol",
        defaultEffort: "xhigh",
      }),
    )
    const externalModels = await call("list_models", { engine: "reviewer" })
    expect(externalModels.engines[0].models).toContainEqual(
      expect.objectContaining({
        id: "slow",
        efforts: ["high", "max"],
        defaultEffort: "max",
      }),
    )

    // Omitting reasoning_effort uses the project-configured default for native.
    const nativeDefault = await call("create_thread", {
      engine: "yakitori",
      model: "openai/gpt-6-sol",
      message: "Check with project default",
      request_id: "default-native",
    })
    expect(nativeDefault.reasoningEffort).toBe("xhigh")
    expect(
      (
        await call("wait_threads", {
          requests: [
            {
              thread_id: nativeDefault.threadId,
              turn_id: nativeDefault.turnId,
              request_id: nativeDefault.requestId,
            },
          ],
        })
      ).results[0].status,
    ).toBe("completed")
    expect(sampled.at(-1)?.target).toMatchObject({
      model: "gpt-6-sol",
      effort: "xhigh",
    })

    // Omitting reasoning_effort uses the global default for the ACP engine.
    const externalDefault = await call("create_thread", {
      engine: "reviewer",
      model: "slow",
      message: "Check with global default",
      request_id: "default-external",
    })
    expect(externalDefault.reasoningEffort).toBe("max")
    const externalWait = await call("wait_threads", {
      requests: [
        {
          thread_id: externalDefault.threadId,
          turn_id: externalDefault.turnId,
          request_id: externalDefault.requestId,
        },
      ],
    })
    const externalAnswer = await call("read_thread", {
      thread_id: externalDefault.threadId,
      item_id: externalWait.results[0].answerItemIds[0],
    })
    expect(externalAnswer.items[0].text).toContain("Answered by slow/max")

    // Explicit reasoning_effort overrides the configured default.
    const nativeOverride = await call("create_thread", {
      engine: "yakitori",
      model: "openai/gpt-6-sol",
      reasoning_effort: "low",
      message: "Check with explicit override",
      request_id: "override-native",
    })
    expect(nativeOverride.reasoningEffort).toBe("low")
    await call("wait_threads", {
      requests: [
        {
          thread_id: nativeOverride.threadId,
          turn_id: nativeOverride.turnId,
          request_id: nativeOverride.requestId,
        },
      ],
    })
    expect(sampled.at(-1)?.target).toMatchObject({
      model: "gpt-6-sol",
      effort: "low",
    })

    // Invalid configured default fails explicitly instead of falling back silently.
    await writeFile(
      projectConfig,
      [
        '[thread_defaults.yakitori."openai/gpt-6-sol"]',
        'reasoning_effort = "bogus"',
        "",
      ].join("\n"),
    )
    await expect(
      call("create_thread", {
        engine: "yakitori",
        model: "openai/gpt-6-sol",
        message: "Should reject invalid configured default",
        request_id: "invalid-default",
      }),
    ).rejects.toThrow("unsupported_selection")
  } finally {
    await rpc.request("engineSession/cancel", active)
  }
})

it("inherits approval intent across MCP create_thread, caches it per project, and steps down without escalating", async () => {
  const modeOnly = {
    id: "mode-only",
    label: "Mode only",
    command: process.execPath,
    args: [resolve("test/fixtures/acp/agent.mjs"), "config-bypass"],
    env: {
      ACP_TEST_INCLUDE_MODEL: "1",
      ACP_TEST_INITIAL_ACCESS_MODE: "full-access",
    },
  }
  const { app, rpc, descriptors, rootDir } = await openEngine({
    mode: "agy-permissions",
    providers: {
      acpEngines: [modeOnly],
      stream: async function* (request) {
        const last = request.messages.at(-1)
        const called = last?.role === "tool"
        yield {
          type: "response",
          response: called
            ? {
                stopReason: ModelStopReason.EndTurn,
                content: [{ type: "text", text: "done" }],
              }
            : {
                stopReason: ModelStopReason.ToolUse,
                content: [
                  {
                    type: "tool_call",
                    id: "native_create_agy",
                    name: "create_thread",
                    input: {
                      engine: "fixture",
                      model: "fixture-model",
                      message: "Check with project cache",
                      request_id: "from-native",
                    },
                  },
                ],
              },
        }
      },
    },
  })
  const project = await rpc.request("project/create", {
    name: "Approval test",
    roots: [rootDir],
  })
  const projectId = project.project.id
  const {
    session: { id: bypassSourceId },
  } = await rpc.request("engineSession/create", {
    engineId: "fixture",
    projectId,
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
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args })
    if (result.isError) throw new Error(JSON.stringify(result.content))
    const first = Array.isArray(result.content) ? result.content[0] : undefined
    return JSON.parse(first.text)
  }

  // Inherit host-side yakitori:bypass into a new agy session.
  expect(
    await rpc.request("engineSession/configure", {
      sessionId: bypassSourceId,
      configId: "mode",
      value: "yakitori:bypass",
    }),
  ).toBe(true)
  const sendBypass = await rpc.request("engineSession/send", {
    sessionId: bypassSourceId,
    requestId: crypto.randomUUID(),
    text: "cancel",
  })
  if (sendBypass.status !== "accepted") throw new Error("Expected active turn")
  try {
    const childBypass = await call("create_thread", {
      engine: "fixture",
      model: "fixture-model",
      message: "Inspect bypass child",
      request_id: "child-bypass",
    })
    const snapshot = await rpc.request("engineSession/read", {
      sessionId: childBypass.threadId,
    })
    expect(snapshot.session.selectedPermissionMode).toBe("yakitori:bypass")
  } finally {
    await rpc.request("engineSession/cancel", {
      sessionId: bypassSourceId,
      turnId: sendBypass.turnId,
    })
  }
  await expect
    .poll(
      async () =>
        (await rpc.request("engineSession/read", { sessionId: bypassSourceId }))
          .session.activity?.activeTurnId,
    )
    .toBeUndefined()

  // Switching the source session to accept-edits updates the project cache,
  // propagates accept-edits to same-engine children, and steps down to default
  // (never up to full-access) on a target that only offers [default, full-access].
  expect(
    await rpc.request("engineSession/configure", {
      sessionId: bypassSourceId,
      configId: "mode",
      value: "accept-edits",
    }),
  ).toBe(true)
  const sendAccept = await rpc.request("engineSession/send", {
    sessionId: bypassSourceId,
    requestId: crypto.randomUUID(),
    text: "cancel",
  })
  if (sendAccept.status !== "accepted") throw new Error("Expected active turn")
  const approveNext = async (turnId: string) => {
    const pending = async () =>
      projectEngineSession(
        await rpc.request("engineSession/read", { sessionId: bypassSourceId }),
      ).permissions[0]
    await expect.poll(pending).toMatchObject({ turnId })
    const permission = await pending()
    if (!permission) throw new Error("Missing approval request")
    await rpc.request("engineSession/respondPermission", {
      sessionId: bypassSourceId,
      turnId,
      requestId: permission.requestId,
      optionId: "allow_once",
    })
  }
  try {
    const samePending = call("create_thread", {
      engine: "fixture",
      model: "fixture-model",
      message: "Inspect accept-edits child",
      request_id: "child-accept",
    })
    await approveNext(sendAccept.turnId)
    const childAccept = await samePending
    expect(
      (
        await rpc.request("engineSession/read", {
          sessionId: childAccept.threadId,
        })
      ).session.selectedPermissionMode,
    ).toBe("accept-edits")

    const steppedPending = call("create_thread", {
      engine: "mode-only",
      model: "fixture-model",
      message: "Inspect stepped-down child",
      request_id: "child-stepped",
    })
    await approveNext(sendAccept.turnId)
    const childStepped = await steppedPending
    const steppedView = projectEngineSession(
      await rpc.request("engineSession/read", {
        sessionId: childStepped.threadId,
      }),
    )
    expect(
      steppedView.chrome.controls.find((control) => control.id === "access")
        ?.value,
    ).toBe("default")
  } finally {
    await rpc.request("engineSession/cancel", {
      sessionId: bypassSourceId,
      turnId: sendAccept.turnId,
    })
  }

  // A native session in the same project reuses the cached accept-edits intent
  // (without overwriting it during the step-down above or escalating to bypass).
  const nativeCreated = await app.handlers.createSession({
    projectId,
    workingDirectory: rootDir,
  })
  if (!nativeCreated.ok) throw new Error(nativeCreated.error.message)
  const nativeId = nativeCreated.value.session.id
  const admitted = await app.handlers.admitInput({
    sessionId: nativeId,
    requestId: "native-start",
    content: inputFixture([{ type: "text", text: "delegate" }]),
  })
  expect(admitted.ok).toBe(true)
  await expect
    .poll(() => app.threadManager.getThread(nativeId)?.snapshot().activeTurnId)
    .toBeUndefined()
  const workbench = await app.handlers.listWorkbench()
  if (!workbench.ok) throw new Error(workbench.error.message)
  const fixtureSessions = workbench.value.sessions.filter(
    (session) =>
      "engineId" in session &&
      session.engineId === "fixture" &&
      session.id !== bypassSourceId,
  )
  const fixtureModes = await Promise.all(
    fixtureSessions.map(
      async (session) =>
        (await rpc.request("engineSession/read", { sessionId: session.id }))
          .session.selectedPermissionMode,
    ),
  )
  expect(fixtureModes.sort()).toEqual([
    "accept-edits",
    "accept-edits",
    "yakitori:bypass",
  ])
})
