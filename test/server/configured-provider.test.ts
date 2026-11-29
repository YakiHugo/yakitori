import { pngImageBase64 } from "../fixtures/images.ts"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { createRolloutAssets } from "../../src/core/rollout-assets.ts"
import { captureModelsManager } from "../../src/runtime/models/models-manager.ts"
import { prepareModelDocuments } from "../../src/runtime/models/prepare-model-document.ts"
import { createProviderRegistry } from "../../src/runtime/models/provider-registry.ts"
import { SessionConfiguration } from "../../src/runtime/session-configuration.ts"
import { createReadDocumentTool } from "../../src/runtime/tools/read-media.ts"
import { createToolRegistry } from "../../src/runtime/tools/registry.ts"
import { captureStepContext } from "../../src/runtime/tools/spec-plan.ts"
import { createConfiguredProvider } from "../../src/server/configured-provider.ts"
import { requireProviderConfiguration } from "../../src/server/provider-configuration.ts"
import { pdfFixture } from "../runtime/tools/pdf-fixture.ts"

const directories: string[] = []
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  )
})

it("keeps captured connection metadata stable while the live catalog refreshes", async () => {
  let capacity = 10_000
  const provider = createConfiguredProvider(
    "account_custom",
    {
      name: "Custom account",
      wireApi: "openai_responses",
      baseURL: "https://relay.example/v1",
      models: [{ id: "custom-model", contextWindowTokens: 10_000 }],
    },
    "fixture-key",
    {
      async loadModels() {
        return [{ id: "custom-model", contextWindowTokens: capacity }]
      },
      result() {},
    },
  )
  const captured = captureModelsManager(provider.models)
  await captured.refresh()
  const selection = { provider: "account_custom", model: "custom-model" }
  expect(captured.capacity(selection)?.contextWindowTokens).toBe(10_000)
  capacity = 20_000
  await provider.models.refresh({ force: true })
  expect(provider.models.capacity(selection)?.contextWindowTokens).toBe(20_000)
  await captured.refresh({ force: true })
  expect(captured.capacity(selection)?.contextWindowTokens).toBe(10_000)
  expect(
    captureModelsManager(provider.models).capacity(selection)
      ?.contextWindowTokens,
  ).toBe(20_000)
})

it.each([
  ["https://generativelanguage.googleapis.com/v1beta", true],
  ["https://GENERATIVELANGUAGE.GOOGLEAPIS.COM:443/v1/", true],
  ["https://relay.example/v1beta", false],
  ["https://generativelanguage.googleapis.com/proxy/v1beta", false],
  ["https://generativelanguage.googleapis.com/v1beta/openai", false],
] as const)("enables Interactions PDF input only at its documented endpoint %s", async (baseURL, nativePdf) => {
  const provider = createConfiguredProvider(
    "custom-account",
    {
      name: "Gemini account",
      service: "gemini",
      wireApi: "gemini_interactions",
      baseURL,
      models: [{ id: "gemini-3.8-flash", inputModalities: ["text", "image"] }],
    },
    "test-key",
  )
  expect(provider.info.capabilities.nativePdf).toBe(nativePdf)
  await provider.close?.()
})

it.each([
  {
    preset: "openai",
    wireApi: "openai_responses",
    baseURL: "https://api.openai.com/v1",
    nativePdf: true,
  },
  {
    preset: "openai",
    wireApi: "openai_responses",
    baseURL: "https://API.OPENAI.COM:443/v1/",
    nativePdf: true,
  },
  {
    preset: "anthropic",
    wireApi: "anthropic_messages",
    baseURL: "https://api.anthropic.com",
    nativePdf: true,
  },
  {
    preset: "anthropic",
    wireApi: "anthropic_messages",
    baseURL: "https://API.ANTHROPIC.COM:443/",
    nativePdf: true,
  },
  {
    preset: "openai",
    wireApi: "openai_responses",
    baseURL: "https://relay.example/v1",
    nativePdf: false,
  },
  {
    preset: "anthropic",
    wireApi: "anthropic_messages",
    baseURL: "https://relay.example",
    nativePdf: false,
  },
  {
    preset: "openai",
    wireApi: "openai_responses",
    baseURL: "https://api.openai.com/relay/v1",
    nativePdf: false,
  },
  {
    preset: "anthropic",
    wireApi: "anthropic_messages",
    baseURL: "https://api.anthropic.com:444",
    nativePdf: false,
  },
  {
    preset: "openai",
    wireApi: "openai_responses",
    baseURL: "http://api.openai.com/v1",
    nativePdf: false,
  },
  {
    preset: "openai",
    wireApi: "openai_responses",
    baseURL: "https://api.openai.com/v1//",
    nativePdf: false,
  },
  {
    preset: "openai",
    wireApi: "openai_chat_completions",
    baseURL: "https://api.openai.com/v1",
    nativePdf: false,
  },
  {
    preset: "openai",
    wireApi: "openai_chat_completions",
    baseURL: "https://api.openai.com/v1",
    model: "gpt-5",
    nativePdf: true,
  },
  {
    preset: "openai",
    wireApi: "openai_chat_completions",
    baseURL: "https://relay.example/v1",
    model: "gpt-5",
    nativePdf: false,
  },
  {
    preset: "gemini",
    wireApi: "gemini_generate_content",
    baseURL: "https://generativelanguage.googleapis.com/v1beta",
    model: "gemini-3.8-flash",
    nativePdf: true,
  },
  {
    preset: "gemini",
    wireApi: "gemini_generate_content",
    baseURL: "https://GENERATIVELANGUAGE.GOOGLEAPIS.COM:443/v1beta/",
    model: "gemini-3.1-pro-preview",
    nativePdf: true,
  },
  {
    preset: "gemini",
    wireApi: "gemini_generate_content",
    baseURL: "https://generativelanguage.googleapis.com/v1beta",
    model: "gemini-2.5-pro",
    nativePdf: false,
  },
  {
    preset: "gemini",
    wireApi: "gemini_generate_content",
    baseURL: "https://generativelanguage.googleapis.com/v1beta",
    model: "gemini-3-custom-alias",
    nativePdf: false,
  },
  {
    preset: "gemini",
    wireApi: "gemini_generate_content",
    baseURL: "https://relay.example/v1beta",
    model: "gemini-3.8-flash",
    nativePdf: false,
  },
  {
    wireApi: "gemini_generate_content",
    baseURL: "https://generativelanguage.googleapis.com/v1beta",
    model: "gemini-3.8-flash",
    nativePdf: false,
  },
  {
    preset: "openai",
    wireApi: "openai_chat_completions",
    baseURL: "https://api.openai.com/v1",
    model: "gpt-6-sol",
    effort: "none",
    nativePdf: true,
  },
  {
    preset: "openai",
    wireApi: "openai_chat_completions",
    baseURL: "https://api.openai.com/v1",
    model: "gpt-6-sol",
    effort: "medium",
    nativePdf: false,
  },
  {
    preset: "openai",
    wireApi: "openai_chat_completions",
    baseURL: "https://api.openai.com/v1",
    model: "gpt-6-sol",
    nativePdf: false,
  },
  {
    preset: "openai",
    wireApi: "openai_chat_completions",
    baseURL: "https://api.openai.com/v1",
    model: "gpt-6-luna",
    effort: "none",
    nativePdf: true,
  },
  {
    preset: "openai",
    wireApi: "openai_chat_completions",
    baseURL: "https://api.openai.com/v1",
    model: "gpt-6-astra",
    nativePdf: false,
  },
  {
    preset: "openai",
    wireApi: "openai_chat_completions",
    baseURL: "https://api.openai.com/v1",
    model: "gpt-5.1-codex",
    nativePdf: false,
  },
  {
    preset: "anthropic",
    wireApi: "openai_responses",
    baseURL: "https://api.anthropic.com",
    nativePdf: false,
  },
  {
    wireApi: "openai_responses",
    baseURL: "https://api.openai.com/v1",
    nativePdf: false,
  },
] as const)("projects native PDFs only for confirmed endpoints ($wireApi, $baseURL, native=$nativePdf)", async (connection) => {
  const directory = await mkdtemp(join(tmpdir(), "yakitori-endpoint-pdf-"))
  directories.push(directory)
  const assets = createRolloutAssets(directory, {
    withMutationLease: async (id, mutate) => {
      await mkdir(join(directory, "rollouts", id), { recursive: true })
      return mutate()
    },
  })
  const bytes = pdfFixture(["Persisted report"])
  const saved = await assets.saveToolFile(
    "rollout_pdf",
    "call_pdf",
    "report.pdf",
    bytes,
  )
  const model = "model" in connection ? connection.model : "pdf-model"
  // A familiar editable connection ID must not establish vendor capabilities.
  const provider = createConfiguredProvider(
    "openai",
    {
      name: "Editable connection",
      ...("preset" in connection
        ? { preset: connection.preset, service: connection.preset }
        : {}),
      wireApi: connection.wireApi,
      baseURL: connection.baseURL,
      models: [{ id: model, inputModalities: ["text", "image"] }],
    },
    "test-key",
  )
  const client = createProviderRegistry({ openai: provider }).createClient()
  const turn = client.startTurn("openai")
  const registry = createToolRegistry([])
  const selection = {
    provider: "openai",
    model,
    ...("effort" in connection ? { effort: connection.effort } : {}),
  }
  const configuration = SessionConfiguration.create(
    {
      selection,
      workspaceRoot: directory,
      enabledTools: [],
      approvalPolicy: "always_approve",
      promptCacheKey: "endpoint-pdf",
    },
    provider.models,
  ).resolveStep(selection, provider.models)
  const step = captureStepContext({
    registry,
    configuration,
    ...(turn.wireApi === undefined ? {} : { wireApi: turn.wireApi }),
    nativePdf: turn.nativePdf === true,
  })
  try {
    const media = await prepareModelDocuments(
      [
        {
          type: "document",
          mediaType: "application/pdf",
          name: "report.pdf",
          sizeBytes: bytes.length,
          file: saved.reference,
        },
      ],
      assets,
      step.documentReading,
    )
    if (connection.nativePdf) {
      expect(media.documents).toEqual([
        {
          type: "document",
          name: "report.pdf",
          mediaType: "application/pdf",
          sizeBytes: bytes.length,
          file: saved.reference,
        },
      ])
      expect(media.images).toEqual([])
    } else {
      expect(media.documents).toEqual([])
      expect(media.images).toMatchObject([
        { type: "image", mediaType: "image/jpeg", data: expect.any(String) },
      ])
    }
  } finally {
    await step.toolRouter.release()
    await registry.dispose()
    await client.close()
  }
})

it.each([
  {
    id: "openai-work",
    preset: "openai",
    wireApi: "openai_responses",
    modalities: ["text", "image"],
    block: "input_image",
  },
  {
    id: "claude-work",
    preset: "anthropic",
    wireApi: "anthropic_messages",
    modalities: ["text", "image"],
    block: "image",
  },
  {
    id: "openai",
    wireApi: "openai_responses",
    modalities: ["text", "image"],
    block: "input_image",
  },
  {
    id: "openai-chat",
    preset: "openai",
    wireApi: "openai_chat_completions",
    modalities: ["text", "image"],
    block: "image_url",
  },
  {
    id: "text-openai",
    preset: "openai",
    wireApi: "openai_responses",
    modalities: ["text"],
    block: "text",
  },
] as const)("uses PDF fallback for $id's overridden endpoint", async (connection) => {
  const bodies: string[] = []
  const endpoint = createServer(async (request, response) => {
    let body = ""
    for await (const chunk of request) body += chunk
    bodies.push(body)
    response.writeHead(200, { "content-type": "text/event-stream" })
    if (connection.wireApi === "openai_chat_completions") {
      response.end(
        'data: {"id":"completion","choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":null}]}\n\ndata: {"id":"completion","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      )
    } else {
      const events =
        connection.wireApi === "openai_responses"
          ? [
              {
                type: "response.completed",
                response: {
                  id: "response_pdf",
                  status: "completed",
                  output: [],
                  usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
                },
              },
            ]
          : [
              {
                type: "message_start",
                message: {
                  id: "message_pdf",
                  type: "message",
                  role: "assistant",
                  model: "pdf-model",
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 1, output_tokens: 0 },
                },
              },
              {
                type: "message_delta",
                delta: { stop_reason: "end_turn", stop_sequence: null },
                usage: { output_tokens: 1 },
              },
              { type: "message_stop" },
            ]
      response.end(
        events
          .map(
            (event) =>
              `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
          )
          .join(""),
      )
    }
  })
  await new Promise<void>((resolve) => endpoint.listen(0, "127.0.0.1", resolve))
  const directory = await mkdtemp(join(tmpdir(), "yakitori-provider-pdf-"))
  directories.push(directory)
  const assets = createRolloutAssets(directory, {
    withMutationLease: async (id, mutate) => {
      await mkdir(join(directory, "rollouts", id), { recursive: true })
      return mutate()
    },
  })
  const bytes = pdfFixture(["Persisted report"])
  const saved = await assets.saveToolFile(
    "rollout_pdf",
    "call_pdf",
    "report.pdf",
    bytes,
  )
  const address = endpoint.address()
  if (!address || typeof address === "string")
    throw new Error("Missing endpoint address")
  const provider = createConfiguredProvider(
    connection.id,
    {
      name: "PDF connection",
      ...("preset" in connection
        ? { preset: connection.preset, service: connection.preset }
        : {}),
      wireApi: connection.wireApi,
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      models: [{ id: "pdf-model", inputModalities: connection.modalities }],
    },
    "test-key",
  )
  const client = createProviderRegistry({
    [connection.id]: provider,
  }).createClient()
  const turn = client.startTurn(connection.id, { maxAttempts: 1 })
  const registry = createToolRegistry([])
  const selection = { provider: connection.id, model: "pdf-model" }
  const configuration = SessionConfiguration.create(
    {
      selection,
      workspaceRoot: directory,
      enabledTools: [],
      approvalPolicy: "always_approve",
      promptCacheKey: "pdf",
    },
    provider.models,
  ).resolveStep(selection, provider.models)
  const step = captureStepContext({
    registry,
    configuration,
    ...(turn.wireApi === undefined ? {} : { wireApi: turn.wireApi }),
    nativePdf: turn.nativePdf === true,
  })
  try {
    if (connection.wireApi === "openai_chat_completions") {
      await writeFile(join(directory, "report.pdf"), bytes)
      const context = {
        workspaceRoot: directory,
        documentReading: step.documentReading,
        rolloutAssets: assets,
        rolloutId: "rollout_pdf",
        toolCallId: "call_read_pdf",
      }
      const tool = createReadDocumentTool()
      const read = await tool.execute({ path: "report.pdf" }, context)
      expect(read).toMatchObject({ ok: true, output: { format: "image" } })
      expect(read.content).toContain("selected pages: 1")
      const text = await tool.execute(
        { path: "report.pdf", format: "text" },
        context,
      )
      expect(text).toMatchObject({ ok: true, output: { format: "text" } })
      expect(text.content).toContain("Persisted report")
      await expect(
        tool.execute({ path: "report.pdf", format: "image" }, context),
      ).resolves.toMatchObject({
        ok: true,
        output: { format: "image" },
      })
    }
    const media = await prepareModelDocuments(
      [
        {
          type: "document",
          mediaType: "application/pdf",
          name: "report.pdf",
          sizeBytes: bytes.length,
          file: saved.reference,
        },
      ],
      assets,
      step.documentReading,
    )
    const events = []
    for await (const event of turn.stream({
      target: step.target,
      system: [],
      messages: [
        ...(connection.wireApi === "openai_chat_completions"
          ? [
              {
                role: "user" as const,
                content: [
                  {
                    type: "text" as const,
                    text: "Inspect the supplied image and PDF",
                  },
                  {
                    type: "image" as const,
                    mediaType: "image/png" as const,
                    data: pngImageBase64,
                  },
                ],
              },
            ]
          : []),
        {
          role: "assistant",
          content: [
            {
              type: "tool_call",
              id: "call_pdf",
              name: "pdf_source",
              input: {},
            },
          ],
        },
        {
          role: "tool",
          toolCallId: "call_pdf",
          content: [
            { type: "text", text: media.content },
            ...media.images,
            ...media.documents,
          ],
        },
      ],
      tools: [],
      toolWireProtocol: "eager",
    }))
      events.push(event)
    expect(events.at(-1)).toMatchObject({ type: "response" })
    expect(bodies).toHaveLength(1)
    if (connection.block !== "text")
      expect(bodies[0]).toContain(`"type":"${connection.block}"`)
    expect(bodies[0]).not.toContain(bytes.toString("base64"))
    expect(bodies[0]).not.toContain('"type":"input_file"')
    expect(bodies[0]).not.toContain('"type":"document"')
    if (connection.block === "text")
      expect(bodies[0]).toContain("Persisted report")
    if (connection.wireApi === "openai_chat_completions") {
      expect(bodies[0]).toContain("Rendered pages")
      expect(bodies[0]).not.toContain("tool results support text only")
      expect(JSON.parse(bodies[0] ?? "").messages).toEqual(
        expect.arrayContaining([
          {
            role: "user",
            content: [
              { type: "text", text: "Inspect the supplied image and PDF" },
              {
                type: "image_url",
                image_url: {
                  url: `data:image/png;base64,${pngImageBase64}`,
                  detail: "high",
                },
              },
            ],
          },
          expect.objectContaining({
            role: "tool",
            content: expect.stringContaining("Rendered pages"),
          }),
          {
            role: "user",
            content: [
              {
                type: "text",
                text: 'Image from tool result "call_pdf", content part 2:',
              },
              {
                type: "image_url",
                image_url: {
                  url: expect.stringMatching(/^data:image\/jpeg;base64,/),
                  detail: "high",
                },
              },
            ],
          },
        ]),
      )
    }
  } finally {
    await step.toolRouter.release()
    await registry.dispose()
    await client.close()
    endpoint.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      endpoint.close((error) => (error ? reject(error) : resolve())),
    )
  }
})

it("requires explicit opt-in for request warmup and never exposes it on compatible backends", async () => {
  for (const [baseURL, requestWarmup, expected] of [
    ["https://api.openai.com/v1", false, false],
    ["https://api.openai.com/v1", true, true],
    ["https://api.example/v1", true, false],
  ] as const) {
    const provider = createConfiguredProvider(
      "api",
      {
        name: "API",
        wireApi: "openai_responses",
        baseURL,
        requestWarmup,
        models: [],
      },
      "test",
    )
    const session = createProviderRegistry({ api: provider })
      .createClient()
      .startTurn("api")
    expect(session.warmup !== undefined).toBe(expected)
    await session.close()
  }
})

it("validates warmup policy before saving provider configuration", () => {
  const configuration = {
    name: "API",
    wireApi: "openai_responses",
    baseURL: "https://api.openai.com/v1",
    models: [],
  }
  expect(
    requireProviderConfiguration(configuration).requestWarmup,
  ).toBeUndefined()
  expect(
    requireProviderConfiguration({ ...configuration, requestWarmup: true })
      .requestWarmup,
  ).toBe(true)
  expect(() =>
    requireProviderConfiguration({ ...configuration, requestWarmup: "yes" }),
  ).toThrow("requestWarmup must be a boolean")
  expect(() =>
    requireProviderConfiguration({
      ...configuration,
      requestWarmup: true,
      baseURL: "https://chatgpt.com/backend-api/codex",
    }),
  ).toThrow("official OpenAI")
})

it.each([
  "openai_responses",
  "anthropic_messages",
  "gemini_generate_content",
  "gemini_interactions",
] as const)("sends no credential header for an unauthenticated %s account", async (wireApi) => {
  const headers: {
    authorization: string | undefined
    apiKey: string | undefined
    googleKey: string | undefined
  }[] = []
  const paths: (string | undefined)[] = []
  const endpoint = createServer(async (request, response) => {
    for await (const _chunk of request) {
      /* Drain the request before completing its response. */
    }
    headers.push({
      authorization: request.headers.authorization,
      apiKey: request.headers["x-api-key"] as string | undefined,
      googleKey: request.headers["x-goog-api-key"] as string | undefined,
    })
    paths.push(request.url)
    response.writeHead(200, { "content-type": "text/event-stream" })
    if (wireApi === "openai_responses")
      response.end(
        `data: ${JSON.stringify({ type: "response.completed", response: { id: "reply", model: "local", status: "completed", output: [], error: null } })}\n\n`,
      )
    else if (wireApi === "anthropic_messages")
      response.end(
        'event: message_start\ndata: {"type":"message_start","message":{"id":"reply","type":"message","role":"assistant","model":"local","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":0}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
      )
    else if (wireApi === "gemini_interactions")
      response.end(
        'data: {"event_type":"interaction.created","interaction":{"id":"reply","model":"local","status":"in_progress"}}\n\ndata: {"event_type":"interaction.completed","interaction":{"id":"reply","model":"local","status":"completed"}}\n\n',
      )
    else
      response.end(
        'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"OK"}]},"finishReason":"STOP"}]}\n\n',
      )
  })
  await new Promise<void>((resolve) => endpoint.listen(0, "127.0.0.1", resolve))
  const address = endpoint.address()
  if (!address || typeof address === "string")
    throw new Error("Missing address")
  const provider = createConfiguredProvider(
    "account_local",
    {
      name: "Local",
      authentication: "none",
      baseURL: `http://127.0.0.1:${address.port}`,
      wireApi,
      models: [{ id: "local" }],
    },
    "local-no-key",
  )
  const turn = provider.startTurn({ maxAttempts: 1 })
  try {
    const events = []
    for await (const event of turn.stream({
      target: {
        provider: "account_local",
        model: "local",
        instructionProfileId: "default",
      },
      system: [],
      tools: [],
      toolWireProtocol: "eager",
      messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    }))
      events.push(event)
    expect(events.at(-1)?.type).toBe("response")
    expect(headers).toEqual([
      { authorization: undefined, apiKey: undefined, googleKey: undefined },
    ])
    if (wireApi === "gemini_interactions")
      expect(paths).toEqual(["/interactions"])
  } finally {
    await turn.close()
    await provider.close?.()
    endpoint.closeAllConnections()
    await new Promise<void>((resolve) => endpoint.close(() => resolve()))
  }
})

it.each([
  [
    "minimax",
    "openai_chat_completions",
    "https://api.minimax.io/v1",
    "minimax",
    true,
  ],
  [
    "minimax",
    "openai_chat_completions",
    "https://relay.example/v1",
    undefined,
    false,
  ],
  [
    "minimax",
    "openai_responses",
    "https://api.minimax.io/v1",
    undefined,
    false,
  ],
  [
    "moonshot",
    "openai_responses",
    "https://api.moonshot.ai/v1",
    "moonshot",
    true,
  ],
  [
    "moonshot",
    "openai_responses",
    "https://relay.example/v1",
    undefined,
    false,
  ],
  [
    "moonshot",
    "openai_chat_completions",
    "https://api.moonshot.ai/v1",
    undefined,
    false,
  ],
  [
    "kimi-code",
    "anthropic_messages",
    "https://api.kimi.com/coding",
    "kimi-code",
    true,
  ],
  [
    "gemini",
    "gemini_generate_content",
    "https://generativelanguage.googleapis.com/v1beta",
    "gemini",
    true,
  ],
  [
    "gemini",
    "gemini_generate_content",
    "https://relay.example/v1beta",
    undefined,
    false,
  ],
  [
    "gemini",
    "gemini_generate_content",
    "https://generativelanguage.googleapis.com/v1",
    undefined,
    false,
  ],
  [
    "gemini",
    "gemini_interactions",
    "https://generativelanguage.googleapis.com/v1beta",
    "gemini",
    false,
  ],
  [
    "anthropic",
    "anthropic_messages",
    "https://api.anthropic.com",
    "anthropic",
    true,
  ],
  [
    "anthropic",
    "anthropic_messages",
    "https://relay.example",
    undefined,
    false,
  ],
  [
    "qwen",
    "openai_chat_completions",
    "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "qwen",
    false,
  ],
  [
    "qwen",
    "openai_chat_completions",
    "https://relay.example/v1",
    undefined,
    false,
  ],
  [
    "qwen",
    "openai_chat_completions",
    "https://dashscope.aliyuncs.com/compatible-mode/v1/other",
    undefined,
    false,
  ],
] as const)("defers image projection only for confirmed service/protocol %s %s %s", async (service, wireApi, baseURL, expectedService, deferred) => {
  const provider = createConfiguredProvider(
    "editable-account",
    {
      name: "Arbitrary account label",
      service,
      wireApi,
      baseURL,
      models: [{ id: "unknown-model", inputModalities: ["text", "image"] }],
    },
    "test-key",
  )
  const turn = createProviderRegistry({ "editable-account": provider })
    .createClient()
    .startTurn("editable-account")
  const selection = { provider: "editable-account", model: "unknown-model" }
  const configuration = SessionConfiguration.create(
    {
      selection,
      workspaceRoot: "/tmp",
      enabledTools: [],
      approvalPolicy: "always_approve",
      promptCacheKey: "image-endpoint",
    },
    provider.models,
  ).resolveStep(selection, provider.models)
  expect(turn.serviceId).toBe(expectedService)
  const step = captureStepContext({
    registry: createToolRegistry([]),
    configuration,
    ...(turn.serviceId === undefined ? {} : { serviceId: turn.serviceId }),
    ...(turn.wireApi === undefined ? {} : { wireApi: turn.wireApi }),
  })
  expect(step.deferImagePreparation).toBe(deferred)
  await turn.close()
  await provider.close?.()
})
