import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { createServer, type Server as HttpServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { WebSocket } from "ws"
import packageJson from "../../package.json" with { type: "json" }
import { PersistContext } from "../../src/core/thread-store.ts"
import { createMateKernel } from "../../src/mates/mate-kernel.ts"
import { createSqliteMateStore } from "../../src/mates/sqlite-mate-store.ts"
import { BrowserControlError } from "../../src/protocol/desktop-browser.ts"
import type {
  SkillsSnapshot,
  SkillsSource,
} from "../../src/runtime/extensions/skills.ts"
import { createConfiguredModelsManager } from "../../src/runtime/models/configured-models-manager.ts"
import {
  type ModelRequest,
  ModelStopReason,
} from "../../src/runtime/models/model.ts"
import { listCatalogModels } from "../../src/runtime/models/model-catalog.ts"
import { createModelProvider } from "../../src/runtime/models/model-provider.ts"
import { toolContentText } from "../../src/runtime/models/model-tool-content.ts"
import { createChatCompletionsProvider } from "../../src/runtime/providers/chat-completions-provider.ts"
import codexRelease from "../../src/runtime/providers/codex-client-version.json" with {
  type: "json",
}
import {
  createYakitoriApplication,
  resolveWorkspaceDirectory,
  type YakitoriApplication,
} from "../../src/server/application.ts"
import type { ApplicationResult } from "../../src/server/application-result.ts"
import {
  ApiErrorCode,
  type ApiListAgentsResponse,
  type ApiListProvidersResponse,
  type ApiListSessionsResponse,
  type ApiReadSubscriptionResponse,
} from "../../src/server/protocol.ts"
import type { ProviderConfigurationResponse } from "../../src/server/provider-service.ts"
import { handleServerControlRequest } from "../../src/server/server-process.ts"
import type { ConfigurationSnapshot } from "../../src/server/user-config.ts"
import { pngImageBytes } from "../fixtures/images.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { pdfFixture } from "../runtime/tools/pdf-fixture.ts"
import { requireStoredAssetSource } from "../support/asset-source.ts"
import {
  createFauxProvider,
  readRequestAsset,
} from "../support/faux-provider.ts"
import { createRpcTestClient } from "../support/rpc-test-client.ts"
import { deferred } from "./rpc/testkit.ts"

async function listen(server: HttpServer): Promise<string> {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (address === null || typeof address === "string") {
    throw new Error("Expected HTTP server to listen on a TCP address.")
  }
  return `http://${address.address}:${address.port}`
}

// Minimal JSON-RPC client for the /rpc WebSocket channel: the REST routes
// these tests used are gone.
async function rpcRequest<T>(
  baseUrl: string,
  method: string,
  params: unknown,
): Promise<T> {
  const ws = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/rpc`)
  const call = (id: number, requestMethod: string, requestParams: unknown) =>
    new Promise<T>((resolve, reject) => {
      const onMessage = (data: WebSocket.RawData) => {
        const frame = JSON.parse(data.toString()) as {
          id?: number
          result?: unknown
          error?: { message: string }
        }
        if (frame.id !== id) return
        ws.off("message", onMessage)
        if (frame.error !== undefined) {
          reject(new Error(frame.error.message))
          return
        }
        resolve(frame.result as T)
      }
      ws.on("message", onMessage)
      ws.send(
        JSON.stringify({ id, method: requestMethod, params: requestParams }),
      )
    })
  try {
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve)
      ws.once("error", reject)
    })
    await call(1, "initialize", {
      clientInfo: { name: "application-test", version: "0.0.0" },
      capabilities: {},
    })
    return await call(2, method, params)
  } finally {
    // node:http counts the upgraded socket as an open connection, so the
    // caller's server.close() cannot finish until this close completes.
    await new Promise<void>((resolve) => {
      ws.once("close", resolve)
      ws.close()
    })
  }
}

function testApplicationOptions(input: {
  readonly rootDir: string
  readonly workspace: string
  readonly activeMateId?: string
}) {
  return {
    ...input,
    stream: createFauxProvider([]).stream,
    userConfigPath: join(input.rootDir, "config.toml"),
    modelDirectory: {
      listModels: async (provider: string) =>
        listCatalogModels(provider).map((model) => ({
          id: model.model,
          displayName: model.displayName ?? model.model,
          instructionProfileId: model.instructionProfileId,
          ...(model.efforts === undefined ? {} : { efforts: model.efforts }),
          ...(model.speeds === undefined ? {} : { speeds: model.speeds }),
        })),
    },
  }
}

describe("application composition", () => {
  // The packaged app exports provider env (YAKITORI_PROVIDER, KIMI_API_KEY, …)
  // into shells it spawns; these tests must see a clean slate.
  const touchedEnv = [
    "YAKITORI_PROVIDER",
    "YAKITORI_MODEL",
    "YAKITORI_FAUX_SCENARIO",
    "YAKITORI_APPROVAL_POLICY",
    "CODEX_HOME",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "OPENAI_BASE_URL",
    "ANTHROPIC_BASE_URL",
    "XAI_API_KEY",
    "KIMI_API_KEY",
    "GROK_CREDENTIALS",
  ] as const
  let savedEnv: Record<(typeof touchedEnv)[number], string | undefined>

  beforeEach(() => {
    savedEnv = Object.fromEntries(
      touchedEnv.map((key) => [key, process.env[key]]),
    ) as typeof savedEnv
    for (const key of touchedEnv) delete process.env[key]
    process.env.CODEX_HOME = join(tmpdir(), "yakitori-test-missing-codex-home")
    process.env.GROK_CREDENTIALS = join(tmpdir(), "missing-grok-auth.json")
  })

  afterEach(() => {
    for (const key of touchedEnv) {
      const value = savedEnv[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  it("runs a host-provided model plugin through the native agent and persists its result", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const requests: string[] = []
      const endpoint = createServer((request, response) => {
        requests.push(request.url ?? "")
        request.resume()
        response.writeHead(200, { "content-type": "text/event-stream" })
        response.end(
          `data: ${JSON.stringify({ id: "plugin_response", object: "chat.completion.chunk", created: 1, model: "plugin-model", choices: [{ index: 0, delta: { content: "Plugin finished" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        )
      })
      const baseURL = await listen(endpoint)
      let disposed = 0
      let application: YakitoriApplication | undefined
      try {
        application = await createYakitoriApplication({
          rootDir,
          workspace,
          userConfigPath: join(rootDir, "config.toml"),
          provider: "custom",
          model: "plugin-model",
          providerPlugins: [
            {
              id: "local-transport",
              createProviders: () => ({
                custom: createModelProvider({
                  info: {
                    id: "custom",
                    wireApi: "openai_chat_completions",
                    capabilities: {},
                    retry: { maxAttempts: 1 },
                  },
                  models: createConfiguredModelsManager({
                    provider: "custom",
                    models: [
                      { id: "plugin-model", contextWindowTokens: 64000 },
                    ],
                  }),
                  stream: createChatCompletionsProvider({
                    apiKey: "test",
                    baseURL,
                    model: "plugin-model",
                  }),
                  close() {
                    disposed++
                  },
                }),
              }),
            },
          ],
        })
        const created = await application.handlers.createSession({
          title: "Plugin inference",
        })
        expectOk(created)
        const sessionId = created.value.session.id
        expectOk(
          await application.handlers.admitInput({
            sessionId,
            requestId: "plugin_input",
            content: inputFixture([{ type: "text", text: "Run the plugin" }]),
          }),
        )
        await expect
          .poll(
            () => application?.threadManager.getThread(sessionId)?.agentStatus,
          )
          .toEqual({ completed: "Plugin finished" })
        expect(
          completedTurnCount(
            await application.threadStore.readThread(sessionId),
          ),
        ).toBe(1)
        expect(requests).toEqual(["/chat/completions"])
        expect(disposed).toBe(0)
        await application.close()
        await application.close()
        expect(disposed).toBe(1)
      } finally {
        await application?.close()
        await new Promise<void>((resolve) => endpoint.close(() => resolve()))
      }
    })
  })

  it("cleans up accepted and rejected provider plugins when startup cannot publish a duplicate route", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const closed: string[] = []
      await expect(
        createYakitoriApplication({
          rootDir,
          workspace,
          userConfigPath: join(rootDir, "config.toml"),
          providerPlugins: ["first", "second"].map((id) => ({
            id,
            createProviders: () => ({
              custom: createModelProvider({
                info: {
                  id: "custom",
                  wireApi: "unknown",
                  capabilities: {},
                },
                stream: async function* () {},
                close() {
                  closed.push(id)
                },
              }),
            }),
          })),
        }),
      ).rejects.toThrow("already registered by another source")
      expect(closed).toEqual(["second", "first"])
      const restarted = await createYakitoriApplication(
        testApplicationOptions({ rootDir, workspace }),
      )
      await restarted.close()
    })
  })

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reads the current configuration when an unrelated project root becomes inaccessible",
    async () => {
      await withApplicationRoot(async (rootDir, workspace) => {
        const blocked = join(rootDir, "blocked")
        const other = join(blocked, "other")
        await mkdir(other, { recursive: true })
        await writeFile(
          join(rootDir, "config.toml"),
          'instructions = "Current profile"\n',
        )
        const application = await createYakitoriApplication(
          testApplicationOptions({ rootDir, workspace }),
        )
        const server = application.createHttpServer()
        try {
          await application.projectStore.createProject({
            name: "Unavailable project",
            roots: [other],
          })
          const baseUrl = await listen(server)
          await chmod(blocked, 0)
          const snapshot = await rpcRequest<ConfigurationSnapshot>(
            baseUrl,
            "config/read",
            { cwd: workspace },
          )
          expect(snapshot.configuration.baseInstructions).toBe(
            "Current profile",
          )
        } finally {
          await chmod(blocked, 0o700)
          await closeServer(server)
          await application.close()
        }
      })
    },
  )

  it("offers independent creation alongside the public model directory without enabling subagent overrides", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const provider = createFauxProvider([
        {
          assertRequest(request) {
            expect(request.tools.map(({ name }) => name)).toEqual(
              expect.arrayContaining(["list_models", "create_thread"]),
            )
          },
          content: [{ type: "text", text: "healthy model completed" }],
        },
      ])
      const application = await createYakitoriApplication({
        rootDir,
        workspace,
        provider: "openai",
        model: "gpt-6-sol",
        stream: provider.stream,
        modelDirectory: {
          async listModels() {
            return [
              {
                id: "gpt-6-sol",
                displayName: "Selected model",
                instructionProfileId: "default",
              },
            ]
          },
        },
      })
      try {
        const created = await application.handlers.createSession({
          title: "Published model choices",
        })
        expectOk(created)
        const sessionId = created.value.session.id
        expectOk(
          await application.handlers.admitInput({
            sessionId,
            requestId: "published-directory",
            content: inputFixture([{ type: "text", text: "work" }]),
          }),
        )
        await waitForThreadIdle(application, sessionId)
        expect(provider.callCount).toBe(1)
        expect(
          application.threadManager.getThread(sessionId)?.agentStatus,
        ).toEqual({ completed: "healthy model completed" })
      } finally {
        await application.close()
      }
    })
  })

  it.each([
    {
      provider: "openai",
      model: "gpt-6-sol",
      environmentKey: "OPENAI_API_KEY",
      endpoint: "https://api.openai.com/v1/responses",
    },
    {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      environmentKey: "ANTHROPIC_API_KEY",
      endpoint: "https://api.anthropic.com/v1/messages",
    },
  ] as const)("uses the declared $provider endpoint despite SDK endpoint environment variables", async (connection) => {
    await withApplicationRoot(async (rootDir, workspace) => {
      process.env.OPENAI_BASE_URL = "https://relay.example/openai"
      process.env.ANTHROPIC_BASE_URL = "https://relay.example/anthropic"
      process.env[connection.environmentKey] = "test-key"
      await writeFile(
        join(rootDir, "config.toml"),
        [
          `[model_providers.${connection.provider}]`,
          `name = "Endpoint account"`,
          `service = "${connection.provider}"`,
          `authentication = "environment"`,
          `env_key = "${connection.environmentKey}"`,
          `api_backend = "${connection.provider === "anthropic" ? "messages" : "responses"}"`,
          `base_url = "${connection.provider === "anthropic" ? "https://api.anthropic.com" : "https://api.openai.com/v1"}"`,
          `models = [{ id = "${connection.model}" }]`,
        ].join("\n"),
      )
      const requests: string[] = []
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (input) => {
          requests.push(input instanceof Request ? input.url : String(input))
          if (
            (input instanceof Request ? input.url : String(input)).endsWith(
              "/models",
            )
          )
            return Response.json({ data: [{ id: connection.model }] })
          const events =
            connection.provider === "anthropic"
              ? [
                  {
                    type: "message_start",
                    message: {
                      id: "message_endpoint",
                      type: "message",
                      role: "assistant",
                      model: connection.model,
                      content: [],
                      stop_reason: null,
                      stop_sequence: null,
                      usage: { input_tokens: 1, output_tokens: 0 },
                    },
                  },
                  {
                    type: "content_block_start",
                    index: 0,
                    content_block: { type: "text", text: "Endpoint verified" },
                  },
                  { type: "content_block_stop", index: 0 },
                  {
                    type: "message_delta",
                    delta: { stop_reason: "end_turn", stop_sequence: null },
                    usage: { output_tokens: 1 },
                  },
                  { type: "message_stop" },
                ]
              : [
                  {
                    type: "response.completed",
                    response: {
                      id: "response_endpoint",
                      status: "completed",
                      output: [
                        {
                          type: "message",
                          id: "message_endpoint",
                          role: "assistant",
                          status: "completed",
                          content: [
                            {
                              type: "output_text",
                              text: "Endpoint verified",
                              annotations: [],
                            },
                          ],
                        },
                      ],
                      usage: {
                        input_tokens: 1,
                        output_tokens: 1,
                        total_tokens: 2,
                      },
                    },
                  },
                ]
          return new Response(
            events
              .map(
                (event) =>
                  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
              )
              .join(""),
            { headers: { "content-type": "text/event-stream" } },
          )
        })
      let application: YakitoriApplication | undefined
      try {
        application = await createYakitoriApplication({
          rootDir,
          workspace,
          userConfigPath: join(rootDir, "config.toml"),
        })
        const created = await application.handlers.createSession({
          title: "Endpoint verification",
        })
        expectOk(created)
        const sessionId = created.value.session.id
        expectOk(
          await application.handlers.admitInput({
            sessionId,
            requestId: "request_endpoint",
            content: inputFixture([
              { type: "text" as const, text: "Verify the endpoint" },
            ]),
            modelSelection: {
              provider: connection.provider,
              model: connection.model,
            },
          }),
        )
        await expect
          .poll(
            () => application?.threadManager.getThread(sessionId)?.agentStatus,
          )
          .toEqual({ completed: "Endpoint verified" })
        expect(requests).toEqual([
          connection.endpoint.replace(/\/(responses|messages)$/, "/models"),
          connection.endpoint,
        ])
      } finally {
        await application?.close()
        fetchMock.mockRestore()
      }
    })
  })

  it("delivers goal changes through each listening HTTP server and keeps the remaining server subscribed after close", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const application = await createYakitoriApplication(
        testApplicationOptions({ rootDir, workspace }),
      )
      const first = application.createHttpServer()
      const second = application.createHttpServer()
      const [firstClient, secondClient] = await Promise.all([
        listen(first).then(createRpcTestClient),
        listen(second).then(createRpcTestClient),
      ])
      try {
        const created = await application.handlers.createSession()
        expectOk(created)
        const sessionId = created.value.session.id
        await firstClient.request("goal/set", {
          sessionId,
          objective: "First objective",
          status: "paused",
        })
        for (const client of [firstClient, secondClient]) {
          await vi.waitFor(() =>
            expect(
              client.frames
                .map((frame) => JSON.parse(frame))
                .filter((frame) => frame.method === "goal/changed"),
            ).toMatchObject([
              { params: { sessionId, goal: { objective: "First objective" } } },
            ]),
          )
        }
        secondClient.close()
        await closeServer(second)
        await firstClient.request("goal/set", {
          sessionId,
          objective: "Updated objective",
          status: "paused",
        })
        await vi.waitFor(() =>
          expect(
            firstClient.frames
              .map((frame) => JSON.parse(frame))
              .filter((frame) => frame.method === "goal/changed"),
          ).toMatchObject([
            { params: { goal: { objective: "First objective" } } },
            { params: { goal: { objective: "Updated objective" } } },
          ]),
        )
      } finally {
        for (const client of [firstClient, secondClient]) client.close()
        await Promise.all(
          [first, second].filter((server) => server.listening).map(closeServer),
        )
        await application.close()
      }
    })
  })

  it("broadcasts successful background completions without replaying them to later subscribers", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const application = await createYakitoriApplication({
        ...testApplicationOptions({ rootDir, workspace }),
        stream: createFauxProvider([
          { content: [{ type: "text", text: "Task finished" }] },
        ]).stream,
      })
      const server = application.createHttpServer()
      const baseUrl = await listen(server)
      const socket = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/rpc`)
      const frames: {
        id?: number
        method?: string
        params?: unknown
        result?: unknown
      }[] = []
      socket.on("message", (data) => frames.push(JSON.parse(data.toString())))
      try {
        await new Promise<void>((resolve, reject) => {
          socket.once("open", resolve)
          socket.once("error", reject)
        })
        socket.send(
          JSON.stringify({
            id: 1,
            method: "initialize",
            params: {
              clientInfo: { name: "completion-test", version: "0.0.0" },
            },
          }),
        )
        await vi.waitFor(() =>
          expect(frames.find((frame) => frame.id === 1)).toHaveProperty(
            "result",
          ),
        )

        const created = await application.handlers.createSession({
          title: "Background task",
        })
        expectOk(created)
        const sessionId = created.value.session.id
        const input = {
          sessionId,
          requestId: "request_completion",
          content: inputFixture([
            { type: "text" as const, text: "Finish the task" },
          ]),
        }
        expectOk(await application.handlers.admitInput(input))
        await vi.waitFor(() => {
          expect(
            frames.filter((frame) => frame.method === "session/completed"),
          ).toEqual([
            {
              method: "session/completed",
              params: {
                sessionId,
                turnId: "request_completion",
                title: "Background task",
              },
            },
          ])
        })

        // The client never subscribed to this Session while the Turn ran.
        expect(frames.some((frame) => frame.method === "session/event")).toBe(
          false,
        )
        frames.length = 0
        socket.send(
          JSON.stringify({
            id: 2,
            method: "session/open",
            params: { sessionId },
          }),
        )
        await vi.waitFor(() =>
          expect(frames.find((frame) => frame.id === 2)).toHaveProperty(
            "result",
          ),
        )
        expect(
          frames.filter((frame) => frame.method === "session/event"),
        ).toHaveLength(0)
        expect(
          frames.filter((frame) => frame.method === "session/completed"),
        ).toEqual([])

        expectError(
          await application.handlers.admitInput(input),
          ApiErrorCode.Conflict,
        )
        await waitForThreadIdle(application, sessionId)
        expect(
          frames.filter((frame) => frame.method === "session/completed"),
        ).toEqual([])
      } finally {
        await new Promise<void>((resolve) => {
          socket.once("close", resolve)
          socket.close()
        })
        await closeServer(server)
        await application.close()
      }
    })
  })

  it("creates the workspace default project once across restarts", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const application = await createYakitoriApplication(
        testApplicationOptions({ rootDir, workspace }),
      )
      const firstPage = await application.projectStore.listProjects()
      expect(firstPage.projects).toHaveLength(1)
      expect(firstPage.projects[0]).toMatchObject({
        name: application.workspace.split("/").at(-1),
        roots: [application.workspace],
        position: 0,
      })
      await application.close()

      const restarted = await createYakitoriApplication(
        testApplicationOptions({ rootDir, workspace }),
      )
      try {
        const secondPage = await restarted.projectStore.listProjects()
        expect(secondPage.projects).toEqual(firstPage.projects)
      } finally {
        await restarted.close()
      }
    })
  })

  it("keeps an empty Session live until the first input commits its replayable history", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const options = testApplicationOptions({ rootDir, workspace })
      const application = await createYakitoriApplication(options)
      let emptyId = ""
      let committedId = ""
      try {
        const empty = await application.handlers.createSession()
        expectOk(empty)
        emptyId = empty.value.session.id
        const readEmpty = await application.handlers.readSession({
          sessionId: emptyId,
        })
        expectOk(readEmpty)
        const emptyTurns = await application.handlers.listCompletedTurns({
          sessionId: emptyId,
          view: "summary",
          limit: 10,
        })
        expectOk(emptyTurns)
        expect(emptyTurns.value).toMatchObject({
          rolloutId: emptyId,
          seq: 1,
          turns: [],
        })
        expect((await application.threadStore.listThreads()).threads).toEqual(
          [],
        )

        const created = await application.handlers.createSession()
        expectOk(created)
        committedId = created.value.session.id
        const admitted = await application.handlers.admitInput({
          sessionId: committedId,
          requestId: "request_first_commit",
          content: inputFixture([
            { type: "text" as const, text: "persist this prompt" },
          ]),
        })
        expectOk(admitted)
        // The admission is acknowledged at routing; the staged Session
        // materializes when the background recording lands.
        await vi.waitFor(async () => {
          expect(
            (await application.threadStore.listThreads()).threads.map(
              (thread) => thread.id,
            ),
          ).toEqual([committedId])
        })
        await vi.waitFor(async () => {
          const saved = await application.threadStore.readThread(committedId)
          expect(
            saved?.rollout
              .map((entry) => entry.item.type)
              .filter((type) =>
                ["session_meta", "turn_started", "response_item"].includes(
                  type,
                ),
              )
              .slice(0, 3),
          ).toEqual(["session_meta", "turn_started", "response_item"])
        })
      } finally {
        await application.close()
      }

      const reopened = await createYakitoriApplication(options)
      try {
        expect(await reopened.threadStore.readThread(emptyId)).toBeUndefined()
        const saved = await reopened.threadStore.readThread(committedId)
        expect(
          saved?.rollout.some((entry) => entry.item.type === "turn_started"),
        ).toBe(true)
      } finally {
        await reopened.close()
      }
    })
  })

  it("lists only the current root's agents over RPC with live and stored status", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const childMayFinish = deferred<void>()
      const options = testApplicationOptions({ rootDir, workspace })
      const application = await createYakitoriApplication({
        ...options,
        stream: async function* (request) {
          const isChild = request.messages.some(
            (message) =>
              message.role === "user" &&
              message.content.some(
                (block) =>
                  block.type === "text" && block.text === "inspect child",
              ),
          )
          if (isChild) await childMayFinish.promise
          const hasToolResult = request.messages.some(
            (message) => message.role === "tool",
          )
          yield {
            type: "response",
            response:
              isChild || hasToolResult
                ? {
                    stopReason: ModelStopReason.EndTurn,
                    content: [
                      {
                        type: "text",
                        text: isChild ? "child findings" : "parent finished",
                      },
                    ],
                  }
                : {
                    stopReason: ModelStopReason.ToolUse,
                    content: [
                      {
                        type: "tool_call",
                        id: "tool_spawn_listing",
                        name: "spawn_agent",
                        input: {
                          task_name: "survey",
                          message: "inspect child",
                        },
                      },
                    ],
                  },
          }
        },
      })
      const server = application.createHttpServer()
      const baseUrl = await listen(server)
      let rootThreadId = ""
      let childThreadId = ""
      try {
        const created = await application.handlers.createSession()
        expectOk(created)
        rootThreadId = created.value.session.id
        const other = await application.handlers.createSession()
        expectOk(other)
        const admitted = await application.handlers.admitInput({
          sessionId: rootThreadId,
          requestId: "request_agent_listing",
          content: inputFixture([{ type: "text" as const, text: "delegate" }]),
        })
        expectOk(admitted)
        await waitForThreadIdle(application, rootThreadId)

        await vi.waitFor(async () => {
          const listed = await rpcRequest<ApiListAgentsResponse>(
            baseUrl,
            "agent/list",
            { sessionId: rootThreadId },
          )
          expect(listed.agents).toEqual([
            {
              agentId: expect.any(String),
              taskName: "survey",
              path: "/root/survey",
              parentPath: "/root",
              status: "running",
            },
          ])
          childThreadId = listed.agents[0]?.agentId ?? ""
        })
        const listRoots = await rpcRequest<ApiListSessionsResponse>(
          baseUrl,
          "workbench/list",
          {},
        )
        expect(listRoots.sessions.map((session) => session.id)).toEqual([
          rootThreadId,
        ])
        expect(
          application.threadManager.getThread(other.value.session.id)?.status,
        ).toBe("idle")
        expect(
          await rpcRequest(baseUrl, "agent/list", {
            sessionId: other.value.session.id,
          }),
        ).toEqual({ agents: [] })
        expect(
          await rpcRequest(baseUrl, "agent/list", { sessionId: childThreadId }),
        ).toEqual(
          await rpcRequest(baseUrl, "agent/list", { sessionId: rootThreadId }),
        )
        await expect(
          rpcRequest(baseUrl, "agent/list", { sessionId: "" }),
        ).rejects.toThrow()
        await expect(
          rpcRequest(baseUrl, "agent/list", {
            sessionId: "session_00000000-0000-4000-8000-000000000000",
          }),
        ).rejects.toThrow("was not found")

        childMayFinish.resolve()
        await vi.waitFor(async () => {
          const listed = await rpcRequest<ApiListAgentsResponse>(
            baseUrl,
            "agent/list",
            { sessionId: rootThreadId },
          )
          expect(listed.agents[0]?.status).toEqual({
            completed: "child findings",
          })
        })
      } finally {
        childMayFinish.resolve()
        await new Promise<void>((resolve) => server.close(() => resolve()))
        await application.close()
      }

      const restarted = await createYakitoriApplication(options)
      try {
        const before = await restarted.threadStore.readThread(rootThreadId)
        const listed = await restarted.handlers.listAgents({
          sessionId: rootThreadId,
        })
        expectOk(listed)
        expect(listed.value.agents).toEqual([
          {
            agentId: childThreadId,
            taskName: "survey",
            path: "/root/survey",
            parentPath: "/root",
            status: { completed: "child findings" },
          },
        ])
        expect(restarted.threadManager.residentThreadCount).toBe(0)
        expect(await restarted.threadStore.readThread(rootThreadId)).toEqual(
          before,
        )
      } finally {
        await restarted.close()
      }
    })
  })

  it("streams a spawned child after subscribing without replacing the root subscription", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const childMayFinish = deferred<void>()
      const application = await createYakitoriApplication({
        ...testApplicationOptions({ rootDir, workspace }),
        stream: async function* (request) {
          const isChild = request.messages.some(
            (message) =>
              message.role === "user" &&
              message.content.some(
                (block) => block.type === "text" && block.text === "child task",
              ),
          )
          if (isChild) {
            yield { type: "delta", text: "child " }
            await childMayFinish.promise
            yield { type: "delta", text: "live answer" }
          }
          const hasToolResult = request.messages.some(
            (message) => message.role === "tool",
          )
          yield {
            type: "response",
            response:
              isChild || hasToolResult
                ? {
                    stopReason: ModelStopReason.EndTurn,
                    content: [
                      {
                        type: "text",
                        text: isChild ? "child live answer" : "root answer",
                      },
                    ],
                  }
                : {
                    stopReason: ModelStopReason.ToolUse,
                    content: [
                      {
                        type: "tool_call",
                        id: "tool_spawn_live",
                        name: "spawn_agent",
                        input: { task_name: "live", message: "child task" },
                      },
                    ],
                  },
          }
        },
      })
      const server = application.createHttpServer()
      const baseUrl = await listen(server)
      const socket = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/rpc`)
      const frames: {
        id?: number
        method?: string
        params?: unknown
        result?: unknown
      }[] = []
      socket.on("message", (data) => frames.push(JSON.parse(data.toString())))
      let nextId = 0
      const send = async (method: string, params: unknown) => {
        const id = ++nextId
        socket.send(JSON.stringify({ id, method, params }))
        await vi.waitFor(() =>
          expect(frames.find((frame) => frame.id === id)).toHaveProperty(
            "result",
          ),
        )
      }
      const subscribe = async (sessionId: string) => {
        await send("session/open", { sessionId })
      }
      try {
        await new Promise<void>((resolve, reject) => {
          socket.once("open", resolve)
          socket.once("error", reject)
        })
        await send("initialize", {
          clientInfo: { name: "child-stream-test", version: "0.0.0" },
        })
        const created = await application.handlers.createSession()
        expectOk(created)
        const rootSessionId = created.value.session.id
        await subscribe(rootSessionId)
        expectOk(
          await application.handlers.admitInput({
            sessionId: rootSessionId,
            requestId: "request_live_spawn",
            content: inputFixture([
              { type: "text" as const, text: "delegate" },
            ]),
          }),
        )
        await waitForThreadIdle(application, rootSessionId)
        const listed = await application.handlers.listAgents({
          sessionId: rootSessionId,
        })
        expectOk(listed)
        const childSessionId = listed.value.agents[0]?.agentId
        if (childSessionId === undefined)
          throw new Error("Child was not spawned.")
        await subscribe(childSessionId)
        frames.length = 0
        childMayFinish.resolve()
        await waitForThreadIdle(application, childSessionId)
        await vi.waitFor(() =>
          expect(frames).toContainEqual({
            method: "session/transient",
            params: expect.objectContaining({
              type: "turn.finished",
              sessionId: childSessionId,
              outcome: expect.objectContaining({ status: "completed" }),
            }),
          }),
        )
        expect(frames).toContainEqual({
          method: "session/event",
          params: expect.objectContaining({
            sessionId: childSessionId,
            event: expect.objectContaining({
              type: "item.completed",
              data: expect.objectContaining({
                item: expect.objectContaining({
                  type: "agent_message",
                  content: [{ type: "text", text: "child live answer" }],
                }),
              }),
            }),
          }),
        })
        expect(frames).toContainEqual({
          method: "session/transient",
          params: expect.objectContaining({
            sessionId: childSessionId,
            type: "assistant.delta",
            offset: 6,
            delta: "live answer",
          }),
        })

        expectOk(
          await application.handlers.admitInput({
            sessionId: rootSessionId,
            requestId: "request_root_still_subscribed",
            content: inputFixture([
              { type: "text" as const, text: "continue" },
            ]),
          }),
        )
        // Runtime completion follows the persistence flush. Wait for the actor,
        // then check transport delivery rather than timing the entire turn.
        await waitForThreadIdle(application, rootSessionId)
        await vi.waitFor(() =>
          expect(frames).toContainEqual({
            method: "session/transient",
            params: expect.objectContaining({
              type: "turn.finished",
              sessionId: rootSessionId,
              turnId: "request_root_still_subscribed",
              outcome: expect.objectContaining({ status: "completed" }),
            }),
          }),
        )
      } finally {
        childMayFinish.resolve()
        await new Promise<void>((resolve) => {
          socket.once("close", resolve)
          socket.close()
        })
        await closeServer(server)
        await application.close()
      }
    })
  })

  it("keeps a stored child subscription live when runtime followup installs and reinstalls its actor", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const options = testApplicationOptions({ rootDir, workspace })
      const first = await createYakitoriApplication({
        ...options,
        stream: async function* (request) {
          const child = request.messages.some(
            (message) =>
              message.role === "user" &&
              message.content.some(
                (block) =>
                  block.type === "text" && block.text === "initial child",
              ),
          )
          yield {
            type: "response",
            response:
              child ||
              request.messages.some((message) => message.role === "tool")
                ? {
                    stopReason: ModelStopReason.EndTurn,
                    content: [{ type: "text", text: "initial result" }],
                  }
                : {
                    stopReason: ModelStopReason.ToolUse,
                    content: [
                      {
                        type: "tool_call",
                        id: "tool_spawn_observer",
                        name: "spawn_agent",
                        input: {
                          task_name: "observer",
                          message: "initial child",
                        },
                      },
                    ],
                  },
          }
        },
      })
      let rootSessionId = ""
      let childSessionId = ""
      try {
        const created = await first.handlers.createSession()
        expectOk(created)
        rootSessionId = created.value.session.id
        expectOk(
          await first.handlers.admitInput({
            sessionId: rootSessionId,
            requestId: "request_spawn_observer",
            content: inputFixture([
              { type: "text" as const, text: "delegate" },
            ]),
          }),
        )
        await waitForThreadIdle(first, rootSessionId)
        await vi.waitFor(async () => {
          const listed = await first.handlers.listAgents({
            sessionId: rootSessionId,
          })
          expectOk(listed)
          expect(listed.value.agents[0]?.status).toEqual({
            completed: "initial result",
          })
          childSessionId = listed.value.agents[0]?.agentId ?? ""
        }, 10_000)
      } finally {
        await first.close()
      }

      let mayFinish = deferred<void>()
      let needsFollowup = true
      let turn = 1
      const restarted = await createYakitoriApplication({
        ...options,
        stream: async function* (request) {
          const child = request.messages.some(
            (message) =>
              message.role === "user" &&
              message.content.some(
                (block) =>
                  block.type === "text" &&
                  block.text ===
                    '<inter_agent_message from="/root" type="new_task">\nresume child\n</inter_agent_message>',
              ),
          )
          if (child) {
            yield { type: "delta", text: `live followup ${turn}` }
            await mayFinish.promise
          }
          const followup = !child && needsFollowup
          if (followup) needsFollowup = false
          yield {
            type: "response",
            response: followup
              ? {
                  stopReason: ModelStopReason.ToolUse,
                  content: [
                    {
                      type: "tool_call",
                      id: `tool_followup_${turn}`,
                      name: "followup_task",
                      input: { target: "observer", message: "resume child" },
                    },
                  ],
                }
              : {
                  stopReason: ModelStopReason.EndTurn,
                  content: [
                    {
                      type: "text",
                      text: child ? `final followup ${turn}` : "root finished",
                    },
                  ],
                },
          }
        },
      })
      const server = restarted.createHttpServer()
      const baseUrl = await listen(server)
      const socket = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/rpc`)
      const frames: {
        id?: number
        method?: string
        params?: unknown
        result?: unknown
      }[] = []
      socket.on("message", (data) => frames.push(JSON.parse(data.toString())))
      try {
        await new Promise<void>((resolve, reject) => {
          socket.once("open", resolve)
          socket.once("error", reject)
        })
        socket.send(
          JSON.stringify({
            id: 1,
            method: "initialize",
            params: {
              clientInfo: { name: "resumed-child-test", version: "0.0.0" },
            },
          }),
        )
        await vi.waitFor(() =>
          expect(frames.find((frame) => frame.id === 1)).toHaveProperty(
            "result",
          ),
        )
        socket.send(
          JSON.stringify({
            id: 2,
            method: "session/open",
            params: { sessionId: childSessionId },
          }),
        )
        await vi.waitFor(() =>
          expect(frames.find((frame) => frame.id === 2)).toHaveProperty(
            "result",
          ),
        )
        expect(restarted.threadManager.residentThreadCount).toBe(0)

        for (turn = 1; turn <= 2; turn += 1) {
          frames.length = 0
          needsFollowup = true
          mayFinish = deferred<void>()
          expectOk(
            await restarted.handlers.admitInput({
              sessionId: rootSessionId,
              requestId: `request_resume_child_${turn}`,
              content: inputFixture([
                { type: "text" as const, text: "resume observer" },
              ]),
            }),
          )
          await expect
            .poll(() => frames)
            .toContainEqual({
              method: "session/transient",
              params: expect.objectContaining({
                sessionId: childSessionId,
                type: "assistant.delta",
                offset: 0,
                delta: `live followup ${turn}`,
              }),
            })
          mayFinish.resolve()
          await expect
            .poll(() => frames)
            .toContainEqual({
              method: "session/transient",
              params: expect.objectContaining({
                sessionId: childSessionId,
                type: "turn.finished",
                outcome: expect.objectContaining({ status: "completed" }),
              }),
            })
          expect(frames).toContainEqual({
            method: "session/event",
            params: expect.objectContaining({
              sessionId: childSessionId,
              event: expect.objectContaining({
                type: "item.completed",
                data: expect.objectContaining({
                  item: expect.objectContaining({
                    type: "agent_message",
                    content: [{ type: "text", text: `final followup ${turn}` }],
                  }),
                }),
              }),
            }),
          })
          await waitForThreadIdle(restarted, rootSessionId)
          expectOk(
            await restarted.handlers.closeSession({
              sessionId: childSessionId,
            }),
          )
          expect(
            restarted.threadManager.getThread(childSessionId),
          ).toBeUndefined()
        }
      } finally {
        mayFinish.resolve()
        await new Promise<void>((resolve) => {
          socket.once("close", resolve)
          socket.close()
        })
        await closeServer(server)
        await restarted.close()
      }
    })
  })

  it("exposes current collaboration by default and sends between independent Sessions without changing the recipient model", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      let targetId = ""
      let deliveredRequest: ModelRequest | undefined
      let sideRequest: ModelRequest | undefined
      const currentTools = [
        "create_thread",
        "list_models",
        "list_threads",
        "read_thread",
        "send_message_to_thread",
        "wait_threads",
      ]
      const application = await createYakitoriApplication({
        ...testApplicationOptions({ rootDir, workspace }),
        stream: async function* (request) {
          const externalMessage = request.messages.find(
            (message) =>
              message.role === "developer" &&
              message.context?.type === "thread_message",
          )
          if (externalMessage !== undefined) {
            deliveredRequest = request
            yield {
              type: "response",
              response: {
                stopReason: ModelStopReason.EndTurn,
                content: [{ type: "text", text: "external task handled" }],
              },
            }
            return
          }
          const text = request.messages
            .filter((message) => message.role === "user")
            .flatMap((message) => message.content)
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("\n")
          if (text.includes("side probe")) sideRequest = request
          const send =
            text.includes("send the request") &&
            !request.messages.some((message) => message.role === "tool")
          if (send)
            expect(request.tools.map(({ name }) => name)).toEqual(
              expect.arrayContaining(currentTools),
            )
          yield {
            type: "response",
            response: send
              ? {
                  stopReason: ModelStopReason.ToolUse,
                  content: [
                    {
                      type: "tool_call",
                      id: "tool_external_request",
                      name: "send_message_to_thread",
                      input: {
                        thread_id: targetId,
                        message: "inspect this independently",
                      },
                    },
                  ],
                }
              : {
                  stopReason: ModelStopReason.EndTurn,
                  content: [{ type: "text", text: "ready" }],
                },
          }
        },
      })
      try {
        const target = await application.handlers.createSession()
        expectOk(target)
        targetId = target.value.session.id
        expectOk(
          await application.handlers.admitInput({
            sessionId: targetId,
            requestId: "target_first_input",
            modelSelection: { provider: "faux", model: "recipient-model" },
            content: inputFixture([{ type: "text", text: "prepare target" }]),
          }),
        )
        await waitForThreadIdle(application, targetId)
        await application.threadManager.closeThread(targetId)

        const source = await application.handlers.createSession()
        expectOk(source)
        const sourceId = source.value.session.id
        expectOk(
          await application.handlers.admitInput({
            sessionId: sourceId,
            requestId: "source_first_input",
            modelSelection: { provider: "faux", model: "sender-model" },
            content: inputFixture([{ type: "text", text: "send the request" }]),
          }),
        )
        await waitForThreadIdle(application, sourceId)
        await vi.waitFor(() => {
          expect(
            application.threadManager.getThread(targetId)?.agentStatus,
          ).toEqual({ completed: "external task handled" })
        })
        expect(deliveredRequest?.target.model).toBe("recipient-model")
        expect(deliveredRequest?.messages).toContainEqual(
          expect.objectContaining({
            role: "developer",
            context: {
              type: "thread_message",
              sourceThreadId: sourceId,
              sourceRequestId: "tool_external_request",
            },
          }),
        )
        const stored = await application.threadStore.readThread(targetId)
        expect(stored?.metadata.conversationId).toBe(targetId)
        expect(stored?.metadata.parentThreadId).toBeUndefined()
        expect(stored?.metadata.metadata?.agent).toBeUndefined()

        const side = await application.handlers.forkSide({
          draftId: `session_${crypto.randomUUID()}`,
          sourceSessionId: targetId,
          anchor: { rolloutId: targetId, throughSeq: 0 },
        })
        expectOk(side)
        expectOk(
          await application.handlers.admitInput({
            sessionId: side.value.sessionId,
            requestId: "side_probe_input",
            content: inputFixture([{ type: "text", text: "side probe" }]),
          }),
        )
        await vi.waitFor(() => {
          expect(sideRequest).toBeDefined()
        })
        for (const name of [
          ...currentTools,
          "spawn_agent",
          "send_message",
          "configure_model_sources",
        ])
          expect(sideRequest?.tools.map((tool) => tool.name)).not.toContain(
            name,
          )
      } finally {
        await application.close()
      }
    })
  })

  it("reuses the original native creation and admission after restart and refuses nested creation on an agent turn", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const receipts: string[] = []
      const nested: string[] = []
      let sessionId = ""
      let delivered = 0
      for (const attempt of [1, 2]) {
        const app = await createYakitoriApplication({
          ...testApplicationOptions({ rootDir, workspace }),
          provider: "openai",
          model: "gpt-6-sol",
          stream: async function* (request) {
            const last = request.messages.at(-1)
            const recipient = request.messages.some(
              (message) =>
                message.role === "developer" &&
                message.context?.type === "thread_message",
            )
            if (last?.role === "tool") {
              const output = toolContentText(last.content)
              if (recipient) nested.push(output)
              else receipts.push(output)
              yield {
                type: "response",
                response: {
                  stopReason: ModelStopReason.EndTurn,
                  content: [{ type: "text", text: "done" }],
                },
              }
              return
            }
            if (recipient && ++delivered > 1)
              throw new Error("Unexpected extra delivery")
            yield {
              type: "response",
              response: {
                stopReason: ModelStopReason.ToolUse,
                content: [
                  {
                    type: "tool_call",
                    id: `create_${attempt}`,
                    name: "create_thread",
                    input: {
                      engine: "yakitori",
                      model: "openai/gpt-6-sol",
                      reasoning_effort: "high",
                      message: "Review the change",
                      request_id: "review-once",
                    },
                  },
                ],
              },
            }
          },
        })
        try {
          if (!sessionId) {
            const created = await app.handlers.createSession()
            expectOk(created)
            sessionId = created.value.session.id
          }
          expectOk(
            await app.handlers.admitInput({
              sessionId,
              requestId: `attempt_${attempt}`,
              content: inputFixture([
                { type: "text", text: "create or recover" },
              ]),
            }),
          )
          await waitForThreadIdle(app, sessionId)
          expect(receipts).toHaveLength(attempt)
          const target = JSON.parse(receipts[0] ?? "")
          expect(target).toMatchObject({ accepted: true, delivery: "started" })
          await waitForThreadIdle(app, target.threadId)
          expect(nested).toEqual([expect.stringContaining("invalid_source")])
          if (attempt === 2)
            expect(JSON.parse(receipts[1] ?? "")).toEqual({
              ...target,
              delivery: "replayed",
            })
        } finally {
          await app.close()
        }
      }
      expect(delivered).toBe(1)
    })
  })

  it("spawn_agent routes the selected model and effort across providers", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const configPath = join(rootDir, "config.toml")
      await writeFile(configPath, "[agents]\nexpose_model_overrides = true\n")
      const delegateInput = {
        message: "independent work",
        model: "beta/shared",
        reasoning_effort: "medium",
        task_name: "worker",
        fork_turns: "none",
      }
      const parent = createFauxProvider([
        {
          assertRequest(request) {
            const definition = request.tools.find(
              (tool) => tool.name === "spawn_agent",
            )
            expect(definition).toMatchObject({
              name: "spawn_agent",
              inputSchema: {
                properties: {
                  model: { enum: ["alpha/shared", "beta/shared"] },
                  reasoning_effort: { enum: ["high", "low", "medium"] },
                },
              },
            })
          },
          stopReason: ModelStopReason.ToolUse,
          content: [
            {
              type: "tool_call",
              id: "delegate",
              name: "spawn_agent",
              input: delegateInput,
            },
          ],
        },
        { content: [{ type: "text", text: "source finished" }] },
      ])
      const worker = createFauxProvider([
        { content: [{ type: "text", text: "worker result" }] },
      ])
      const application = await createYakitoriApplication({
        rootDir,
        workspace,
        userConfigPath: configPath,
        provider: "alpha",
        model: "shared",
        providerPlugins: [
          {
            id: "cross-provider",
            createProviders: () =>
              Object.fromEntries(
                (
                  [
                    ["alpha", parent],
                    ["beta", worker],
                  ] as const
                ).map(([id, faux]) => {
                  return [
                    id,
                    createModelProvider({
                      info: {
                        id,
                        wireApi: "openai_chat_completions",
                        capabilities: {},
                      },
                      models: createConfiguredModelsManager({
                        provider: id,
                        models: [
                          {
                            id: "shared",
                            efforts:
                              id === "alpha" ? ["high"] : ["low", "medium"],
                            defaultEffort: id === "alpha" ? "high" : "low",
                            contextWindowTokens:
                              id === "alpha" ? 1_000_000 : 128_000,
                            maxContextWindowTokens:
                              id === "alpha" ? 1_000_000 : 128_000,
                          },
                        ],
                      }),
                      stream: faux.stream,
                    }),
                  ]
                }),
              ),
          },
        ],
      })
      try {
        const created = await application.handlers.createSession({
          title: "Source task",
        })
        expectOk(created)
        const sourceId = created.value.session.id
        expectOk(
          await application.handlers.admitInput({
            sessionId: sourceId,
            requestId: "start",
            content: inputFixture([
              { type: "text", text: "source-only history" },
            ]),
          }),
        )
        await waitForThreadIdle(application, sourceId)
        const ids = await application.threadStore.listThreadIds()
        const childId = ids.find((id) => id !== sourceId)
        expect(childId).toBeDefined()
        if (childId === undefined) throw new Error("Expected delegated session")
        await waitForThreadIdle(application, childId)
        expect(worker.requests).toHaveLength(1)
        expect(worker.requests[0]?.target).toMatchObject({
          provider: "beta",
          model: "shared",
          effort: "medium",
        })
        expect(JSON.stringify(worker.requests[0]?.messages)).not.toContain(
          "source-only history",
        )
        const child = await application.threadStore.readThread(childId)
        expect(child?.metadata).toMatchObject({
          workingDirectory: await realpath(workspace),
          parentThreadId: sourceId,
        })
        const sessions = await application.handlers.listSessions()
        expectOk(sessions)
        expect(sessions.value.sessions.map((session) => session.id)).toContain(
          sourceId,
        )
        expect(
          sessions.value.sessions.some((session) => session.id === childId),
        ).toBe(false)
      } finally {
        await application.close()
      }
    })
  })

  it("refreshes spawn model exposure on the next sample and rejects a disabled in-flight override", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const configPath = join(rootDir, "config.toml")
      await writeFile(join(workspace, "sample.txt"), "sample")
      const sampledTools: ModelRequest["tools"][] = []
      let calls = 0
      const application = await createYakitoriApplication({
        rootDir,
        workspace,
        userConfigPath: configPath,
        provider: "custom",
        model: "parent",
        providerPlugins: [
          {
            id: "spawn-policy",
            createProviders: () => ({
              custom: createModelProvider({
                info: {
                  id: "custom",
                  wireApi: "openai_chat_completions",
                  capabilities: {},
                },
                models: createConfiguredModelsManager({
                  provider: "custom",
                  models: [
                    { id: "parent", efforts: ["high"], defaultEffort: "high" },
                    {
                      id: "worker",
                      efforts: ["low", "medium"],
                      defaultEffort: "low",
                    },
                    { id: "hidden", visible: false, efforts: ["high"] },
                  ],
                }),
                stream: async function* (request) {
                  calls++
                  sampledTools.push(request.tools)
                  if (calls === 1) {
                    await writeFile(
                      configPath,
                      "[agents]\nexpose_model_overrides = true\n",
                    )
                    yield {
                      type: "response",
                      response: {
                        stopReason: ModelStopReason.ToolUse,
                        content: [
                          {
                            type: "tool_call",
                            id: "refresh_exposure",
                            name: "read_file",
                            input: { path: "sample.txt" },
                          },
                        ],
                      },
                    }
                    return
                  }
                  if (calls === 2) {
                    // This request has already advertised overrides. A settings edit
                    // before its tool executes must still enforce the current policy.
                    await writeFile(
                      configPath,
                      "[agents]\nexpose_model_overrides = false\n",
                    )
                    yield {
                      type: "response",
                      response: {
                        stopReason: ModelStopReason.ToolUse,
                        content: [
                          {
                            type: "tool_call",
                            id: "stale_override",
                            name: "spawn_agent",
                            input: {
                              task_name: "worker",
                              message: "work",
                              model: "custom/worker",
                              reasoning_effort: "low",
                            },
                          },
                        ],
                      },
                    }
                    return
                  }
                  yield {
                    type: "response",
                    response: {
                      stopReason: ModelStopReason.EndTurn,
                      content: [{ type: "text", text: "finished" }],
                    },
                  }
                },
              }),
            }),
          },
        ],
      })
      try {
        const created = await application.handlers.createSession({
          title: "Spawn exposure",
        })
        expectOk(created)
        const sessionId = created.value.session.id
        expectOk(
          await application.handlers.admitInput({
            sessionId,
            requestId: "spawn_exposure",
            content: inputFixture([{ type: "text", text: "work" }]),
          }),
        )
        await waitForThreadIdle(application, sessionId)
        expect(calls).toBe(3)
        const spawnDefinitions = sampledTools.map((tools) =>
          tools.find((tool) => tool.name === "spawn_agent"),
        )
        expect(spawnDefinitions[0]?.inputSchema.properties).not.toHaveProperty(
          "model",
        )
        expect(spawnDefinitions[1]?.inputSchema.properties).toMatchObject({
          model: { enum: ["custom/parent", "custom/worker"] },
          reasoning_effort: { enum: ["high", "low", "medium"] },
        })
        expect(spawnDefinitions[1]?.description).toContain(
          "custom/worker (reasoning: low, medium; default: low)",
        )
        expect(spawnDefinitions[2]?.inputSchema.properties).not.toHaveProperty(
          "model",
        )
        expect(spawnDefinitions[2]?.inputSchema.properties).not.toHaveProperty(
          "reasoning_effort",
        )
        expect(await application.threadStore.listThreadIds()).toEqual([
          sessionId,
        ])
        const stored = await application.threadStore.readThread(sessionId)
        const failure = stored?.rollout.find(
          ({ item }) =>
            item.type === "item_completed" &&
            "toolCallId" in item.item &&
            item.item.toolCallId === "stale_override",
        )
        expect(failure?.item).toMatchObject({
          type: "item_completed",
          item: {
            error: {
              code: "invalid_tool_input",
              message:
                "Agent model overrides are disabled in runtime settings.",
            },
          },
        })
      } finally {
        await application.close()
      }
    })
  })

  it("forks the parent request prefix into a real child without granting root-only tools", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      let parentRequest: ModelRequest | undefined
      let childRequest: ModelRequest | undefined
      let notificationRequest: ModelRequest | undefined
      const application = await createYakitoriApplication({
        ...testApplicationOptions({ rootDir, workspace }),
        stream: async function* (request) {
          const lastTask = [...request.messages]
            .reverse()
            .find(
              (message) =>
                message.role === "user" && message.context === undefined,
            )
          const taskText =
            lastTask?.role === "user"
              ? lastTask.content
                  .filter((block) => block.type === "text")
                  .map((block) => block.text)
                  .join("")
              : ""
          if (
            request.messages.some(
              (message) =>
                message.role === "user" &&
                message.content.some(
                  (block) =>
                    block.type === "text" &&
                    block.text.includes("use child result"),
                ),
            )
          ) {
            notificationRequest = request
            yield {
              type: "response",
              response: {
                stopReason: ModelStopReason.EndTurn,
                content: [{ type: "text", text: "used child result" }],
              },
            }
            return
          }
          if (taskText === "inspect child") {
            childRequest = request
            yield {
              type: "response",
              response: {
                stopReason: ModelStopReason.EndTurn,
                content: [{ type: "text", text: "child findings" }],
              },
            }
            return
          }
          const hasToolResult = request.messages.some(
            (message) => message.role === "tool",
          )
          if (!hasToolResult) parentRequest = request
          yield {
            type: "response",
            response: hasToolResult
              ? {
                  stopReason: ModelStopReason.EndTurn,
                  content: [{ type: "text", text: "parent continues" }],
                }
              : {
                  stopReason: ModelStopReason.ToolUse,
                  content: [
                    {
                      type: "tool_call",
                      id: "tool_spawn_child",
                      name: "spawn_agent",
                      input: {
                        task_name: "survey",
                        fork_turns: "all",
                        message: "inspect child",
                      },
                    },
                  ],
                },
          }
        },
      })
      try {
        const created = await application.handlers.createSession()
        expectOk(created)
        const rootThreadId = created.value.session.id
        const admitted = await application.handlers.admitInput({
          sessionId: rootThreadId,
          requestId: "request_spawn_child",
          content: inputFixture([{ type: "text" as const, text: "delegate" }]),
        })
        expectOk(admitted)
        await waitForThreadIdle(application, rootThreadId)

        let childThreadId: string | undefined
        await vi.waitFor(async () => {
          const threadIds = await application.threadStore.listThreadIds()
          childThreadId = threadIds.find((id) => id !== rootThreadId)
          expect(childThreadId).toBeDefined()
          expect(
            application.threadManager.getThread(childThreadId ?? "")
              ?.agentStatus,
          ).toEqual({ completed: "child findings" })
        })
        expect(parentRequest?.messages.length).toBeGreaterThan(0)
        expect(
          childRequest?.messages.slice(0, parentRequest?.messages.length),
        ).toEqual(parentRequest?.messages)
        expect(childRequest?.cacheKey).toBe(rootThreadId)
        expect(parentRequest?.cacheKey).toBe(rootThreadId)
        expect(JSON.stringify(childRequest?.messages)).not.toContain(
          "tool_spawn_child",
        )
        const childTools = childRequest?.tools.map(({ name }) => name)
        expect(childTools).toContain("spawn_agent")
        for (const tool of [
          "request_user_input_async",
          "configure_model_sources",
          "create_thread",
        ]) {
          expect(childTools).not.toContain(tool)
        }
        const child = await application.threadStore.readThread(
          childThreadId ?? "",
        )
        expect(child?.metadata).toMatchObject({
          conversationId: rootThreadId,
          parentThreadId: rootThreadId,
          metadata: {
            agent: {
              kind: "subagent",
              rootThreadId,
              path: "/root/survey",
            },
          },
        })
        const root = await application.threadStore.readThread(rootThreadId)
        const toolResults = root?.rollout.flatMap((entry) =>
          entry.item.type === "response_item" &&
          entry.item.item.item.role === "tool"
            ? [toolContentText(entry.item.item.item.content)]
            : [],
        )
        expect(toolResults?.join("\n")).toContain("/root/survey")
        expect(toolResults?.join("\n")).not.toContain("agents_unavailable")

        await Promise.resolve()
        await Promise.resolve()
        const followup = await application.handlers.admitInput({
          sessionId: rootThreadId,
          requestId: "request_use_child_result",
          content: inputFixture([
            { type: "text" as const, text: "use child result" },
          ]),
        })
        expectOk(followup)
        await waitForThreadIdle(application, rootThreadId)
        expect(JSON.stringify(notificationRequest?.messages)).toContain(
          "<subagent_notification",
        )
        expect(JSON.stringify(notificationRequest?.messages)).toContain(
          "child findings",
        )
        const updatedRoot =
          await application.threadStore.readThread(rootThreadId)
        expect(
          updatedRoot?.rollout.some(
            (entry) =>
              entry.item.type === "agent_message" &&
              entry.item.item.item.role === "user" &&
              entry.item.item.item.content.some(
                (block) =>
                  block.type === "text" &&
                  block.text.includes("<subagent_notification"),
              ),
          ),
        ).toBe(true)
        const deleted = await application.handlers.deleteSession({
          sessionId: rootThreadId,
        })
        expectOk(deleted)
        await expect(application.threadStore.listThreadIds()).resolves.toEqual(
          [],
        )
        expect(
          application.threadManager.getThread(childThreadId ?? ""),
        ).toBeUndefined()
      } finally {
        await application.close()
      }
    })
  })

  it("restores open child identities before listing after restart", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const first = await createYakitoriApplication({
        ...testApplicationOptions({ rootDir, workspace }),
        stream: async function* (request) {
          const isChild = request.messages.some(
            (message) =>
              message.role === "user" &&
              message.content.some(
                (block) => block.type === "text" && block.text === "child task",
              ),
          )
          const hasToolResult = request.messages.some(
            (message) => message.role === "tool",
          )
          yield {
            type: "response",
            response: isChild
              ? {
                  stopReason: ModelStopReason.EndTurn,
                  content: [{ type: "text", text: "persisted result" }],
                }
              : hasToolResult
                ? {
                    stopReason: ModelStopReason.EndTurn,
                    content: [{ type: "text", text: "spawned" }],
                  }
                : {
                    stopReason: ModelStopReason.ToolUse,
                    content: [
                      {
                        type: "tool_call",
                        id: "tool_spawn_persisted",
                        name: "spawn_agent",
                        input: {
                          task_name: "persisted",
                          message: "child task",
                        },
                      },
                    ],
                  },
          }
        },
      })
      const created = await first.handlers.createSession()
      expectOk(created)
      const rootThreadId = created.value.session.id
      const admitted = await first.handlers.admitInput({
        sessionId: rootThreadId,
        requestId: "request_spawn_persisted",
        content: inputFixture([
          { type: "text" as const, text: "spawn persistent child" },
        ]),
      })
      expectOk(admitted)
      await waitForThreadIdle(first, rootThreadId)
      let persistedChildId: string | undefined
      await vi.waitFor(async () => {
        const ids = await first.threadStore.listThreadIds()
        persistedChildId = ids.find((id) => id !== rootThreadId)
        expect(
          first.threadManager.getThread(persistedChildId ?? "")?.agentStatus,
        ).toEqual({ completed: "persisted result" })
      })
      await first.close()

      const resumed = await createYakitoriApplication({
        ...testApplicationOptions({ rootDir, workspace }),
        stream: async function* (request) {
          const toolResult = [...request.messages]
            .reverse()
            .find(
              (message) =>
                message.role === "tool" &&
                message.toolCallId === "tool_list_restored",
            )
          yield {
            type: "response",
            response:
              toolResult === undefined
                ? {
                    stopReason: ModelStopReason.ToolUse,
                    content: [
                      {
                        type: "tool_call",
                        id: "tool_list_restored",
                        name: "list_agents",
                        input: {},
                      },
                    ],
                  }
                : {
                    stopReason: ModelStopReason.EndTurn,
                    content: [{ type: "text", text: "listed" }],
                  },
          }
        },
      })
      try {
        expect(
          resumed.threadManager.getThread(persistedChildId ?? ""),
        ).toBeUndefined()
        const afterRestart = await resumed.handlers.admitInput({
          sessionId: rootThreadId,
          requestId: "request_list_restored",
          content: inputFixture([
            { type: "text" as const, text: "list children" },
          ]),
        })
        expectOk(afterRestart)
        await waitForThreadIdle(resumed, rootThreadId)
        const storedRoot = await resumed.threadStore.readThread(rootThreadId)
        const listResult =
          storedRoot?.rollout
            .flatMap((entry) =>
              entry.item.type === "response_item" &&
              entry.item.item.item.role === "tool" &&
              entry.item.item.item.toolCallId === "tool_list_restored"
                ? [toolContentText(entry.item.item.item.content)]
                : [],
            )
            .at(-1) ?? ""
        expect(listResult).toContain("/root/persisted")
        expect(listResult).toContain("persisted result")
        expect(
          resumed.threadManager.getThread(persistedChildId ?? ""),
        ).toBeUndefined()
      } finally {
        await resumed.close()
      }
    })
  })

  it("imports validated original PDFs through path and byte control commands", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const application = await createYakitoriApplication(
        testApplicationOptions({ rootDir, workspace }),
      )
      try {
        const bytes = pdfFixture(["original document"])
        const path = join(workspace, "source.pdf")
        await writeFile(path, bytes)
        const imported = await handleServerControlRequest(application, {
          type: "import_attachment_paths",
          requestId: "path_pdf",
          rolloutId: "draft_path_pdf",
          ownerId: "path_pdf",
          paths: [path],
        })
        expect(imported.ok).toBe(true)
        if (!imported.ok || imported.attachments?.[0] === undefined)
          throw new Error("Missing imported PDF")
        const attachment = imported.attachments[0]
        expect(attachment).toMatchObject({
          name: "source.pdf",
          mediaType: "application/pdf",
          sizeBytes: bytes.byteLength,
        })
        expect(attachment).not.toHaveProperty("data")
        expect(attachment).not.toHaveProperty("detail")
        await writeFile(path, "source changed")
        expect(await application.rolloutAssets.read(attachment.file)).toEqual(
          bytes,
        )
        const pasted = await handleServerControlRequest(application, {
          type: "import_attachment_bytes",
          requestId: "bytes_pdf",
          rolloutId: "draft_bytes_pdf",
          ownerId: "bytes_pdf",
          items: [{ name: "pasted.pdf", data: Uint8Array.from(bytes) }],
        })
        expect(pasted.ok).toBe(true)
        if (!pasted.ok || pasted.attachments?.[0] === undefined)
          throw new Error("Missing byte PDF")
        expect(
          await application.rolloutAssets.read(pasted.attachments[0].file),
        ).toEqual(bytes)
        const invalid = await handleServerControlRequest(application, {
          type: "import_attachment_bytes",
          requestId: "invalid_pdf",
          rolloutId: "draft_invalid_pdf",
          ownerId: "invalid_pdf",
          items: [
            { name: "invalid.pdf", data: Buffer.from("%PDF-1.4\ninvalid") },
          ],
        })
        expect(invalid.ok).toBe(false)
        expect(
          await handleServerControlRequest(application, {
            type: "discard_draft_attachments",
            requestId: "discard_pdf",
            attachments: [attachment],
          }),
        ).toEqual({ requestId: "discard_pdf", ok: true })
        await expect(
          application.rolloutAssets.read(attachment.file),
        ).rejects.toMatchObject({ code: "ENOENT" })
      } finally {
        await application.close()
      }
    })
  })

  it("stores admitted images beside the Session and hydrates model requests", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      let captured: ModelRequest | undefined
      const application = await createYakitoriApplication({
        ...testApplicationOptions({ rootDir, workspace }),
        stream: async function* (request) {
          captured = request
          yield {
            type: "response",
            response: {
              stopReason: ModelStopReason.EndTurn,
              content: [{ type: "text", text: "seen" }],
            },
          }
        },
      })
      const server = application.createHttpServer()
      try {
        const baseUrl = await listen(server)
        const created = await application.handlers.createSession({})
        expectOk(created)
        const sessionId = created.value.session.id
        await application.threadStore.persistThread(
          sessionId,
          PersistContext.TurnStart,
        )
        const imageBytes = pngImageBytes(128)
        const draftRolloutId = "draft_application_test"
        const attachments =
          await application.rolloutAssets.importAttachmentBytes(
            draftRolloutId,
            "draft_application_test",
            [{ name: "screen.png", data: imageBytes }],
          )
        const admitted = await application.handlers.admitInput({
          sessionId,
          requestId: "request_image",
          content: inputFixture([
            { type: "text" as const, text: "inspect" },
            ...attachments.map((image) => ({
              type: "image" as const,
              ...image,
            })),
          ]),
        })
        expectOk(admitted)
        if (!("inputId" in admitted.value))
          throw new Error("Expected idle input to start a Turn.")
        await waitForThreadIdle(application, sessionId)

        const history = await application.handlers.listCompletedTurns({
          sessionId,
          view: "summary",
          limit: 100,
        })
        expectOk(history)
        if (history.value.view !== "summary")
          throw new Error("Expected turn summaries")
        const admittedEvent = history.value.turns
          .flatMap((turn) => turn.events)
          .find((event) => event.type === "input.admitted")
        expect(admittedEvent).toMatchObject({
          data: {
            content: {
              text: "inspect[Image 1]",
              attachments: [
                {
                  detail: "high",
                  file: {
                    rolloutId: sessionId,
                    path: "attachments/requests/request_image/1.png",
                  },
                },
              ],
            },
          },
        })
        expect(JSON.stringify(admittedEvent)).not.toContain(
          imageBytes.toString("base64"),
        )
        expect(
          await readFile(
            join(
              application.sessionStoreRoot,
              "files",
              sessionId,
              "attachments",
              "requests",
              "request_image",
              "1.png",
            ),
          ),
        ).toEqual(imageBytes)
        await expect(
          readFile(
            join(
              application.sessionStoreRoot,
              "files",
              draftRolloutId,
              requireStoredAssetSource(attachments[0]?.file).path ?? "",
            ),
          ),
        ).rejects.toMatchObject({ code: "ENOENT" })
        expect(captured?.messages).toContainEqual({
          role: "user",
          content: [
            {
              type: "image",
              name: "screen.png",
              mediaType: "image/png",
              detail: "high",
              sizeBytes: imageBytes.length,
              file: {
                rolloutId: sessionId,
                path: "attachments/requests/request_image/1.png",
              },
            },
            { type: "text", text: "inspect[Image 1]" },
          ],
        })

        expect(
          await readRequestAsset(captured, {
            rolloutId: sessionId,
            path: "attachments/requests/request_image/1.png",
          }),
        ).toEqual(imageBytes)
        const image = await fetch(
          `${baseUrl}/rollouts/${sessionId}/assets/attachments/requests/request_image/1.png`,
        )
        expect(image.status).toBe(200)
        expect(image.headers.get("content-type")).toBe("image/png")
        expect(Buffer.from(await image.arrayBuffer())).toEqual(imageBytes)
        const logRoute = await fetch(
          `${baseUrl}/rollouts/${sessionId}/assets/tools/call_1/stdout.log`,
        )
        expect(logRoute.status).toBe(404)

        const replacementBytes = Buffer.from(imageBytes)
        replacementBytes[replacementBytes.length - 1] = 1
        const replacementDraft =
          await application.rolloutAssets.importAttachmentBytes(
            sessionId,
            "draft_application_conflict",
            [{ name: "screen.png", data: replacementBytes }],
          )
        const conflictingImage = await application.handlers.admitInput({
          sessionId,
          requestId: "request_image",
          content: inputFixture([
            { type: "text" as const, text: "inspect" },
            ...replacementDraft.map((image) => ({
              type: "image" as const,
              ...image,
            })),
          ]),
        })
        expectError(conflictingImage, ApiErrorCode.Conflict)
        expect(conflictingImage.error.details).toMatchObject({
          reason: "request_conflict",
        })
        expect(
          await readFile(
            join(
              application.sessionStoreRoot,
              "files",
              sessionId,
              "attachments",
              "requests",
              "request_image",
              "1.png",
            ),
          ),
        ).toEqual(imageBytes)

        const rejectedFork = await application.handlers.revertSession({
          sessionId,
          atInputId: admitted.value.inputId,
          reason: "edit",
          content: inputFixture([
            { type: "text" as const, text: "changed" },
            {
              type: "image" as const,
              name: "screen.png",
              mediaType: "image/png",
              data: Buffer.from("image-bytes").toString("base64"),
              sizeBytes: 11,
            },
          ]),
        })
        expect(rejectedFork).toMatchObject({
          error: { code: ApiErrorCode.InvalidInput },
        })

        const concurrentSession = await application.handlers.createSession()
        expectOk(concurrentSession)
        await application.threadStore.persistThread(
          concurrentSession.value.session.id,
          PersistContext.TurnStart,
        )
        const [draftA, draftB] = await Promise.all([
          application.rolloutAssets.importAttachmentBytes(
            concurrentSession.value.session.id,
            "draft_concurrent_a",
            [{ name: "screen.png", data: imageBytes }],
          ),
          application.rolloutAssets.importAttachmentBytes(
            concurrentSession.value.session.id,
            "draft_concurrent_b",
            [{ name: "screen.png", data: imageBytes }],
          ),
        ])
        const concurrent = await Promise.all([
          application.handlers.admitInput({
            sessionId: concurrentSession.value.session.id,
            requestId: "request_concurrent_image",
            content: inputFixture([
              { type: "text" as const, text: "A" },
              ...draftA.map((image) => ({
                type: "image" as const,
                ...image,
              })),
            ]),
          }),
          application.handlers.admitInput({
            sessionId: concurrentSession.value.session.id,
            requestId: "request_concurrent_image",
            content: inputFixture([
              { type: "text" as const, text: "B" },
              ...draftB.map((image) => ({
                type: "image" as const,
                ...image,
              })),
            ]),
          }),
        ])
        expect(
          concurrent
            .map((result) => (result.ok ? "accepted" : result.error.code))
            .sort(),
        ).toEqual(["accepted", "conflict"])
        await expect(
          application.rolloutAssets.read({
            rolloutId: concurrentSession.value.session.id,
            path: "attachments/requests/request_concurrent_image/1.png",
          }),
        ).resolves.toEqual(imageBytes)
      } finally {
        await closeServer(server)
        await application.close()
      }
    })
  })

  it("cleans unsent image attachments after server restart", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const options = testApplicationOptions({ rootDir, workspace })
      const first = await createYakitoriApplication(options)
      const bytes = pngImageBytes(128)
      let existingSessionId: string
      let existingAttachment:
        | Awaited<
            ReturnType<typeof first.rolloutAssets.importAttachmentBytes>
          >[number]
        | undefined
      let newSessionAttachment: typeof existingAttachment
      try {
        const created = await first.handlers.createSession()
        expectOk(created)
        existingSessionId = created.value.session.id
        expectOk(
          await first.handlers.admitInput({
            sessionId: existingSessionId,
            requestId: "request_restart_seed",
            content: inputFixture([{ type: "text" as const, text: "seed" }]),
          }),
        )
        await waitForThreadIdle(first, existingSessionId)
        ;[existingAttachment] = await first.rolloutAssets.importAttachmentBytes(
          existingSessionId,
          "draft_existing_restart",
          [{ name: "existing.png", data: bytes }],
        )
        ;[newSessionAttachment] =
          await first.rolloutAssets.importAttachmentBytes(
            "draft_new_session_restart",
            "draft_new_session_restart",
            [{ name: "new.png", data: bytes }],
          )
      } finally {
        await first.close()
      }

      const resumed = await createYakitoriApplication(options)
      try {
        if (
          existingAttachment === undefined ||
          newSessionAttachment === undefined
        )
          throw new Error("Missing staged image attachment.")
        await expect(
          resumed.rolloutAssets.read(existingAttachment.file),
        ).rejects.toMatchObject({ code: "ENOENT" })
        await expect(
          resumed.rolloutAssets.read(newSessionAttachment.file),
        ).rejects.toMatchObject({ code: "ENOENT" })
      } finally {
        await resumed.close()
      }
    })
  })

  it("closes an active Turn and removes its loaded Session during application shutdown", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const provider = createFauxProvider([{ waitForAbort: true }])
      const application = await createYakitoriApplication({
        rootDir,
        workspace,
        stream: provider.stream,
      })
      try {
        const created = await application.handlers.createSession()
        expectOk(created)
        const admitted = await application.handlers.admitInput({
          sessionId: created.value.session.id,
          requestId: "request_close_active",
          content: inputFixture([{ type: "text" as const, text: "wait" }]),
        })
        expectOk(admitted)
        expect(
          application.threadManager.getThread(created.value.session.id)?.status,
        ).toBe("active")

        await application.close()

        expect(
          application.threadManager.getThread(created.value.session.id)?.status,
        ).toBeUndefined()
      } finally {
        await application.close()
      }
    })
  })

  it("does not materialize stored images for text-only models", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      let captured: ModelRequest | undefined
      const application = await createYakitoriApplication({
        ...testApplicationOptions({ rootDir, workspace }),
        model: "text-only",
        stream: async function* (request) {
          captured = request
          yield {
            type: "response",
            response: {
              stopReason: ModelStopReason.EndTurn,
              content: [{ type: "text", text: "seen" }],
            },
          }
        },
      })
      try {
        const created = await application.handlers.createSession({})
        expectOk(created)
        const sessionId = created.value.session.id
        await application.threadStore.persistThread(
          sessionId,
          PersistContext.TurnStart,
        )
        const attachments =
          await application.rolloutAssets.importAttachmentBytes(
            sessionId,
            "text_only_draft",
            [{ name: "screen.png", data: pngImageBytes(128) }],
          )
        const read = vi.spyOn(application.rolloutAssets, "read")
        const admitted = await application.handlers.admitInput({
          sessionId,
          requestId: "text_only_request",
          content: inputFixture([
            { type: "text" as const, text: "inspect" },
            ...attachments.map((image) => ({
              type: "image" as const,
              ...image,
            })),
          ]),
        })
        expectOk(admitted)

        await waitForThreadIdle(application, sessionId)

        expect(read).not.toHaveBeenCalled()
        expect(captured?.messages).toContainEqual({
          role: "user",
          content: [
            {
              type: "text",
              text: expect.stringContaining(
                "does not have image input enabled",
              ),
            },
            { type: "text", text: "inspect[Image 1]" },
          ],
        })
      } finally {
        await application.close()
      }
    })
  })

  it("streams native images from rollout asset storage", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const application = await createYakitoriApplication(
        testApplicationOptions({ rootDir, workspace }),
      )
      const server = application.createHttpServer()
      try {
        const baseUrl = await listen(server)
        const created = await application.handlers.createSession({})
        expectOk(created)
        await application.threadStore.persistThread(
          created.value.session.id,
          PersistContext.TurnStart,
        )
        const imageBytes = pngImageBytes(128 * 1024 + 17)
        const sourcePath = join(rootDir, "large.png")
        await writeFile(sourcePath, imageBytes)
        const [attachment] =
          await application.rolloutAssets.importAttachmentPaths(
            created.value.session.id,
            "draft_large_http",
            [sourcePath],
          )
        if (attachment === undefined) throw new Error("missing imported image")

        const response = await fetch(
          `${baseUrl}/rollouts/${requireStoredAssetSource(attachment.file).rolloutId}/assets/${requireStoredAssetSource(attachment.file).path}`,
        )

        expect(response.status).toBe(200)
        expect(Buffer.from(await response.arrayBuffer())).toEqual(imageBytes)
      } finally {
        await closeServer(server)
        await application.close()
      }
    })
  }, 15_000)

  it("serves the RPC WebSocket endpoint with the package version as userAgent", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const application = await createYakitoriApplication(
        testApplicationOptions({ rootDir, workspace }),
      )
      const server = application.createHttpServer()
      const wsUrl = `${(await listen(server)).replace("http://", "ws://")}/rpc`
      const ws = new WebSocket(wsUrl)
      try {
        const response = await new Promise<Record<string, unknown>>(
          (resolve, reject) => {
            ws.once("error", reject)
            ws.once("open", () => {
              ws.send(
                JSON.stringify({
                  id: 1,
                  method: "initialize",
                  params: { clientInfo: { name: "test", version: "0" } },
                }),
              )
            })
            ws.once("message", (data) => {
              resolve(JSON.parse(data.toString()) as Record<string, unknown>)
            })
          },
        )
        expect(response).toMatchObject({
          id: 1,
          result: { userAgent: `yakitori/${packageJson.version}` },
        })
      } finally {
        ws.close()
        await new Promise((resolve) => ws.once("close", resolve))
        await closeServer(server)
        await application.close()
      }
    })
  })

  it("binds the runtime lock to the canonical Session store", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const secondRoot = await mkdtemp(join(tmpdir(), "yakitori-app-second-"))
      const sessionStoreRoot = join(rootDir, "shared-sessions")
      const first = await createYakitoriApplication({
        ...testApplicationOptions({ rootDir, workspace }),
        sessionStoreRoot,
      })
      try {
        await expect(
          createYakitoriApplication({
            ...testApplicationOptions({
              rootDir: secondRoot,
              workspace,
            }),
            sessionStoreRoot,
          }),
        ).rejects.toThrow("Runtime lock is held by live process")
      } finally {
        await first.close()
        await rm(secondRoot, { recursive: true, force: true })
      }
    })
  })

  it("holds the runtime lock until thread storage finishes closing", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const options = testApplicationOptions({ rootDir, workspace })
      const app = await createYakitoriApplication(options)
      const started = deferred<void>()
      const release = deferred<void>()
      const close = app.threadStore.close.bind(app.threadStore)
      vi.spyOn(app.threadStore, "close").mockImplementation(async () => {
        started.resolve()
        await release.promise
        await close()
      })
      const closing = app.close()
      try {
        await started.promise
        await expect(createYakitoriApplication(options)).rejects.toThrow(
          "Runtime lock is held",
        )
      } finally {
        release.resolve()
        await closing
      }
      const reopened = await createYakitoriApplication(options)
      await reopened.close()
    })
  })

  it("releases the Session lock when legacy state import fails", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const invalidDatabasePath = join(rootDir, "mate-database-directory")
      await mkdir(invalidDatabasePath)
      await expect(
        createYakitoriApplication({
          ...testApplicationOptions({ rootDir, workspace }),
          mateDatabasePath: invalidDatabasePath,
        }),
      ).rejects.toThrow()
      await rm(invalidDatabasePath, { recursive: true })

      const retried = await createYakitoriApplication(
        testApplicationOptions({ rootDir, workspace }),
      )
      await retried.close()
    })
  })

  it("keeps business state, history and search in one database", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const app = await createYakitoriApplication(
        testApplicationOptions({ rootDir, workspace }),
      )
      try {
        const sqliteFiles = async () =>
          (await readdir(app.sessionStoreRoot))
            .filter((file) => file.endsWith(".sqlite"))
            .sort()
        expect(
          (await readdir(rootDir)).filter((file) => file.endsWith(".sqlite")),
        ).toEqual([])
        expect(await sqliteFiles()).toEqual(["sessions.sqlite"])
        await app.threadStore.searchThreads({ searchTerm: "hello", limit: 1 })
        expect(await sqliteFiles()).toEqual(["sessions.sqlite"])
      } finally {
        await app.close()
      }
      expect(await readdir(app.sessionStoreRoot)).not.toContain(
        "sessions.sqlite-wal",
      )
    })
  })

  it("creates one default Mate only once across restarts", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const first = await createYakitoriApplication(
        testApplicationOptions({ rootDir, workspace }),
      )
      const firstMateId = first.activeMate.mateId
      const firstRevisionId = first.activeMate.mateRevisionId
      expect(first.sessionStoreRoot).toBe(
        await realpath(join(rootDir, "sessions")),
      )
      expect(first.appStateDatabasePath).toBe(
        join(first.sessionStoreRoot, "sessions.sqlite"),
      )
      await Promise.all([first.close(), first.close()])

      const second = await createYakitoriApplication(
        testApplicationOptions({ rootDir, workspace }),
      )
      try {
        expect(second.activeMate.mateId).toBe(firstMateId)
        expect(second.activeMate.mateRevisionId).toBe(firstRevisionId)

        const listed = await second.mateKernel.listMates()
        expect(listed.mates).toHaveLength(1)
        expect(listed.mates[0]?.id).toBe(firstMateId)
      } finally {
        await second.close()
      }
    })
  })

  it("does not treat events.sqlite as the Mate database", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const legacyPath = join(rootDir, "events.sqlite")
      const mateStore = createSqliteMateStore(legacyPath)
      const legacyMate = await createMateKernel(mateStore).createMate({
        instructions: "Old development data.",
        name: "Legacy",
        role: "Builder",
      })
      mateStore.close()

      const application = await createYakitoriApplication(
        testApplicationOptions({ rootDir, workspace }),
      )
      try {
        expect(application.appStateDatabasePath).toBe(
          join(application.sessionStoreRoot, "sessions.sqlite"),
        )
        expect(application.activeMate.mateId).not.toBe(legacyMate.mate.id)
        expect((await application.mateKernel.listMates()).mates).toHaveLength(1)
      } finally {
        await application.close()
      }
    })
  })

  it("selects an explicitly configured active Mate and pins its revision", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const mateStore = createSqliteMateStore(join(rootDir, "mates.sqlite"))
      const mateKernel = createMateKernel(mateStore)
      const created = await mateKernel.createMate({
        instructions: "Prefer explicit tests.",
        name: "Configured",
        role: "Builder",
      })
      mateStore.close()

      const application = await createYakitoriApplication(
        testApplicationOptions({
          activeMateId: created.mate.id,
          rootDir,
          workspace,
        }),
      )
      try {
        expect(application.activeMate).toEqual({
          mateId: created.mate.id,
          mateRevisionId: created.mate.currentRevision.id,
          name: "Configured",
          revision: 1,
        })

        const createdSession = await application.handlers.createSession({
          title: "Pinned",
        })
        expectOk(createdSession)
        expect(createdSession.value.session).toMatchObject({
          title: "Pinned",
          workingDirectory: application.workspace,
          mateId: created.mate.id,
          mateRevisionId: created.mate.currentRevision.id,
        })
      } finally {
        await application.close()
      }
    })
  })

  it("fails startup when the configured Mate is missing", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      await expect(
        createYakitoriApplication(
          testApplicationOptions({
            activeMateId: "mate_00000000-0000-4000-8000-000000000000",
            rootDir,
            workspace,
          }),
        ),
      ).rejects.toThrow("Configured Mate was not found")
    })
  })

  it("fails startup when multiple Mates exist without an explicit selection", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const mateStore = createSqliteMateStore(join(rootDir, "mates.sqlite"))
      const mateKernel = createMateKernel(mateStore)
      await mateKernel.createMate({
        instructions: "one",
        name: "One",
        role: "Builder",
      })
      await mateKernel.createMate({
        instructions: "two",
        name: "Two",
        role: "Reviewer",
      })
      mateStore.close()

      await expect(
        createYakitoriApplication(
          testApplicationOptions({ rootDir, workspace }),
        ),
      ).rejects.toThrow("Multiple Mates found")
    })
  })

  it("rejects a missing path, a file, and a nonexistent per-request working directory", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      await expect(
        resolveWorkspaceDirectory(join(rootDir, "missing-workspace")),
      ).rejects.toThrow("Workspace path does not exist")

      const filePath = join(rootDir, "not-a-directory.txt")
      await writeFile(filePath, "nope")
      await expect(resolveWorkspaceDirectory(filePath)).rejects.toThrow(
        "Workspace path is not a directory",
      )

      const application = await createYakitoriApplication(
        testApplicationOptions({ rootDir, workspace }),
      )
      try {
        const rejected = await application.handlers.createSession({
          workingDirectory: join(rootDir, "missing-dir"),
        })
        expectError(rejected, ApiErrorCode.InvalidInput)
        expect(rejected.error.message).toContain(
          "workingDirectory must be an existing directory",
        )

        const other = join(rootDir, "other-project")
        await mkdir(other)
        const accepted = await application.handlers.createSession({
          workingDirectory: other,
          title: "Other project",
        })
        expectOk(accepted)
        expect(accepted.value.session.workingDirectory).toBe(
          await realpath(other),
        )
        expect(accepted.value.session.mateId).toBe(
          application.activeMate.mateId,
        )
        expect(accepted.value.session.mateRevisionId).toBe(
          application.activeMate.mateRevisionId,
        )
      } finally {
        await application.close()
      }
    })
  })

  it("loads trusted project instructions from each Session working directory", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const nested = join(workspace, "packages", "app")
      const configPath = join(rootDir, "config.toml")
      await mkdir(join(workspace, ".yakitori"), { recursive: true })
      await mkdir(nested, { recursive: true })
      await writeFile(
        configPath,
        [
          `[projects.${JSON.stringify(workspace)}]`,
          'trust_level = "trusted"',
        ].join("\n"),
      )
      await writeFile(
        join(workspace, ".yakitori", "config.toml"),
        'instructions = "Use the Session project instructions."\n',
      )
      let request: ModelRequest | undefined
      const application = await createYakitoriApplication({
        rootDir,
        workspace,
        userConfigPath: configPath,
        stream: async function* (received) {
          request = received
          yield {
            type: "response",
            response: {
              stopReason: ModelStopReason.EndTurn,
              content: [{ type: "text", text: "done" }],
            },
          }
        },
      })
      try {
        const created = await application.handlers.createSession({
          workingDirectory: nested,
        })
        expectOk(created)
        const admitted = await application.handlers.admitInput({
          sessionId: created.value.session.id,
          requestId: "request_project_config",
          content: inputFixture([{ type: "text" as const, text: "run" }]),
        })
        expectOk(admitted)
        await waitForThreadIdle(application, created.value.session.id)

        expect(request?.system.map((section) => section.text)).toContain(
          "Use the Session project instructions.",
        )
      } finally {
        await application.close()
      }
    })
  })

  it.each([
    false,
    true,
  ])("uses the owning Project root for an outside-workspace Session and config/read (symlink=%s)", async (useSymlink) => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const projectRoot = join(rootDir, "other-project")
      const nested = join(projectRoot, "packages", "app")
      const configPath = join(rootDir, "config.toml")
      await mkdir(join(projectRoot, ".yakitori"), { recursive: true })
      await mkdir(nested, { recursive: true })
      const logicalRoot = useSymlink
        ? join(rootDir, "project-alias")
        : await realpath(projectRoot)
      if (useSymlink) await symlink(projectRoot, logicalRoot, "dir")
      await writeFile(
        configPath,
        [
          `[projects.${JSON.stringify(projectRoot)}]`,
          'trust_level = "trusted"',
        ].join("\n"),
      )
      await writeFile(
        join(projectRoot, ".yakitori", "config.toml"),
        'instructions = "Use the outside Project configuration."\n',
      )
      let request: ModelRequest | undefined
      const application = await createYakitoriApplication({
        rootDir,
        workspace,
        userConfigPath: configPath,
        stream: async function* (received) {
          request = received
          yield {
            type: "response",
            response: {
              stopReason: ModelStopReason.EndTurn,
              content: [{ type: "text", text: "done" }],
            },
          }
        },
      })
      const server = application.createHttpServer()
      try {
        const project = await application.projectStore.createProject({
          name: "other-project",
          roots: [logicalRoot, join(rootDir, "absent-project-root")],
        })
        const created = await application.handlers.createSession({
          projectId: project.project.id,
          workingDirectory: nested,
        })
        expectOk(created)
        const admitted = await application.handlers.admitInput({
          sessionId: created.value.session.id,
          requestId: "request_outside_project_config",
          content: inputFixture([{ type: "text" as const, text: "run" }]),
        })
        expectOk(admitted)
        await waitForThreadIdle(application, created.value.session.id)
        expect(request?.system.map((section) => section.text)).toContain(
          "Use the outside Project configuration.",
        )

        const baseUrl = await listen(server)
        const snapshot = await rpcRequest<ConfigurationSnapshot>(
          baseUrl,
          "config/read",
          { cwd: nested },
        )
        expect(snapshot.configuration.baseInstructions).toBe(
          "Use the outside Project configuration.",
        )
        const written = await rpcRequest<ConfigurationSnapshot>(
          baseUrl,
          "config/write",
          {
            cwd: nested,
            keyPath: ["ui", "theme"],
            value: "dark",
          },
        )
        expect(written.configuration.baseInstructions).toBe(
          "Use the outside Project configuration.",
        )
        expect(written.effective.ui).toEqual({ theme: "dark" })
      } finally {
        await closeServer(server)
        await application.close()
      }
    })
  })

  it.each([
    true,
    false,
  ])("shares skills source policy between the catalog and native input expansion (enabled=%s)", async (enabled) => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const requests: string[] = []
      const catalog: SkillsSnapshot = {
        skills: [
          {
            name: "remote-demo",
            description: "Remote source skill",
            path: "skills://source/demo",
            scope: "user",
          },
        ],
        diagnostics: [],
      }
      const endpoint = createServer((request, response) => {
        requests.push(request.url ?? "")
        response.end(
          request.url === "/catalog"
            ? JSON.stringify(catalog)
            : "SourceOwnedBodyMarker",
        )
      })
      const baseURL = await listen(endpoint)
      const source: SkillsSource = {
        async load() {
          const snapshot = (await (
            await fetch(`${baseURL}/catalog`)
          ).json()) as SkillsSnapshot
          return {
            ...snapshot,
            resources: {
              async resolve(path) {
                return path
              },
              async read(skill) {
                if (skill.path !== "skills://source/demo")
                  throw new Error("Unknown source resource")
                const text = await (await fetch(`${baseURL}/body`)).text()
                return {
                  text,
                  truncated: false,
                  byteCount: Buffer.byteLength(text),
                }
              },
            },
          }
        },
      }
      const prompts: ModelRequest[] = []
      const application = await createYakitoriApplication({
        ...testApplicationOptions({ rootDir, workspace }),
        userConfigPath: join(rootDir, "config.toml"),
        skillsSource: source,
        skills: enabled,
        stream: async function* (request) {
          prompts.push(request)
          if (
            request.messages.some(
              (m) =>
                m.role === "user" &&
                m.content.some(
                  (b) =>
                    b.type === "text" && b.text === "Read the catalog entry.",
                ),
            ) &&
            !request.messages.some(
              (m) => m.role === "tool" && m.toolCallId === "load_remote",
            )
          ) {
            yield {
              type: "response",
              response: {
                stopReason: ModelStopReason.ToolUse,
                content: [
                  {
                    type: "tool_call",
                    id: "load_remote",
                    name: "skill",
                    input: { name: "remote-demo" },
                  },
                ],
              },
            }
            return
          }
          yield {
            type: "response",
            response: {
              stopReason: "end_turn",
              content: [{ type: "text", text: "source complete" }],
            },
          }
        },
      })
      try {
        const created = await application.handlers.createSession()
        expectOk(created)
        const sessionId = created.value.session.id
        const listed = await application.handlers.listSkills({ sessionId })
        expectOk(listed)
        if (enabled)
          expect(JSON.stringify(listed.value)).toContain("skills://source/demo")
        else
          expect(JSON.stringify(listed.value)).not.toContain(
            "skills://source/demo",
          )
        expectOk(
          await application.handlers.admitInput({
            sessionId,
            requestId: "source_input",
            content: inputFixture([
              {
                type: "text",
                text: "Use [$remote-demo](skills://source/demo)",
              },
            ]),
          }),
        )
        await expect
          .poll(
            () => application.threadManager.getThread(sessionId)?.agentStatus,
          )
          .toEqual({ completed: "source complete" })
        expect(prompts[0]?.tools.some((tool) => tool.name === "skill")).toBe(
          enabled,
        )
        if (enabled) {
          expect(JSON.stringify(prompts)).toContain("SourceOwnedBodyMarker")
          expect(requests.filter((path) => path === "/body")).toHaveLength(1)
          expectOk(
            await application.handlers.admitInput({
              sessionId,
              requestId: "read_source",
              content: inputFixture([
                { type: "text", text: "Read the catalog entry." },
              ]),
            }),
          )
          await waitForThreadIdle(application, sessionId)
          const result = prompts
            .at(-1)
            ?.messages.find(
              (m) => m.role === "tool" && m.toolCallId === "load_remote",
            )
          expect(result).toMatchObject({
            role: "tool",
            content: [
              {
                type: "text",
                text: expect.stringContaining("SourceOwnedBodyMarker"),
              },
            ],
          })
          expect(requests.filter((path) => path === "/body")).toHaveLength(2)
        } else {
          expect(JSON.stringify(prompts)).not.toContain("SourceOwnedBodyMarker")
          expect(requests).toEqual([])
        }
        expect(
          completedTurnCount(
            await application.threadStore.readThread(sessionId),
          ),
        ).toBe(enabled ? 2 : 1)
      } finally {
        await application.close()
        await new Promise<void>((resolve) => endpoint.close(() => resolve()))
      }
    })
  })

  it("runs and persists native inference with the MCP capability absent", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const configPath = join(rootDir, "config.toml")
      await writeFile(
        configPath,
        '[mcp_servers.absent]\ncommand = "yakitori-nonexistent-mcp-fixture"\nrequired = true\n',
      )
      const application = await createYakitoriApplication({
        ...testApplicationOptions({ rootDir, workspace }),
        userConfigPath: configPath,
        mcp: false,
        stream: createFauxProvider([
          { content: [{ type: "text", text: "No MCP required" }] },
        ]).stream,
      })
      try {
        const created = await application.handlers.createSession()
        expectOk(created)
        const sessionId = created.value.session.id
        expectOk(
          await application.handlers.admitInput({
            sessionId,
            requestId: "without_mcp",
            content: inputFixture([{ type: "text", text: "run" }]),
          }),
        )
        await expect
          .poll(
            () => application.threadManager.getThread(sessionId)?.agentStatus,
          )
          .toEqual({ completed: "No MCP required" })
        expect(
          completedTurnCount(
            await application.threadStore.readThread(sessionId),
          ),
        ).toBe(1)
      } finally {
        await application.close()
      }
    })
  })

  it.each([
    "input",
    "app",
  ])("allows computer observation and requests desktop control for %s", async (name) => {
    process.env.YAKITORI_APPROVAL_POLICY = "auto_file_tools"
    await withApplicationRoot(async (rootDir, workspace) => {
      const { release } = await writeComputerMcpFixture(rootDir)
      await writeFile(release, "release")
      const provider = createFauxProvider(
        ["observe", name].map((tool) => ({
          stopReason: ModelStopReason.ToolUse,
          content: [
            {
              type: "tool_call",
              id: tool,
              name: `computer__${tool}`,
              input: {},
            },
          ],
        })),
      )
      const application = await createYakitoriApplication({
        ...testApplicationOptions({ rootDir, workspace }),
        stream: provider.stream,
      })
      try {
        const created = await application.handlers.createSession()
        expectOk(created)
        const sessionId = created.value.session.id
        expectOk(
          await application.handlers.admitInput({
            sessionId,
            requestId: "desktop",
            content: inputFixture([{ type: "text", text: "Use the computer" }]),
          }),
        )
        await expect
          .poll(async () => {
            const detail = await application.handlers.readSession({ sessionId })
            expectOk(detail)
            return detail.value.session.pendingPermissions
          })
          .toMatchObject([
            {
              toolCallId: name,
              action: "computer_control",
              subject: `computer/${name}`,
            },
          ])
        expect(provider.requests[1]?.messages).toContainEqual(
          expect.objectContaining({
            role: "tool",
            toolCallId: "observe",
            content: [{ type: "text", text: "done" }],
          }),
        )
      } finally {
        await application.close()
      }
    })
  })

  it.each([
    ["browser_inspect", { action: "tabs" }],
    ["browser_inspect", { action: "snapshot", tabId: "owned" }],
    [
      "browser_act",
      { action: "fill", tabId: "owned", ref: "e1", text: "Browser input" },
    ],
    [
      "browser_act",
      { action: "navigate", tabId: "owned", url: "https://destination.test/" },
    ],
    ["browser_wait", { tabId: "owned", until: "load" }],
  ] as const)("dispatches %s independently of native input (%j)", async (browserTool, browserInput) => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const { release } = await writeComputerMcpFixture(rootDir)
      await writeFile(release, "release")
      const provider = createFauxProvider([
        {
          stopReason: ModelStopReason.ToolUse,
          content: [
            {
              type: "tool_call",
              id: "own_native",
              name: "computer__input",
              input: { action: "test" },
            },
          ],
        },
        { waitForAbort: true },
        {
          stopReason: ModelStopReason.ToolUse,
          content: [
            {
              type: "tool_call",
              id: "competing_browser",
              name: browserTool,
              input: browserInput,
            },
          ],
        },
        { content: [{ type: "text", text: "Browser ran" }] },
        {
          stopReason: ModelStopReason.ToolUse,
          content: [
            {
              type: "tool_call",
              id: "disconnected_browser",
              name: browserTool,
              input: browserInput,
            },
          ],
        },
        { content: [{ type: "text", text: "Browser still runs" }] },
      ])
      let inspections = 0
      const application = await createYakitoriApplication({
        ...testApplicationOptions({ rootDir, workspace }),
        stream: provider.stream,
        desktopBrowser: {
          async finishTurn() {},
          async closeSession() {},
          async request(input) {
            if (input.action === "target")
              return {
                documentRevision: 0,
                target: {
                  tabId: "owned",
                  webContentsId: 17,
                  instanceId:
                    "browser_target_00000000-0000-4000-8000-000000000001",
                },
                url: "https://owned.test/",
              }
            inspections++
            return { tabs: [] }
          },
        },
      })
      const server = application.createHttpServer(),
        baseUrl = await listen(server)
      try {
        const first = await application.handlers.createSession({
            workingDirectory: workspace,
          }),
          second = await application.handlers.createSession({
            workingDirectory: workspace,
          })
        expectOk(first)
        expectOk(second)
        const owner = first.value.session.id,
          reader = second.value.session.id
        expectOk(
          await application.handlers.admitInput({
            sessionId: owner,
            requestId: "native_owner",
            content: inputFixture([
              { type: "text", text: "Use native fixture" },
            ]),
          }),
        )
        await expect.poll(() => provider.callCount).toBe(2)
        expectOk(
          await application.handlers.admitInput({
            sessionId: reader,
            requestId: "read_browser",
            content: inputFixture([{ type: "text", text: "Read browser" }]),
          }),
        )
        await waitForThreadIdle(application, reader)
        expect(inspections).toBe(1)
        await rpcRequest(baseUrl, "computer/takeover", {})
        await waitForThreadIdle(application, owner)
        expectOk(
          await application.handlers.admitInput({
            sessionId: reader,
            requestId: "read_disconnected_browser",
            content: inputFixture([
              { type: "text", text: "Read browser again" },
            ]),
          }),
        )
        await waitForThreadIdle(application, reader)
        expect(inspections).toBe(2)
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        )
        await application.close()
      }
    })
  })

  it.each([
    ["browser_act", { action: "fill", tabId: "owned", ref: "e1", text: "" }],
    [
      "browser_act",
      { action: "navigate", tabId: "owned", url: "https://destination.test/" },
    ],
    ["browser_inspect", { action: "snapshot", tabId: "owned" }],
    ["browser_wait", { tabId: "owned", until: "load" }],
  ] as const)("quarantines only the affected tab after %s cleanup fails (%j)", async (browserTool, input) => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const { release, called } = await writeComputerMcpFixture(rootDir)
      await writeFile(release, "release")
      const cleaning = Promise.withResolvers<void>(),
        releaseCleanup = Promise.withResolvers<void>()
      const provider = createFauxProvider([
        {
          stopReason: ModelStopReason.ToolUse,
          content: [
            {
              type: "tool_call",
              id: "clear_browser",
              name: browserTool,
              input,
            },
          ],
        },
        {
          stopReason: ModelStopReason.ToolUse,
          content: [
            {
              type: "tool_call",
              id: "try_native",
              name: "computer__input",
              input: { action: "test" },
            },
          ],
        },
        {
          stopReason: ModelStopReason.ToolUse,
          content: [
            {
              type: "tool_call",
              id: "try_browser",
              name: "browser_inspect",
              input: { action: "snapshot", tabId: "owned" },
            },
          ],
        },
        { content: [{ type: "text", text: "Waiting for input cleanup" }] },
        {
          stopReason: ModelStopReason.ToolUse,
          content: [
            {
              type: "tool_call",
              id: "after_cleanup",
              name: "browser_inspect",
              input: { action: "snapshot", tabId: "owned" },
            },
          ],
        },
        { content: [{ type: "text", text: "Input resumed" }] },
      ])
      let requests = 0,
        cleaned = false
      const application = await createYakitoriApplication({
        ...testApplicationOptions({ rootDir, workspace }),
        stream: provider.stream,
        desktopBrowser: {
          async request(input) {
            if (input.action === "target")
              return {
                documentRevision: 0,
                target: {
                  tabId: "owned",
                  webContentsId: 17,
                  instanceId:
                    "browser_target_00000000-0000-4000-8000-000000000001",
                },
                url: "https://owned.test/",
              }
            requests++
            if (!cleaned)
              throw new BrowserControlError(
                "browser_cleanup_failed",
                "Held key release is unconfirmed",
              )
            return { tabs: [] }
          },
          async finishTurn() {
            cleaning.resolve()
            await releaseCleanup.promise
            cleaned = true
          },
          async closeSession() {},
        },
      })
      try {
        const created = await application.handlers.createSession({
          workingDirectory: workspace,
        })
        expectOk(created)
        const sessionId = created.value.session.id
        expectOk(
          await application.handlers.admitInput({
            sessionId,
            requestId: "uncertain_key",
            content: inputFixture([
              { type: "text", text: "Clear the exact field" },
            ]),
          }),
        )
        await cleaning.promise
        expect(provider.callCount).toBe(4)
        expect(JSON.stringify(provider.requests[3]?.messages)).toContain(
          "This tab cannot be operated",
        )
        expect(requests).toBe(1)
        expect(await readFile(called, "utf8")).toBe("called")
        expect(application.threadManager.getThread(sessionId)?.status).toBe(
          "active",
        )
        releaseCleanup.resolve()
        await waitForThreadIdle(application, sessionId)
        expectOk(
          await application.handlers.admitInput({
            sessionId,
            requestId: "known_release",
            content: inputFixture([
              { type: "text", text: "Read the browser after cleanup" },
            ]),
          }),
        )
        await waitForThreadIdle(application, sessionId)
        expect(requests).toBe(2)
      } finally {
        releaseCleanup.resolve()
        await application.close()
      }
    })
  })

  it("takes over an owned browser tab without a computer connection and waits for browser cleanup", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const cleaning = Promise.withResolvers<void>(),
        releaseCleanup = Promise.withResolvers<void>()
      const provider = createFauxProvider([
        {
          stopReason: ModelStopReason.ToolUse,
          content: [
            {
              type: "tool_call",
              id: "browser_owner",
              name: "browser_inspect",
              input: { action: "snapshot", tabId: "owned" },
            },
          ],
        },
        { waitForAbort: true },
      ])
      let requestOwner: { sessionId: string; turnId: string } | undefined,
        cleanupOwner: { sessionId: string; turnId: string } | undefined
      const application = await createYakitoriApplication({
        ...testApplicationOptions({ rootDir, workspace }),
        stream: provider.stream,
        desktopBrowser: {
          async request(input, owner) {
            if (input.action === "target")
              return {
                documentRevision: 0,
                target: {
                  tabId: "owned",
                  webContentsId: 17,
                  instanceId:
                    "browser_target_00000000-0000-4000-8000-000000000001",
                },
                url: "https://owned.test/",
              }
            requestOwner = owner
            return { tabs: [] }
          },
          async finishTurn(owner) {
            cleanupOwner = owner
            cleaning.resolve()
            await releaseCleanup.promise
          },
          async closeSession() {},
        },
      })
      const server = application.createHttpServer(),
        baseUrl = await listen(server)
      let takeover: Promise<unknown> | undefined
      let browserClient:
        | Awaited<ReturnType<typeof createRpcTestClient>>
        | undefined
      try {
        const created = await application.handlers.createSession({
          workingDirectory: workspace,
        })
        expectOk(created)
        const sessionId = created.value.session.id
        expectOk(
          await application.handlers.admitInput({
            sessionId,
            requestId: "read_owned_browser",
            content: inputFixture([
              { type: "text", text: "Inspect the owned browser" },
            ]),
          }),
        )
        await expect.poll(() => provider.callCount).toBe(2)
        expect(requestOwner).toMatchObject({ sessionId })
        // A panel opened after the last inspection still needs the current owner.
        browserClient = await createRpcTestClient(baseUrl)
        const frames = browserClient.frames
        await expect
          .poll(() => frames.map((frame) => JSON.parse(frame)))
          .toContainEqual({
            method: "browser/ownerChanged",
            params: { tabId: "owned", owner: requestOwner },
          })
        let completed = false
        takeover = rpcRequest(baseUrl, "browser/takeover", {
          tabId: "owned",
          expectedOwner: requestOwner,
        }).then((value) => {
          completed = true
          return value
        })
        await cleaning.promise
        expect(cleanupOwner).toEqual(requestOwner)
        expect(completed).toBe(false)
        releaseCleanup.resolve()
        expect(await takeover).toEqual({})
        await waitForThreadIdle(application, sessionId)
        await expect
          .poll(() => frames.map((frame) => JSON.parse(frame)))
          .toContainEqual({
            method: "browser/ownerChanged",
            params: { tabId: "owned", owner: null },
          })
        expect(
          await rpcRequest(baseUrl, "computer/status", {}),
        ).not.toHaveProperty("inputOwner")
      } finally {
        browserClient?.close()
        releaseCleanup.resolve()
        await takeover
        await closeServer(server)
        await application.close()
      }
    })
  })

  it("disconnect refuses a computer tool already captured by a pending model request", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const { called, release } = await writeComputerMcpFixture(rootDir)
      const requested = deferred<void>(),
        continueModel = deferred<void>()
      const provider = createFauxProvider([
        {
          async assertRequest() {
            requested.resolve()
            await continueModel.promise
          },
          stopReason: ModelStopReason.ToolUse,
          content: [
            {
              type: "tool_call",
              id: "late_input",
              name: "computer__input",
              input: { action: "test" },
            },
          ],
        },
        { content: [{ type: "text", text: "Control is disconnected" }] },
      ])
      const application = await createYakitoriApplication({
        ...testApplicationOptions({ rootDir, workspace }),
        stream: provider.stream,
      })
      const server = application.createHttpServer()
      const baseUrl = await listen(server)
      try {
        const created = await application.handlers.createSession({
          workingDirectory: workspace,
        })
        expectOk(created)
        const sessionId = created.value.session.id
        expectOk(
          await application.handlers.admitInput({
            sessionId,
            requestId: "pending_input",
            content: inputFixture([
              { type: "text", text: "Use the owned fixture" },
            ]),
          }),
        )
        await requested.promise
        expect(
          await rpcRequest(baseUrl, "computer/disconnect", {}),
        ).toMatchObject({ connected: false })
        continueModel.resolve()
        await waitForThreadIdle(application, sessionId)
        expect(await readFile(called, "utf8").catch(() => "absent")).toBe(
          "absent",
        )
        expect(JSON.stringify(provider.requests[1]?.messages)).toContain(
          "Computer use is disconnected",
        )
      } finally {
        continueModel.resolve()
        await writeFile(release, "release")
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        )
        await application.close()
      }
    })
  })

  it("takes over the owning computer turn and waits for its native cleanup while other turns keep running", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const { configPath, marker, release } =
        await writeComputerMcpFixture(rootDir)
      const provider = createFauxProvider([
        {
          stopReason: ModelStopReason.ToolUse,
          content: [
            {
              type: "tool_call",
              id: "owned_input",
              name: "computer__input",
              input: { action: "test" },
            },
          ],
        },
        { waitForAbort: true },
        { waitForAbort: true },
      ])
      const application = await createYakitoriApplication({
        ...testApplicationOptions({ rootDir, workspace }),
        stream: provider.stream,
      })
      const server = application.createHttpServer()
      const baseUrl = await listen(server)
      let takeover: Promise<unknown> | undefined
      try {
        const first = await application.handlers.createSession({
          workingDirectory: workspace,
        })
        expectOk(first)
        const sessionId = first.value.session.id
        expectOk(
          await application.handlers.admitInput({
            sessionId,
            requestId: "own_computer",
            content: inputFixture([
              { type: "text", text: "Use the owned computer fixture" },
            ]),
          }),
        )
        await expect.poll(() => provider.callCount).toBe(2)
        const other = await application.handlers.createSession({
          workingDirectory: workspace,
        })
        expectOk(other)
        const otherId = other.value.session.id
        expectOk(
          await application.handlers.admitInput({
            sessionId: otherId,
            requestId: "independent_work",
            content: inputFixture([{ type: "text", text: "Keep thinking" }]),
          }),
        )
        await expect.poll(() => provider.callCount).toBe(3)
        expect(
          await rpcRequest(baseUrl, "computer/disconnect", {}),
        ).toMatchObject({ connected: false, inputOwner: { sessionId } })
        expect(application.threadManager.getThread(sessionId)?.status).toBe(
          "active",
        )
        let completed = false
        takeover = rpcRequest(baseUrl, "computer/takeover", {}).then(
          (result) => {
            completed = true
            return result
          },
        )
        await expect
          .poll(() => readFile(marker, "utf8").catch(() => ""))
          .toBe("waiting")
        expect(completed).toBe(false)
        expect(application.threadManager.getThread(otherId)?.status).toBe(
          "active",
        )
        await writeFile(release, "release")
        expect(await takeover).toMatchObject({
          connected: false,
          takenOver: true,
        })
        await waitForThreadIdle(application, sessionId)
        const stored = await application.threadStore.readThread(sessionId)
        expect(
          stored?.rollout.some(
            ({ item }) =>
              item.type === "turn_completed" && item.outcome === "interrupted",
          ),
        ).toBe(true)
        expect(application.threadManager.getThread(otherId)?.status).toBe(
          "active",
        )
        expect(await readFile(configPath, "utf8")).toContain("enabled = false")
      } finally {
        await writeFile(release, "release")
        await takeover
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        )
        await application.close()
      }
    })
  })

  it("resolves MCP cwd by provenance and reloads changes before the next Step", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const configPath = join(rootDir, "config.toml")
      const projectConfigDirectory = join(workspace, ".yakitori")
      const mcpDirectory = join(projectConfigDirectory, "tools")
      const script = join(rootDir, "cwd-mcp.mjs")
      const observedCwd = join(rootDir, "mcp-cwd.txt")
      await mkdir(mcpDirectory, { recursive: true })
      await writeFile(
        script,
        [
          "import { writeFileSync } from 'node:fs';",
          "import readline from 'node:readline';",
          "writeFileSync(process.argv[2], process.cwd());",
          "const rl=readline.createInterface({input:process.stdin});",
          "rl.on('line',(line)=>{const m=JSON.parse(line); if(m.id===undefined)return;",
          "const result=m.method==='tools/list'?{tools:[]}:{protocolVersion:m.params?.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};",
          "process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');});",
        ].join("\n"),
      )
      await writeFile(
        configPath,
        [
          `[projects.${JSON.stringify(workspace)}]`,
          'trust_level = "trusted"',
        ].join("\n"),
      )
      await writeFile(
        join(projectConfigDirectory, "config.toml"),
        [
          "[mcp_servers.cwd_probe]",
          `command = ${JSON.stringify(process.execPath)}`,
          `args = [${JSON.stringify(script)}, ${JSON.stringify(observedCwd)}]`,
          'cwd = "tools"',
          // The probe must have run by the time createSession returns and by
          // the first step after a config reload; required keeps that
          // deterministic now that optional servers connect in the background.
          "required = true",
        ].join("\n"),
      )

      const provider = createFauxProvider([
        { content: [{ type: "text", text: "done" }] },
      ])
      const application = await createYakitoriApplication({
        ...testApplicationOptions({ rootDir, workspace }),
        userConfigPath: configPath,
        stream: provider.stream,
      })
      try {
        const created = await application.handlers.createSession({
          workingDirectory: workspace,
        })
        expectOk(created)
        expect(await readFile(observedCwd, "utf8")).toBe(
          await realpath(mcpDirectory),
        )
        const nextDirectory = join(projectConfigDirectory, "next-tools")
        await mkdir(nextDirectory)
        const projectConfig = join(projectConfigDirectory, "config.toml")
        await writeFile(
          projectConfig,
          (await readFile(projectConfig, "utf8")).replace(
            'cwd = "tools"',
            'cwd = "next-tools"',
          ),
        )
        const admitted = await application.handlers.admitInput({
          sessionId: created.value.session.id,
          requestId: "request_mcp_reload",
          content: inputFixture([{ type: "text" as const, text: "run" }]),
        })
        expectOk(admitted)
        await waitForThreadIdle(application, created.value.session.id)
        expect(provider.callCount).toBe(1)
        expect(await readFile(observedCwd, "utf8")).toBe(
          await realpath(nextDirectory),
        )
      } finally {
        await application.close()
      }
    })
  })

  it("pins an injected provider and model into the Turn execution context", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const provider = createFauxProvider([
        { content: [{ type: "text", text: "configured" }] },
      ])
      const application = await createYakitoriApplication({
        rootDir,
        workspace,
        userConfigPath: join(rootDir, "config.toml"),
        stream: provider.stream,
        provider: "openai",
        model: "gpt-test",
      })
      try {
        const created = await application.handlers.createSession()
        expectOk(created)
        const admitted = await application.handlers.admitInput({
          sessionId: created.value.session.id,
          requestId: "request_provider_config",
          content: inputFixture([{ type: "text" as const, text: "hello" }]),
        })
        expectOk(admitted)
        await waitForThreadIdle(application, created.value.session.id)

        const stored = await application.threadStore.readThread(
          created.value.session.id,
        )
        expect(
          stored?.rollout.find((entry) => entry.item.type === "turn_context")
            ?.item,
        ).toMatchObject({
          context: { selection: { provider: "openai", model: "gpt-test" } },
        })
      } finally {
        await application.close()
      }
    })
  })

  it("makes model-operated and file-edited sources available without restarting the application", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const configPath = join(rootDir, "config.toml")
      const provider = createFauxProvider([
        {
          stopReason: ModelStopReason.ToolUse,
          content: [
            {
              type: "tool_call",
              id: "configure_source",
              name: "configure_model_sources",
              input: {
                action: "save",
                name: "Model configured",
                base_url: "http://127.0.0.1:1/v1",
                authentication: "none",
                model_ids: ["configured-coder"],
              },
            },
          ],
        },
        { content: [{ type: "text", text: "Source configured." }] },
      ])
      const application = await createYakitoriApplication({
        rootDir,
        workspace,
        userConfigPath: configPath,
        provider: "faux",
        stream: provider.stream,
      })
      const server = application.createHttpServer()
      const baseUrl = await listen(server)
      const socket = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/rpc`)
      const notifications: string[] = []
      let initialized = false
      socket.on("message", (data) => {
        const frame = JSON.parse(data.toString()) as {
          id?: number
          method?: string
        }
        if (frame.id === 1) initialized = true
        if (frame.method) notifications.push(frame.method)
      })
      try {
        await new Promise<void>((resolve, reject) => {
          socket.once("open", resolve)
          socket.once("error", reject)
        })
        socket.send(
          JSON.stringify({
            id: 1,
            method: "initialize",
            params: { clientInfo: { name: "source-test", version: "0.0.0" } },
          }),
        )
        await vi.waitFor(() => expect(initialized).toBe(true))
        const created = await application.handlers.createSession()
        expectOk(created)
        expectOk(
          await application.handlers.admitInput({
            sessionId: created.value.session.id,
            requestId: "configure-source",
            content: inputFixture([
              { type: "text" as const, text: "Add my local coding source." },
            ]),
          }),
        )
        await waitForThreadIdle(application, created.value.session.id)
        const configured = await rpcRequest<ProviderConfigurationResponse>(
          baseUrl,
          "provider/configuration/read",
          {},
        )
        expect(configured.providers[0]).toMatchObject({
          id: expect.stringMatching(/^account_/),
          credential: "optional",
          configuration: { models: [{ id: "configured-coder" }] },
        })
        expect(notifications).toContain("provider/configuration/changed")
        const before = notifications.filter(
          (method) => method === "provider/configuration/changed",
        ).length
        await writeFile(
          configPath,
          `${await readFile(configPath, "utf8")}\n[model_providers.file_source]\nname = "File configured"\napi_backend = "chat_completions"\nbase_url = "http://127.0.0.1:1/v1"\nauthentication = "none"\nmodels = [{ id = "file-coder" }]\n`,
        )
        await vi.waitFor(
          async () => {
            const result = await rpcRequest<ApiListProvidersResponse>(
              baseUrl,
              "provider/list",
              {},
            )
            expect(
              result.providers
                .find((source) => source.name === "file_source")
                ?.models.map((model) => model.id),
            ).toEqual(["file-coder"])
          },
          { timeout: 5000 },
        )
        expect(
          notifications.filter(
            (method) => method === "provider/configuration/changed",
          ).length,
        ).toBeGreaterThan(before)
      } finally {
        socket.close()
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
        await application.close()
      }
    })
  })

  it("keeps account credentials independent of environment detection and never resurrects a deleted account", async () => {
    process.env.OPENAI_API_KEY = "baseline-environment-key"
    const realFetch = globalThis.fetch
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      return url === "https://api.openai.com/v1/models"
        ? Promise.resolve(Response.json({ data: [{ id: "gpt-6-sol" }] }))
        : realFetch(input, init)
    })
    await withApplicationRoot(async (rootDir, workspace) => {
      const configPath = join(rootDir, "config.toml")
      await writeFile(
        configPath,
        [
          "[model_providers.openai]",
          'name = "Custom endpoint"',
          'api_backend = "responses"',
          'base_url = "http://127.0.0.1:1/v1"',
          'models = [{ id = "custom-coding" }]',
        ].join("\n"),
      )
      const application = await createYakitoriApplication({
        rootDir,
        workspace,
        userConfigPath: configPath,
        provider: "faux",
        fauxScenario: "text",
      })
      const server = application.createHttpServer()
      try {
        const baseUrl = await listen(server)
        const configured = await rpcRequest<ProviderConfigurationResponse>(
          baseUrl,
          "provider/configuration/read",
          {},
        )
        expect(configured.providers[0]).toMatchObject({
          id: "openai",
          credential: "missing",
        })
        const initial = await rpcRequest<ApiListProvidersResponse>(
          baseUrl,
          "provider/list",
          {},
        )
        expect(
          initial.providers.find((provider) => provider.name === "openai"),
        ).toMatchObject({ availability: "requires_login", models: [] })
        const created = await application.handlers.createSession()
        expectOk(created)
        expectError(
          await application.handlers.admitInput({
            sessionId: created.value.session.id,
            requestId: "missing-configured-key",
            content: inputFixture([
              { type: "text" as const, text: "Use the configured endpoint" },
            ]),
            modelSelection: { provider: "openai", model: "custom-coding" },
          }),
          ApiErrorCode.InvalidInput,
        )

        await rpcRequest(baseUrl, "provider/configuration/delete", {
          id: "openai",
        })
        const removed = await rpcRequest<ApiListProvidersResponse>(
          baseUrl,
          "provider/list",
          {},
        )
        const restored = removed.providers.find(
          (provider) => provider.name === "openai",
        )
        expect(restored).toBeUndefined()
        expect(
          removed.accounts.some((account) => account.name === "openai"),
        ).toBe(false)

        await rpcRequest(baseUrl, "provider/configuration/write", {
          id: "openai",
          configuration: {
            name: "Custom endpoint",
            wireApi: "openai_responses",
            baseURL: "http://127.0.0.1:1/v1",
            models: [{ id: "custom-coding" }],
          },
        })
        const added = await rpcRequest<ApiListProvidersResponse>(
          baseUrl,
          "provider/list",
          {},
        )
        expect(
          added.providers.find((provider) => provider.name === "openai"),
        ).toMatchObject({ availability: "requires_login", models: [] })
        expectError(
          await application.handlers.admitInput({
            sessionId: created.value.session.id,
            requestId: "missing-reloaded-key",
            content: inputFixture([
              { type: "text" as const, text: "Use the configured endpoint" },
            ]),
            modelSelection: { provider: "openai", model: "custom-coding" },
          }),
          ApiErrorCode.InvalidInput,
        )
      } finally {
        await closeServer(server)
        await application.close()
      }
    })
  })

  it("rejects object prototype keys at model admission while allowing account setup", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const application = await createYakitoriApplication({
        rootDir,
        workspace,
        provider: "constructor",
        model: "unexpected",
      })
      try {
        const created = await application.handlers.createSession()
        expectOk(created)
        const admitted = await application.handlers.admitInput({
          sessionId: created.value.session.id,
          requestId: "prototype",
          content: inputFixture([{ type: "text", text: "Hello" }]),
          modelSelection: { provider: "constructor", model: "unexpected" },
        })
        expect(admitted).toMatchObject({
          ok: false,
          error: { code: "invalid_input" },
        })
      } finally {
        await application.close()
      }
    })
  })

  it("routes a logical model to account-specific deployments, survives restart and removes accounts without a UI refresh", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const requests: {
        path: string
        authorization: string | undefined
        model: unknown
        title: boolean
      }[] = []
      const endpoint = createServer(async (request, response) => {
        const path = request.url ?? ""
        const model = path.startsWith("/a/") ? "deployment-a" : "deployment-b"
        if (path.endsWith("/models")) {
          response.writeHead(200, { "content-type": "application/json" })
          response.end(JSON.stringify({ data: [{ id: model }] }))
          return
        }
        let body = ""
        for await (const chunk of request) body += chunk
        requests.push({
          path,
          authorization: request.headers.authorization,
          model: (JSON.parse(body) as { model: unknown }).model,
          title: body.includes("Generate a concise"),
        })
        response.writeHead(200, { "content-type": "text/event-stream" })
        response.end(
          `data: ${JSON.stringify({ id: "reply", choices: [{ index: 0, delta: { content: "Routed reply" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\ndata: [DONE]\n\n`,
        )
      })
      const endpointUrl = await listen(endpoint)
      const configuration = (path: string, model: string) => ({
        name: path === "a" ? "Personal" : "Work",
        service: "generic",
        authentication: "none" as const,
        baseURL: `${endpointUrl}/${path}/v1`,
        wireApi: "openai_chat_completions" as const,
        models: [
          {
            id: model,
            contextWindowTokens: path === "a" ? 64_000 : 128_000,
            identity: { namespace: "shared", model: "coder" },
          },
        ],
      })
      let sessionId: string | undefined
      try {
        for (const restarted of [false, true]) {
          const application = await createYakitoriApplication({
            rootDir,
            workspace,
            userConfigPath: join(rootDir, "config.toml"),
            provider: "faux",
          })
          const server = application.createHttpServer()
          const baseUrl = await listen(server)
          try {
            if (!restarted) {
              await rpcRequest(baseUrl, "provider/configuration/write", {
                id: "personal",
                configuration: configuration("a", "deployment-a"),
              })
              await rpcRequest(baseUrl, "provider/configuration/write", {
                id: "work",
                configuration: configuration("b", "deployment-b"),
              })
              const created = await application.handlers.createSession()
              expectOk(created)
              sessionId = created.value.session.id
            } else {
              await rpcRequest(baseUrl, "provider/configuration/delete", {
                id: "personal",
              })
            }
            if (!sessionId) throw new Error("Missing session")
            const imported = await handleServerControlRequest(application, {
              type: "import_attachment_bytes",
              requestId: `pdf-${restarted}`,
              rolloutId: `draft_route_pdf_${restarted}`,
              ownerId: "routing",
              items: [
                {
                  name: "context.pdf",
                  data: Uint8Array.from(pdfFixture(["Route this PDF as text"])),
                },
              ],
            })
            if (!imported.ok || !imported.attachments?.[0])
              throw new Error("Missing PDF attachment")
            const attachment = imported.attachments[0]
            const choice = { provider: "shared", model: "coder" }
            const admitted = await application.handlers.admitInput({
              sessionId,
              requestId: `route-${restarted}`,
              content: inputFixture([
                { type: "text", text: "Use the selected model" },
                { type: "document", ...attachment },
              ]),
              modelSelection: choice,
            })
            expectOk(admitted)
            await waitForThreadIdle(application, sessionId)
            const detail = await application.handlers.readSession({ sessionId })
            expectOk(detail)
            expect(detail.value.session.currentModel).toEqual(choice)
            const stored = await application.threadStore.readThread(sessionId)
            const contexts = stored?.rollout.filter(
              (entry) => entry.item.type === "turn_context",
            )
            expect(contexts?.at(-1)?.item).toMatchObject({
              type: "turn_context",
              context: {
                selection: {
                  provider: restarted ? "work" : "personal",
                  model: restarted ? "deployment-b" : "deployment-a",
                },
                configuration: { modelChoice: choice },
              },
            })
            if (restarted) {
              await rpcRequest(baseUrl, "provider/configuration/delete", {
                id: "work",
              })
              expect(
                await application.handlers.admitInput({
                  sessionId,
                  requestId: "unavailable",
                  content: inputFixture([
                    { type: "text", text: "Do not replace my model" },
                  ]),
                  modelSelection: choice,
                }),
              ).toMatchObject({ ok: false, error: { code: "invalid_input" } })
            }
          } finally {
            server.closeAllConnections()
            await new Promise<void>((resolve) => server.close(() => resolve()))
            await application.close()
          }
        }
        expect(
          requests
            .filter((request) => !request.title)
            .map(({ path, model }) => ({ path, model })),
        ).toEqual([
          { path: "/a/v1/chat/completions", model: "deployment-a" },
          { path: "/b/v1/chat/completions", model: "deployment-b" },
        ])
        expect(
          requests.every((request) => request.authorization === undefined),
        ).toBe(true)
      } finally {
        endpoint.closeAllConnections()
        await new Promise<void>((resolve) => endpoint.close(() => resolve()))
      }
    })
  })

  it("preserves vendor model choices across connection edits and restart while isolating relay and local accounts", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const requests: string[] = []
      const endpoint = createServer(async (request, response) => {
        if (request.url?.endsWith("/models")) {
          response.writeHead(200, { "content-type": "application/json" })
          response.end(JSON.stringify({ data: [{ id: "coder" }] }))
          return
        }
        let body = ""
        for await (const chunk of request) body += chunk
        if (!body.includes("Generate a concise"))
          requests.push(request.url ?? "")
        response.writeHead(200, { "content-type": "text/event-stream" })
        response.end(
          `data: ${JSON.stringify({ id: "reply", choices: [{ index: 0, delta: { content: "Stable model reply" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        )
      })
      const endpointUrl = await listen(endpoint)
      const choice = { provider: "deepseek", model: "coder" }
      let sessionId: string | undefined
      try {
        for (const restarted of [false, true]) {
          const application = await createYakitoriApplication({
            rootDir,
            workspace,
            userConfigPath: join(rootDir, "config.toml"),
            provider: "faux",
          })
          const server = application.createHttpServer()
          try {
            const baseUrl = await listen(server)
            if (!restarted) {
              for (const service of ["deepseek", "openrouter", "ollama"]) {
                await rpcRequest(baseUrl, "provider/configuration/write", {
                  id: `${service}-account`,
                  configuration: {
                    name: "Original account",
                    service,
                    authentication: "none",
                    baseURL: `${endpointUrl}/original/v1`,
                    wireApi: "openai_chat_completions",
                    models: [{ id: "coder", displayName: "Original name" }],
                  },
                })
              }
              await rpcRequest(baseUrl, "userPreference/write", choice)
              const created = await application.handlers.createSession()
              expectOk(created)
              sessionId = created.value.session.id
            }
            if (!sessionId) throw new Error("Missing session")
            const listed = await rpcRequest<ApiListProvidersResponse>(
              baseUrl,
              "provider/list",
              {},
            )
            expect(listed.userPreference).toEqual(choice)
            expect(listed.providers.map((provider) => provider.name)).toEqual([
              "faux",
              "deepseek",
              "openrouter-account",
              "ollama-account",
            ])
            expect(
              listed.providers.find((provider) => provider.name === "deepseek")
                ?.models,
            ).toEqual([
              expect.objectContaining({
                id: "coder",
                displayName: restarted ? "Renamed model" : "Original name",
              }),
            ])
            if (restarted) {
              const restored = await application.handlers.readSession({
                sessionId,
              })
              expectOk(restored)
              expect(restored.value.session.currentModel).toEqual(choice)
            }
            expectOk(
              await application.handlers.admitInput({
                sessionId,
                requestId: `stable-identity-${restarted}`,
                content: inputFixture([
                  { type: "text", text: "Use the saved model" },
                ]),
                modelSelection: choice,
              }),
            )
            await waitForThreadIdle(application, sessionId)
            const detail = await application.handlers.readSession({ sessionId })
            expectOk(detail)
            expect(detail.value.session.currentModel).toEqual(choice)
            if (!restarted) {
              // Protocol and endpoint select the transport, never the identity.
              for (const wireApi of [
                "openai_responses",
                "openai_chat_completions",
              ]) {
                await rpcRequest(baseUrl, "provider/configuration/write", {
                  id: "deepseek-account",
                  configuration: {
                    name: "Renamed account",
                    service: "deepseek",
                    authentication: "none",
                    baseURL: `${endpointUrl}/edited/v1`,
                    wireApi,
                    models: [{ id: "coder", displayName: "Renamed model" }],
                  },
                })
                const edited = await rpcRequest<ApiListProvidersResponse>(
                  baseUrl,
                  "provider/list",
                  {},
                )
                expect(
                  edited.providers.find(
                    (provider) => provider.name === "deepseek",
                  )?.models,
                ).toEqual([
                  expect.objectContaining({
                    id: "coder",
                    displayName: "Renamed model",
                  }),
                ])
                expect(edited.userPreference).toEqual(choice)
              }
            }
          } finally {
            await closeServer(server)
            await application.close()
          }
        }
        expect(requests).toEqual([
          "/original/v1/chat/completions",
          "/edited/v1/chat/completions",
        ])
      } finally {
        await closeServer(endpoint)
      }
    })
  })

  it("routes an admitted next-Turn selection through another registered provider", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const primary = createFauxProvider([
        { content: [{ type: "text", text: "unused" }] },
      ])
      const selected = createFauxProvider([
        { content: [{ type: "text", text: "selected provider" }] },
      ])
      const application = await createYakitoriApplication({
        rootDir,
        workspace,
        stream: primary.stream,
        provider: "faux",
        model: "scripted",
        providerStreams: { openai: selected.stream },
      })
      try {
        const created = await application.handlers.createSession()
        expectOk(created)
        const admitted = await application.handlers.admitInput({
          sessionId: created.value.session.id,
          requestId: "request_switch_provider",
          content: inputFixture([{ type: "text" as const, text: "switch" }]),
          modelSelection: { provider: "openai", model: "gpt-6-astra" },
        })
        expectOk(admitted)
        await waitForThreadIdle(application, created.value.session.id)

        expect(primary.callCount).toBe(0)
        expect(selected.callCount).toBe(1)
        expect(selected.requests[0]?.target).toEqual({
          provider: "openai",
          model: "gpt-6-astra",
          instructionProfileId: "gpt-6-astra",
          effort: "low",
        })
      } finally {
        await application.close()
      }
    })
  })

  it("rejects Grok selection when no executable transport is configured", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const previousApiKey = process.env.XAI_API_KEY
      const previousCredentials = process.env.GROK_CREDENTIALS
      delete process.env.XAI_API_KEY
      process.env.GROK_CREDENTIALS = join(rootDir, "missing-grok-auth.json")
      const application = await createYakitoriApplication({
        rootDir,
        workspace,
        provider: "faux",
        fauxScenario: "text",
      })
      try {
        const created = await application.handlers.createSession()
        expectOk(created)
        const admitted = await application.handlers.admitInput({
          sessionId: created.value.session.id,
          requestId: "request_switch_grok_oidc",
          content: inputFixture([{ type: "text" as const, text: "use grok" }]),
          modelSelection: { provider: "grok", model: "grok-4.5" },
        })
        expectError(admitted, ApiErrorCode.InvalidInput)
      } finally {
        await application.close()
        if (previousApiKey === undefined) delete process.env.XAI_API_KEY
        else process.env.XAI_API_KEY = previousApiKey
        if (previousCredentials === undefined)
          delete process.env.GROK_CREDENTIALS
        else process.env.GROK_CREDENTIALS = previousCredentials
      }
    })
  })

  it("reuses the default faux scenario across sequential Inputs", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const application = await createYakitoriApplication({
        rootDir,
        workspace,
        provider: "faux",
        fauxScenario: "text",
      })
      try {
        const created = await application.handlers.createSession()
        expectOk(created)
        for (const [requestId, text] of [
          ["request_first", "first"],
          ["request_second", "second"],
        ] as const) {
          const admitted = await application.handlers.admitInput({
            sessionId: created.value.session.id,
            requestId,
            content: inputFixture([{ type: "text" as const, text: text }]),
          })
          expectOk(admitted)
          await waitForThreadIdle(application, created.value.session.id)
        }

        const stored = await application.threadStore.readThread(
          created.value.session.id,
        )
        const terminals = stored?.rollout.filter(
          (entry) => entry.item.type === "turn_completed",
        )
        expect(terminals).toHaveLength(2)
        expect(
          terminals?.filter(
            (entry) =>
              entry.item.type === "turn_completed" &&
              entry.item.outcome === "failed",
          ),
        ).toEqual([])
      } finally {
        await application.close()
      }
    })
  })

  it("rejects a repeated human request while retaining its durable host attributes", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const provider = createFauxProvider([
        { content: [{ type: "text", text: "once" }] },
      ])
      const application = await createYakitoriApplication({
        rootDir,
        workspace,
        stream: provider.stream,
        userConfigPath: join(rootDir, "config.toml"),
      })
      try {
        const created = await application.handlers.createSession()
        expectOk(created)
        const input = {
          sessionId: created.value.session.id,
          requestId: "request_idempotent_host",
          content: inputFixture([{ type: "text" as const, text: "only once" }]),
          modelSelection: { provider: "faux", model: "scripted" },
          parentInputId: "input_parent",
          metadata: { source: "test" },
        }
        const admitted = await application.handlers.admitInput(input)
        expectOk(admitted)
        await waitForThreadIdle(application, created.value.session.id)
        const replayed = await application.handlers.admitInput(input)
        expectError(replayed, ApiErrorCode.Conflict)

        const conflicting = await application.handlers.admitInput({
          ...input,
          content: inputFixture([{ type: "text" as const, text: "different" }]),
        })
        expectError(conflicting, ApiErrorCode.Conflict)
        const read = await application.handlers.readSession({
          sessionId: created.value.session.id,
        })
        expectOk(read)
        expect(read.value.session.counts.inputs).toBe(1)
        const history = await application.handlers.listCompletedTurns({
          sessionId: created.value.session.id,
          view: "summary",
          limit: 100,
        })
        expectOk(history)
        if (history.value.view !== "summary")
          throw new Error("Expected turn summaries")
        const turnEvents = history.value.turns.flatMap((turn) => turn.events)
        expect(
          turnEvents.filter((event) => event.type === "input.admitted"),
        ).toHaveLength(1)
        expect(
          turnEvents.find((event) => event.type === "input.admitted"),
        ).toMatchObject({
          data: {
            modelSelection: input.modelSelection,
            parentInputId: input.parentInputId,
            metadata: input.metadata,
          },
        })
        expect(provider.callCount).toBe(1)
      } finally {
        await application.close()
      }
    })
  })

  it("edits the original Session and retains the replaced history as an older version", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const provider = createFauxProvider([
        { content: [{ type: "text", text: "first reply" }] },
        { content: [{ type: "text", text: "abandoned reply" }] },
        { content: [{ type: "text", text: "replacement reply" }] },
      ])
      const forkModelSelection = {
        provider: process.env.YAKITORI_PROVIDER ?? "faux",
        model: "fork-model",
      }
      const application = await createYakitoriApplication({
        rootDir,
        workspace,
        stream: provider.stream,
      })
      try {
        const created = await application.handlers.createSession({
          title: "Fork source",
        })
        expectOk(created)
        const first = await application.handlers.admitInput({
          sessionId: created.value.session.id,
          requestId: "request_fork_first",
          content: inputFixture([{ type: "text" as const, text: "first" }]),
        })
        expectOk(first)
        await waitForThreadIdle(application, created.value.session.id)
        const second = await application.handlers.admitInput({
          sessionId: created.value.session.id,
          requestId: "request_fork_second",
          content: inputFixture([
            { type: "text" as const, text: "replace this" },
          ]),
        })
        expectOk(second)
        if (!("inputId" in second.value))
          throw new Error("Expected idle input to start a Turn.")
        await waitForThreadIdle(application, created.value.session.id)

        const forked = await application.handlers.revertSession({
          sessionId: created.value.session.id,
          atInputId: second.value.inputId,
          reason: "edit",
          content: inputFixture([
            { type: "text" as const, text: "replacement" },
          ]),
          modelSelection: forkModelSelection,
        })
        expectOk(forked)
        expect(forked.value.session.id).toBe(created.value.session.id)
        await waitForThreadIdle(application, forked.value.session.id)

        const target = await application.threadStore.readThread(
          forked.value.session.id,
        )
        expect(completedTurnCount(target)).toBe(2)
        expect(userTexts(target)).toEqual(["first", "replacement"])
        expect(target?.metadata).toMatchObject({
          id: created.value.session.id,
          previousRolloutId: created.value.session.id,
          workingDirectory: application.workspace,
        })
        const versions = await application.threadStore.readThreadVersions(
          created.value.session.id,
        )
        expect(versions).toHaveLength(2)
        expect(userTexts(versions[1])).toEqual(["first", "replace this"])
        expect(
          target?.rollout.find(
            (entry) =>
              entry.item.type === "turn_context" &&
              entry.item.context.turnId !== "request_fork_first",
          )?.item,
        ).toMatchObject({ context: { selection: forkModelSelection } })
        expect(provider.callCount).toBe(3)
      } finally {
        await application.close()
      }
    })
  })

  it("serves catalog models per provider and prepends a configured default outside the catalog", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const application = await createYakitoriApplication({
        rootDir,
        workspace,
        userConfigPath: join(rootDir, "config.toml"),
        stream: createFauxProvider([]).stream,
        provider: "openai",
        model: "gpt-custom-9",
        providerStreams: { grok: createFauxProvider([]).stream },
        modelDirectory: {
          async listModels(provider) {
            if (provider === "openai") {
              return [
                {
                  id: "gpt-5.1-codex",
                  displayName: "GPT-5.1 Codex",
                  instructionProfileId: "gpt-5.1-codex",
                  efforts: ["low", "medium", "high"],
                  inputModalities: ["text", "image"],
                  imageDetailModes: ["high", "original"],
                },
                {
                  id: "gpt-5",
                  displayName: "GPT-5",
                  instructionProfileId: "gpt-5",
                },
              ]
            }
            if (provider === "grok") {
              return [
                {
                  id: "grok-code-fast-1",
                  displayName: "Grok Code Fast 1",
                  instructionProfileId: "grok-4.5",
                  efforts: ["low", "medium", "high"],
                },
              ]
            }
            return []
          },
        },
      })
      const server = application.createHttpServer()
      try {
        const baseUrl = await listen(server)
        const body = await rpcRequest<ApiListProvidersResponse>(
          baseUrl,
          "provider/list",
          {},
        )

        expect(body.defaultProvider).toBe("openai")
        expect(body.defaultModel).toBe("gpt-custom-9")
        expect(body.userPreference).toBeUndefined()
        expect(
          body.accounts.find((provider) => provider.name === "openai"),
        ).toEqual({
          name: "openai",
          displayName: "openai",
          availability: "available",
          defaultModel: "gpt-custom-9",
          models: [
            {
              id: "gpt-custom-9",
              displayName: "gpt-custom-9",
              instructionProfileId: "default",
            },
            {
              id: "gpt-5.1-codex",
              displayName: "GPT-5.1 Codex",
              instructionProfileId: "gpt-5.1-codex",
              efforts: ["low", "medium", "high"],
              inputModalities: ["text", "image"],
              imageDetailModes: ["high", "original"],
            },
            {
              id: "gpt-5",
              displayName: "GPT-5",
              instructionProfileId: "gpt-5",
            },
          ],
        })
        expect(
          body.accounts.find((provider) => provider.name === "grok"),
        ).toEqual({
          name: "grok",
          displayName: "grok",
          availability: "available",
          models: [
            {
              id: "grok-code-fast-1",
              displayName: "Grok Code Fast 1",
              instructionProfileId: "grok-4.5",
              efforts: ["low", "medium", "high"],
            },
          ],
        })
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) {
              reject(error)
              return
            }
            resolve()
          })
          server.closeAllConnections()
        })
        await application.close()
      }
    })
  })

  it("persists the user preference outside Session storage across restarts", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const userConfigPath = join(rootDir, "user-home", "config.toml")
      const options = {
        ...testApplicationOptions({ rootDir, workspace }),
        userConfigPath,
        modelDirectory: {
          async listModels() {
            return []
          },
        },
      }
      const first = await createYakitoriApplication(options)
      const firstServer = first.createHttpServer()
      try {
        const baseUrl = await listen(firstServer)
        const updated = await rpcRequest<{ userPreference: unknown }>(
          baseUrl,
          "userPreference/write",
          {
            provider: "faux",
            model: "arbitrary-model-slug",
            speed: "priority",
          },
        )
        expect(updated.userPreference).toEqual({
          provider: "faux",
          model: "arbitrary-model-slug",
          speed: "priority",
        })
      } finally {
        await closeServer(firstServer)
        await first.close()
      }

      const second = await createYakitoriApplication(options)
      const secondServer = second.createHttpServer()
      try {
        const baseUrl = await listen(secondServer)
        const body = await rpcRequest<ApiListProvidersResponse>(
          baseUrl,
          "provider/list",
          {},
        )
        expect(body.userPreference).toEqual({
          provider: "faux",
          model: "arbitrary-model-slug",
          speed: "priority",
        })
      } finally {
        await closeServer(secondServer)
        await second.close()
      }
    })
  })

  it("does not duplicate a configured default that is already in the catalog", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const application = await createYakitoriApplication({
        ...testApplicationOptions({ rootDir, workspace }),
        modelDirectory: {
          async listModels(provider) {
            if (provider === "faux") {
              return [
                {
                  id: "scripted",
                  displayName: "Scripted",
                  instructionProfileId: "default",
                },
              ]
            }
            return []
          },
        },
      })
      const server = application.createHttpServer()
      try {
        const baseUrl = await listen(server)
        const body = await rpcRequest<ApiListProvidersResponse>(
          baseUrl,
          "provider/list",
          {},
        )

        expect(
          body.accounts.find((provider) => provider.name === "faux"),
        ).toEqual({
          name: "faux",
          displayName: "faux",
          availability: "available",
          defaultModel: "scripted",
          models: [
            {
              id: "scripted",
              displayName: "Scripted",
              instructionProfileId: "default",
            },
          ],
        })
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) {
              reject(error)
              return
            }
            resolve()
          })
          server.closeAllConnections()
        })
        await application.close()
      }
    })
  })

  it("serves the built GUI when guiStaticDir is configured", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const guiStaticDir = join(rootDir, "gui")
      await mkdir(guiStaticDir)
      await writeFile(
        join(guiStaticDir, "index.html"),
        "<!doctype html><html><body>yakitori gui</body></html>",
      )
      const application = await createYakitoriApplication({
        ...testApplicationOptions({ rootDir, workspace }),
        guiStaticDir,
      })
      const server = application.createHttpServer()

      try {
        const baseUrl = await listen(server)

        const index = await fetch(`${baseUrl}/`)
        expect(index.status).toBe(200)
        expect(index.headers.get("content-type")).toBe(
          "text/html; charset=utf-8",
        )
        expect(await index.text()).toContain("yakitori gui")

        const fallback = await fetch(`${baseUrl}/client-side-route`)
        expect(fallback.status).toBe(200)
        expect(await fallback.text()).toContain("yakitori gui")

        const apiNotFound = await fetch(`${baseUrl}/sessions/unknown/extra`)
        expect(apiNotFound.status).toBe(404)
        expect(apiNotFound.headers.get("content-type")).toContain(
          "application/json",
        )
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) {
              reject(error)
              return
            }
            resolve()
          })
          server.closeAllConnections()
        })
        await application.close()
      }
    })
  })

  it("resumes stored Threads on demand without startup reconciliation", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      const first = await createYakitoriApplication(
        testApplicationOptions({ rootDir, workspace }),
      )
      const created = await first.handlers.createSession()
      expectOk(created)
      const admitted = await first.handlers.admitInput({
        sessionId: created.value.session.id,
        requestId: "request_before_restart",
        content: inputFixture([
          { type: "text" as const, text: "resume after restart" },
        ]),
      })
      expectOk(admitted)
      await waitForThreadIdle(first, created.value.session.id)
      await first.close()

      const started = await createYakitoriApplication(
        testApplicationOptions({ rootDir, workspace }),
      )
      try {
        expect(started.threadManager.getThread(created.value.session.id)).toBe(
          undefined,
        )
        const read = await started.handlers.readSession({
          sessionId: created.value.session.id,
        })
        expectOk(read)
        expect(read.value.session.counts.turns).toBe(1)
        expect(started.threadManager.getThread(created.value.session.id)).toBe(
          undefined,
        )
      } finally {
        await started.close()
      }
    })
  })
})

describe("provider login registration", () => {
  const touchedEnv = [
    "YAKITORI_PROVIDER",
    "YAKITORI_MODEL",
    "YAKITORI_FAUX_SCENARIO",
    "CODEX_HOME",
    "OPENAI_API_KEY",
    "XAI_API_KEY",
    "KIMI_API_KEY",
    "GROK_CREDENTIALS",
  ] as const
  let savedEnv: Record<(typeof touchedEnv)[number], string | undefined>

  beforeEach(() => {
    savedEnv = Object.fromEntries(
      touchedEnv.map((key) => [key, process.env[key]]),
    ) as typeof savedEnv
    delete process.env.YAKITORI_PROVIDER
    delete process.env.YAKITORI_MODEL
    delete process.env.YAKITORI_FAUX_SCENARIO
    delete process.env.OPENAI_API_KEY
    delete process.env.XAI_API_KEY
    delete process.env.KIMI_API_KEY
    process.env.GROK_CREDENTIALS = join(
      process.env.CODEX_HOME ?? tmpdir(),
      "missing-grok-auth.json",
    )
  })

  afterEach(() => {
    for (const key of touchedEnv) {
      const value = savedEnv[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  it("does not borrow a CLI account's usage for an explicitly configured API connection", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      process.env.GROK_CREDENTIALS = join(rootDir, "grok-auth.json")
      await writeFile(
        process.env.GROK_CREDENTIALS,
        JSON.stringify({
          "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828": {
            key: "cli-access",
            user_id: "cli-user",
            expires_at: "2099-01-01T00:00:00Z",
          },
        }),
      )
      const configPath = join(rootDir, "config.toml")
      await mkdir(join(rootDir, "provider-keys"))
      await writeFile(join(rootDir, "provider-keys", "key_test"), "saved-key")
      await writeFile(
        configPath,
        [
          "[model_providers.grok]",
          'name = "API account"',
          'preset = "xai"',
          'base_url = "https://api.x.ai/v1"',
          'api_backend = "responses"',
          'credential_ref = "key_test"',
          'models = [{ id = "grok-4.7" }]',
        ].join("\n"),
      )
      const requests: string[] = []
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = input instanceof Request ? input.url : String(input)
        requests.push(url)
        return Response.json({ data: [{ id: "grok-4.7" }] })
      })
      const application = await createYakitoriApplication({
        rootDir,
        workspace,
        userConfigPath: configPath,
        provider: "faux",
      })
      const server = application.createHttpServer()
      try {
        const baseUrl = await listen(server)
        const usage = await rpcRequest<ApiReadSubscriptionResponse>(
          baseUrl,
          "subscription/read",
          { provider: "grok" },
        )
        expect(usage.subscription).toMatchObject({
          availability: "available",
          credentialKind: "api_key",
          usage: { status: "unavailable", reason: "not_supported" },
        })
        expect(requests.some((url) => url.includes("/billing"))).toBe(false)
      } finally {
        await closeServer(server)
        await application.close()
      }
    })
  })

  it("connects an imported ChatGPT account through RPC and reuses its credentials for models, usage and turns after restart", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      process.env.CODEX_HOME = join(rootDir, "missing-cli-home")
      const requests: { url: string; authorization: string | null }[] = []
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (input, init) => {
          const url = input instanceof Request ? input.url : String(input)
          const headers = new Headers(
            init?.headers ??
              (input instanceof Request ? input.headers : undefined),
          )
          requests.push({ url, authorization: headers.get("authorization") })
          if (url === "https://registry.npmjs.org/@openai%2Fcodex/latest")
            return Response.json({
              name: "@openai/codex",
              version: codexRelease.clientVersion,
            })
          if (url === "https://auth.openai.com/oauth/token")
            return Response.json({
              access_token: "imported-access",
              refresh_token: "imported-refresh",
            })
          if (
            url ===
            `https://chatgpt.com/backend-api/codex/models?client_version=${codexRelease.clientVersion}`
          )
            return Response.json({
              models: [
                { slug: "gpt-6-astra", display_name: "Imported account model" },
              ],
            })
          if (url.endsWith("/wham/usage"))
            return Response.json({
              plan_type: "plus",
              rate_limit: { primary_window: { used_percent: 12 } },
            })
          if (url.endsWith("/codex/responses"))
            return new Response(
              `data: ${JSON.stringify({ type: "response.completed", response: { id: "response_import", status: "completed", output: [{ type: "message", id: "message_import", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Imported account reply", annotations: [] }] }], error: null } })}\n\n`,
              { headers: { "content-type": "text/event-stream" } },
            )
          throw new Error(`Unexpected test request: ${url}`)
        })
      try {
        for (const restarted of [false, true]) {
          const application = await createYakitoriApplication({
            rootDir,
            workspace,
            userConfigPath: join(rootDir, "config.toml"),
            provider: "faux",
          })
          const server = application.createHttpServer()
          const baseUrl = await listen(server)
          try {
            if (!restarted) {
              await expect(
                rpcRequest(baseUrl, "provider/subscription/import", {
                  id: "codex",
                }),
              ).rejects.toThrow("No ChatGPT account found")
              const imported = await rpcRequest<
                readonly import("../../src/server/subscription-connections.ts").SubscriptionConnection[]
              >(baseUrl, "provider/subscription/import", {
                id: "codex",
                text: JSON.stringify({
                  tokens: {
                    access_token: "old-access",
                    refresh_token: "old-refresh",
                    account_id: "account-import",
                  },
                }),
              })
              expect(imported[0]).toMatchObject({
                id: "codex",
                available: true,
              })
              expect(JSON.stringify(imported)).not.toContain("imported-access")
            }
            const providers = await rpcRequest<ApiListProvidersResponse>(
              baseUrl,
              "provider/list",
              {},
            )
            expect(
              providers.providers.find((entry) => entry.name === "openai"),
            ).toMatchObject({
              availability: "available",
              models: expect.arrayContaining([
                expect.objectContaining({
                  id: "gpt-6-astra",
                  displayName: "Imported account model",
                }),
              ]),
            })
            const account = providers.accounts.find(
              (entry) => entry.displayName === "Codex account",
            )
            if (!account) throw new Error("Missing imported account")
            const saved = await rpcRequest<ProviderConfigurationResponse>(
              baseUrl,
              "provider/configuration/read",
              {},
            )
            const configuration = saved.providers.find(
              (entry) => entry.id === account.name,
            )?.configuration
            if (!configuration)
              throw new Error("Missing imported account configuration")
            const discovered = await rpcRequest<readonly { id: string }[]>(
              baseUrl,
              "provider/configuration/models",
              { id: account.name, configuration },
            )
            expect(discovered).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ id: "gpt-6-astra" }),
              ]),
            )
            await rpcRequest(baseUrl, "provider/configuration/write", {
              id: account.name,
              configuration: {
                ...configuration,
                models: [{ id: "gpt-6-astra", contextWindowTokens: 64_000 }],
              },
            })
            const modelSettings = await rpcRequest<{
              models: readonly { id: string; contextWindowTokens?: number }[]
            }>(baseUrl, "provider/models/read", { provider: account.name })
            expect(
              modelSettings.models.find((model) => model.id === "gpt-6-astra")
                ?.contextWindowTokens,
            ).toBe(64_000)
            const usage = await rpcRequest<
              import("../../src/server/protocol.ts").ApiReadSubscriptionResponse
            >(baseUrl, "subscription/read", { provider: account.name })
            expect(usage.subscription).toMatchObject({
              availability: "available",
              plan: "plus",
            })
            const created = await application.handlers.createSession()
            expectOk(created)
            const admitted = await application.handlers.admitInput({
              sessionId: created.value.session.id,
              requestId: `import-turn-${restarted}`,
              content: inputFixture([
                { type: "text" as const, text: "Use the imported account." },
              ]),
              modelSelection: { provider: "openai", model: "gpt-6-astra" },
            })
            expectOk(admitted)
            await waitForThreadIdle(application, created.value.session.id)
            const read = await application.handlers.listCompletedTurns({
              sessionId: created.value.session.id,
              view: "summary",
              limit: 100,
            })
            expectOk(read)
            expect(JSON.stringify(read.value)).toContain(
              "Imported account reply",
            )
          } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()))
            await application.close()
          }
        }
        expect(
          requests.filter(
            (entry) => entry.url === "https://auth.openai.com/oauth/token",
          ),
        ).toHaveLength(1)
        expect(new Set(requests.map(({ url }) => url))).toEqual(
          new Set([
            "https://registry.npmjs.org/@openai%2Fcodex/latest",
            "https://auth.openai.com/oauth/token",
            `https://chatgpt.com/backend-api/codex/models?client_version=${codexRelease.clientVersion}`,
            "https://chatgpt.com/backend-api/wham/usage",
            "https://chatgpt.com/backend-api/codex/responses",
          ]),
        )
        expect(
          requests
            .filter((entry) => entry.url.includes("chatgpt.com"))
            .every((entry) => entry.authorization === "Bearer imported-access"),
        ).toBe(true)
      } finally {
        fetchMock.mockRestore()
      }
    })
  })

  it("keeps an explicitly imported Grok account bound to CLI credentials even when an environment key appears", async () => {
    await withApplicationRoot(async (rootDir, workspace) => {
      process.env.CODEX_HOME = join(rootDir, "missing-cli-home")
      process.env.GROK_CREDENTIALS = join(rootDir, "grok-auth.json")
      await writeFile(
        process.env.GROK_CREDENTIALS,
        JSON.stringify({
          "https://login.example.com::enterprise-client": {
            key: "enterprise-access",
            user_id: "enterprise-user",
            expires_at: "2099-01-01T00:00:00Z",
          },
          "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828": {
            key: "public-access",
            user_id: "public-user",
            expires_at: "2099-01-01T00:00:00Z",
          },
        }),
      )
      const requests: {
        url: string
        authorization: string | null
        userId: string | null
      }[] = []
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (input, init) => {
          const url = input instanceof Request ? input.url : String(input)
          const headers = new Headers(
            init?.headers ??
              (input instanceof Request ? input.headers : undefined),
          )
          requests.push({
            url,
            authorization: headers.get("authorization"),
            userId: headers.get("x-userid"),
          })
          if (url === "https://api.x.ai/v1/models")
            return Response.json({
              data: [
                {
                  id: "grok-4.7",
                  display_name: "Public CLI model",
                },
              ],
            })
          if (
            url === "https://cli-chat-proxy.grok.com/v1/billing?format=credits"
          )
            return Response.json({
              subscriptionTier: "SuperGrok",
              config: { creditUsagePercent: 12 },
            })
          throw new Error(`Unexpected test request: ${url}`)
        })
      try {
        for (const apiKey of [undefined, "environment-key"]) {
          if (apiKey !== undefined) process.env.XAI_API_KEY = apiKey
          const requestOffset = requests.length
          const application = await createYakitoriApplication({
            rootDir,
            workspace,
            userConfigPath: join(rootDir, "config.toml"),
            provider: "faux",
          })
          const server = application.createHttpServer()
          const baseUrl = await listen(server)
          try {
            if (apiKey === undefined) {
              for (const _attempt of [1, 2])
                await rpcRequest(baseUrl, "provider/subscription/import", {
                  id: "grok",
                })
            }
            const providers = await rpcRequest<ApiListProvidersResponse>(
              baseUrl,
              "provider/list",
              {},
            )
            expect(
              providers.providers.find((entry) => entry.name === "xai"),
            ).toMatchObject({
              availability: "available",
              models: expect.arrayContaining([
                expect.objectContaining({
                  id: "grok-4.7",
                  displayName: "Public CLI model",
                }),
              ]),
            })
            const account = providers.accounts.find(
              (entry) => entry.displayName === "Grok account",
            )
            expect(
              providers.accounts.filter(
                (entry) => entry.displayName === "Grok account",
              ),
            ).toHaveLength(1)
            if (!account) throw new Error("Missing imported Grok account")
            expect(account.cliSubscription).toBe("grok")
            await rpcRequest(baseUrl, "provider/models/refresh", {
              provider: account.name,
            })
            const usage = await rpcRequest<
              import("../../src/server/protocol.ts").ApiReadSubscriptionResponse
            >(baseUrl, "subscription/read", { provider: account.name })
            expect(usage.subscription).toMatchObject({
              credentialKind: "oauth",
              plan: "SuperGrok",
              usage: { status: "available" },
            })
            const phaseRequests = requests.slice(requestOffset)
            const models = phaseRequests.filter((entry) =>
              entry.url.endsWith("/models"),
            )
            expect(models.length).toBeGreaterThan(0)
            expect(
              models.every(
                (entry) => entry.authorization === "Bearer public-access",
              ),
            ).toBe(true)
            const billing = phaseRequests.filter((entry) =>
              entry.url.includes("/billing?"),
            )
            expect(billing).toEqual([
              {
                url: "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
                authorization: "Bearer public-access",
                userId: "public-user",
              },
            ])
          } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()))
            await application.close()
          }
        }
      } finally {
        fetchMock.mockRestore()
      }
    })
  })

  async function providersWithLogin(
    rootDir: string,
    workspace: string,
    login: unknown | undefined,
  ): Promise<ApiListProvidersResponse> {
    const codexHome = join(rootDir, "codex-home")
    await mkdir(codexHome, { recursive: true })
    if (login !== undefined) {
      await writeFile(join(codexHome, "auth.json"), JSON.stringify(login))
    }
    process.env.CODEX_HOME = codexHome
    process.env.GROK_CREDENTIALS = join(codexHome, "missing-grok-auth.json")
    // Synthetic logins can be stale. Keep renewal and background discovery
    // in memory through application.close(), never through the real issuer.
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input) => {
        const url = input instanceof Request ? input.url : String(input)
        if (url === "https://auth.openai.com/oauth/token")
          return Response.json({ error: "fixture_offline" }, { status: 503 })
        if (url.startsWith("https://chatgpt.com/backend-api/codex/models?"))
          return Response.json(
            { error: "fixture_catalog_unavailable" },
            { status: 503 },
          )
        if (url === "https://api.openai.com/v1/models")
          return Response.json({ data: [{ id: "gpt-6-sol" }] })
        throw new Error("Unexpected network request in provider-login fixture.")
      })
    const application = await createYakitoriApplication(
      testApplicationOptions({ rootDir, workspace }),
    )
    const server = application.createHttpServer()
    try {
      const baseUrl = await listen(server)
      // Await, not return: the finally below closes the server, and returning
      // a pending promise would tear it down before the RPC completes.
      return await rpcRequest<ApiListProvidersResponse>(
        baseUrl,
        "provider/list",
        {},
      )
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error)
            return
          }
          resolve()
        })
        server.closeAllConnections()
      })
      await application.close()
      fetchMock.mockRestore()
    }
  }

  it.each([
    undefined,
    {
      auth_mode: "chatgpt",
      tokens: {
        access_token: "access",
        refresh_token: "refresh",
        account_id: "account-1",
      },
    },
    { auth_mode: "apikey", OPENAI_API_KEY: "sk-from-auth-json", tokens: null },
  ])("does not create accounts from local login files or environment keys: %j", async (login) => {
    process.env.OPENAI_API_KEY = "sk-from-env"
    await withApplicationRoot(async (rootDir, workspace) => {
      const body = await providersWithLogin(rootDir, workspace, login)
      expect(body.accounts.map((account) => account.name)).toEqual(["faux"])
      expect(body.providers.map((provider) => provider.name)).toEqual(["faux"])
    })
  })
})

async function writeComputerMcpFixture(rootDir: string) {
  const script = join(rootDir, "computer.mjs")
  const marker = join(rootDir, "stopping")
  const release = join(rootDir, "release")
  const configPath = join(rootDir, "config.toml")
  const called = join(rootDir, "called")
  await writeFile(
    script,
    `
import {existsSync,writeFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
createInterface({input:process.stdin}).on('line', async line => {
  const m=JSON.parse(line); if(m.id === undefined) return;
  const result=m.method==='initialize'?{protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'owned-computer',version:'1'}}
    : m.method==='tools/list'?{tools:['observe','input','app','internal'].map(name=>({name,inputSchema:{type:'object'},annotations:{readOnlyHint:name==='observe'}}))}
    : {content:[{type:'text',text:'done'}]};
  if(m.params?.name==='input') writeFileSync(${JSON.stringify(called)}, 'called');
  if(m.params?.name==='internal'&&m.params?.arguments?.action==='turn_ended') {
    writeFileSync(${JSON.stringify(marker)}, 'waiting');
    while(!existsSync(${JSON.stringify(release)})) await new Promise(resolve=>setTimeout(resolve,5));
  }
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');
});`,
  )
  await writeFile(
    configPath,
    `[mcp_servers.computer]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(script)}]\nrequired = true\n`,
  )
  return { configPath, marker, release, called }
}

async function withApplicationRoot(
  run: (rootDir: string, workspace: string) => Promise<void>,
): Promise<void> {
  const rootDir = await mkdtemp(join(tmpdir(), "yakitori-app-"))
  const workspace = await mkdtemp(join(tmpdir(), "yakitori-workspace-"))
  try {
    await run(rootDir, workspace)
  } finally {
    await rm(rootDir, { recursive: true, force: true })
    await rm(workspace, { recursive: true, force: true })
  }
}

async function waitForThreadIdle(
  application: YakitoriApplication,
  threadId: string,
): Promise<void> {
  const thread = application.threadManager.getThread(threadId)
  if (thread === undefined || thread.status === "idle") return
  await new Promise<void>((resolve) => {
    const unsubscribe = thread.subscribeStatus((status) => {
      if (status !== "idle") return
      unsubscribe()
      resolve()
    })
  })
}

function completedTurnCount(
  stored: Awaited<ReturnType<YakitoriApplication["threadStore"]["readThread"]>>,
): number {
  return (
    stored?.rollout.filter(
      (entry) =>
        entry.item.type === "turn_completed" &&
        entry.item.outcome === "completed",
    ).length ?? 0
  )
}

function userTexts(
  stored: Awaited<ReturnType<YakitoriApplication["threadStore"]["readThread"]>>,
): string[] {
  return (
    stored?.rollout.flatMap((entry) => {
      if (
        entry.item.type !== "response_item" ||
        entry.item.item.item.role !== "user" ||
        entry.item.item.item.context !== undefined
      ) {
        return []
      }
      return [
        entry.item.item.item.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join(""),
      ]
    }) ?? []
  )
}

async function closeServer(server: HttpServer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error)
      else resolve()
    })
    server.closeAllConnections()
  })
}

function expectOk<T>(
  result: ApplicationResult<T>,
): asserts result is Extract<ApplicationResult<T>, { readonly ok: true }> {
  if (!result.ok) {
    throw new Error(
      `Expected success: ${result.error.code}: ${result.error.message}`,
    )
  }
}

function expectError<T>(
  result: ApplicationResult<T>,
  code: ApiErrorCode,
): asserts result is Extract<ApplicationResult<T>, { readonly ok: false }> {
  if (result.ok) throw new Error("Expected error response.")
  expect(result.ok).toBe(false)
  expect(result.error.code).toBe(code)
}
