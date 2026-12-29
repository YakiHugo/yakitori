import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { zstdDecompressSync } from "node:zlib"
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses"
import { expect, it, onTestFinished, vi } from "vitest"
import { ThreadManager } from "../../src/core/thread-manager.ts"
import { createUserInput } from "../../src/core/user-input.ts"
import { resolveCodexAccountIdentity } from "../../src/runtime/providers/codex-credentials.ts"
import type { ModelProvider } from "../../src/runtime/models/model-provider.ts"
import { createProviderRegistry } from "../../src/runtime/models/provider-registry.ts"
import { createReadFileTool } from "../../src/runtime/tools/read-file.ts"
import { createToolRegistry } from "../../src/runtime/tools/registry.ts"
import { createTurnLoop } from "../../src/runtime/turn-loop.ts"
import { createChatGPTModelConnections } from "../../src/server/chatgpt-model-connections.ts"
import { createConfiguredProvider } from "../../src/server/configured-provider.ts"
import { createSubscriptionProvider } from "../../src/server/subscription-provider.ts"
import { MemoryThreadStore } from "../core/memory-thread-store.ts"

const models = ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra"]
const openAI = "https://api.openai.com/v1"
const codex = "https://chatgpt.com/backend-api/codex"

it.each([
  {
    model: "deepseek-flash",
    service: "deepseek",
    wireApi: "anthropic_messages",
    baseURL: "https://api.deepseek.com/anthropic",
  },
  {
    model: "gemini-3.8-flash",
    service: "gemini",
    wireApi: "gemini_interactions",
    baseURL: "https://generativelanguage.googleapis.com/v1beta",
  },
] as const)("keeps $model discovery and ordered results across a failed parallel read and retry", async ({
  model,
  ...connection
}) => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-discovery-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, "a.txt"), "first file")
  await writeFile(join(root, "b.txt"), "second file")
  const messages = connection.wireApi === "anthropic_messages"
  const rounds = [
    [{ id: "find", name: "tool_search", input: { query: "read_file" } }],
    [
      { id: "first", name: "read_file", input: { path: "a.txt" } },
      { id: "missing", name: "read_file", input: { path: "missing.txt" } },
    ],
    [{ id: "retry", name: "read_file", input: { path: "b.txt" } }],
  ]
  const bodies: {
    tools: unknown[]
    input: unknown[]
    messages: { content: unknown[] }[]
  }[] = []
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const calls = rounds[bodies.length]
    bodies.push(await new Request(url, init).json())
    const id = `response_${bodies.length}`
    const blocks = calls
      ? [
          ...(messages ? [{ type: "thinking", thinking: "check files" }] : []),
          ...calls.map(({ id, name, input }) =>
            messages
              ? { type: "tool_use", id, name, input }
              : {
                  type: "function_call",
                  id,
                  name,
                  arguments: input,
                  signature: `sig-${id}`,
                },
          ),
        ]
      : [
          messages
            ? { type: "text", text: "done" }
            : {
                type: "model_output",
                content: [{ type: "text", text: "done" }],
              },
        ]
    const events = messages
      ? [
          {
            type: "message_start",
            message: {
              id,
              content: [],
              usage: { input_tokens: 1, output_tokens: 0 },
            },
          },
          ...blocks.flatMap((content_block, index) => [
            { type: "content_block_start", index, content_block },
            { type: "content_block_stop", index },
          ]),
          {
            type: "message_delta",
            delta: { stop_reason: calls ? "tool_use" : "end_turn" },
            usage: { output_tokens: 1 },
          },
          { type: "message_stop" },
        ]
      : [
          {
            event_type: "interaction.created",
            interaction: { id, status: "in_progress" },
          },
          ...blocks.flatMap((step, index) => [
            { event_type: "step.start", index, step },
            { event_type: "step.stop", index },
          ]),
          {
            event_type: "interaction.completed",
            interaction: {
              id,
              status: calls ? "requires_action" : "completed",
            },
          },
        ]
    return new Response(
      events
        .map(
          (event) =>
            `${"type" in event ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`,
        )
        .join(""),
      { headers: { "content-type": "text/event-stream" } },
    )
  })
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
  const registry = createProviderRegistry({
    selected: createConfiguredProvider(
      "selected",
      { ...connection, name: "Fixture", models: [{ id: model }] },
      "fixture-key",
    ),
  })
  const manager = new ThreadManager({
    store: new MemoryThreadStore(),
    createTurnProcessor: () =>
      createTurnLoop({
        provider: "selected",
        model,
        modelClient: registry.createClient(),
        toolRegistry: createToolRegistry([
          { ...createReadFileTool(), exposure: "deferred" },
        ]),
      }),
  })
  onTestFinished(async () => {
    await manager.shutdown()
    await registry.close()
  })
  const thread = await manager.createThread({
    workingDirectory: root,
    mateId: "mate",
    mateRevisionId: "revision",
  })
  await thread.startIfIdle({ content: createUserInput("Read two files.") })
  await expect.poll(() => thread.agentStatus).toEqual({ completed: "done" })
  expect(bodies).toHaveLength(4)
  for (const body of bodies) expect(body.tools).toEqual(bodies[0]?.tools)
  const last = bodies.at(-1)
  if (!last) throw new Error("No continuation request")
  const history = messages
    ? last.messages.flatMap((item) => item.content)
    : last.input
  expect(history).toContainEqual(
    expect.objectContaining(
      messages
        ? { type: "thinking", thinking: "check files" }
        : { type: "function_call", signature: "sig-first" },
    ),
  )
  const results = history.filter(
    (block) =>
      typeof block === "object" &&
      block &&
      "type" in block &&
      block.type === (messages ? "tool_result" : "function_result"),
  )
  const key = messages ? "tool_use_id" : "call_id"
  expect(results).toMatchObject([
    {
      [key]: "find",
      ...(messages
        ? { content: [{ type: "tool_reference", tool_name: "read_file" }] }
        : { result: [{ type: "function", name: "read_file" }] }),
    },
    { [key]: "first" },
    { [key]: "missing", is_error: true },
    { [key]: "retry" },
  ])
  expect(JSON.stringify(results[1])).toContain("first file")
  expect(JSON.stringify(results[3])).toContain("second file")
})

it.each([
  ...models.flatMap((model) =>
    ["codex", "chatgpt-plan", "openai"].map((route) => ({ route, model })),
  ),
  { route: "relay", model: "gpt-6.2-sol" },
  { route: "xai", model: "grok-4.7" },
])("offers the expected local file tools to $model via $route", async ({
  route,
  model,
}) => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-file-tool-requests-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const bodies: ResponseCreateParamsStreaming[] = []
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(url, init)
    if (
      request.method === "GET" &&
      new URL(request.url).pathname.endsWith("/models")
    )
      return Response.json({
        models: models.map((slug) => ({
          slug,
          display_name: slug,
          visibility: "list",
          shell_type: "shell_command",
          apply_patch_tool_type: "freeform",
          input_modalities: ["text", "image"],
          supports_search_tool: true,
          model_messages: {
            instructions_template: `Instructions for ${slug}.`,
          },
        })),
      })
    bodies.push(
      request.headers.get("content-encoding") === "zstd"
        ? JSON.parse(zstdDecompressSync(await request.arrayBuffer()).toString())
        : await request.json(),
    )
    const toolCall =
      route === "xai"
        ? {
            type: "function_call",
            name: "edit_file",
            arguments: JSON.stringify({
              edits: [
                { path: "created.txt", oldString: "", newString: "created\n" },
                {
                  path: "nested/second.txt",
                  oldString: "",
                  newString: "second\n",
                },
              ],
            }),
          }
        : {
            type: "custom_tool_call",
            name: "apply_patch",
            input:
              "*** Begin Patch\n*** Add File: created.txt\n+created\n*** End Patch",
            ...(route === "chatgpt-plan" ? { namespace: "yakitori" } : {}),
          }
    const output =
      bodies.length === 1 && route !== "relay"
        ? { ...toolCall, id: "tool", call_id: "create", status: "completed" }
        : {
            id: "answer",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "done", annotations: [] }],
          }
    return new Response(
      `data: ${JSON.stringify({
        type: "response.completed",
        response: {
          id: "response",
          status: "completed",
          output: [output],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      })}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    )
  })
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
  const config = {
    name: "Selected account",
    wireApi: "openai_responses" as const,
    models: [{ id: model }],
  }
  let provider: ModelProvider | undefined
  if (route === "codex") {
    const path = join(root, "auth.json")
    await writeFile(
      path,
      JSON.stringify({
        last_refresh: new Date().toISOString(),
        tokens: {
          access_token: "test-token",
          refresh_token: "test-refresh",
          account_id: "test",
        },
      }),
    )
    const owner = await resolveCodexAccountIdentity({ path })
    if (!owner) throw new Error("Missing test account")
    provider = await createSubscriptionProvider(
      "selected",
      {
        ...config,
        baseURL: codex,
        authentication: "codex_cli",
        credentialPath: path,
        credentialOwner: owner,
      },
      join(root, "cache"),
    )
  } else if (route === "chatgpt-plan") {
    const identity = { clientId: "oaiapp_test", subject: "test" }
    provider = createChatGPTModelConnections({
      resolve: async () => ({ ...identity, accessToken: "test-token" }),
    }).provider(identity, "selected")
  } else {
    const baseURL =
      route === "xai"
        ? "https://api.x.ai/v1"
        : route === "relay"
          ? "https://relay.example/v1"
          : openAI
    provider = createConfiguredProvider(
      "selected",
      {
        ...config,
        baseURL,
        service: route === "xai" ? "xai" : "openai",
      },
      "test-key",
    )
  }
  if (!provider) throw new Error("Missing test provider")
  const registry = createProviderRegistry({ selected: provider })
  const manager = new ThreadManager({
    store: new MemoryThreadStore(),
    createTurnProcessor: () =>
      createTurnLoop({
        provider: "selected",
        model,
        modelClient: registry.createClient(),
        toolRegistry: createToolRegistry(),
      }),
  })
  onTestFinished(async () => {
    await manager.shutdown()
    await registry.close()
  })
  const thread = await manager.createThread({
    workingDirectory: root,
    mateId: "mate",
    mateRevisionId: "revision",
  })
  await thread.startIfIdle({ content: createUserInput("Create created.txt.") })
  await expect.poll(() => thread.agentStatus).toEqual({ completed: "done" })
  expect(bodies).toHaveLength(route === "relay" ? 1 : 2)
  if (route !== "relay") {
    expect(await readFile(join(root, "created.txt"), "utf8")).toBe("created\n")
    expect(bodies[1]?.input).toContainEqual(
      expect.objectContaining({
        type:
          route === "xai" ? "function_call_output" : "custom_tool_call_output",
        call_id: "create",
      }),
    )
  }
  const [body] = bodies
  expect(body?.model).toBe(model)
  const topLevel = body?.tools ?? []
  const namespace = topLevel[0]
  const tools = namespace?.type === "namespace" ? namespace.tools : topLevel
  const guidance = JSON.stringify([body?.instructions, body?.input])
  if (route === "chatgpt-plan")
    expect(body?.tools).toMatchObject([{ type: "namespace", name: "yakitori" }])
  if (route === "codex")
    expect(guidance).toContain(`Instructions for ${model}.`)
  for (const name of ["read_file", "grep", "glob", "exec_command"])
    expect(tools).toContainEqual(
      expect.objectContaining({ type: "function", name }),
    )
  const editing = tools.filter(
    (tool) =>
      "name" in tool &&
      ["apply_patch", "edit_file", "write_file"].includes(tool.name),
  )
  if (route === "xai") {
    expect(editing).toMatchObject([
      {
        type: "function",
        name: "edit_file",
        parameters: {
          required: ["edits"],
          properties: { edits: { type: "array" } },
        },
      },
    ])
    expect(guidance).toContain("empty oldString")
    expect(guidance).toContain("edits array")
    expect(await readFile(join(root, "nested/second.txt"), "utf8")).toBe(
      "second\n",
    )
    expect(guidance).not.toContain("write_file")
  } else if (route === "relay") {
    expect(editing.map((tool) => "name" in tool && tool.name).sort()).toEqual([
      "edit_file",
      "write_file",
    ])
  } else {
    expect(editing).toMatchObject([
      {
        type: "custom",
        name: "apply_patch",
        format: { type: "grammar", syntax: "lark" },
      },
    ])
  }
})
