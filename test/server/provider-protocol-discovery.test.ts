import { createServer } from "node:http"
import { afterEach, expect, it, onTestFinished, vi } from "vitest"
import type { ProviderConfiguration } from "../../src/protocol/providers.ts"
import { SessionConfiguration } from "../../src/runtime/session-configuration.ts"
import { createConfiguredProvider } from "../../src/server/configured-provider.ts"
import { requireConfiguredModels } from "../../src/server/provider-configuration.ts"
import { discoverProviderModels } from "../../src/server/provider-model-discovery.ts"

afterEach(() => vi.unstubAllGlobals())

it("keeps Kimi Code account capabilities bound to the selected wire API", async () => {
  await catalogEndpoint({
    data: [
      {
        id: "account-responses",
        protocol: "response",
        limit: { context: 640_000 },
        modalities: { input: ["text", "image"] },
        reasoning: { effort: { valid: ["high", "max"], default: "high" } },
        tools: { dynamic_load: true },
      },
      { id: "account-chat", protocol: "anthropic", supports_tool_use: false },
    ],
  })
  const config = {
    service: "kimi-code",
    name: "Kimi Code",
    wireApi: "openai_responses",
    baseURL: "https://api.kimi.com/coding/v1",
    models: [],
  } as const
  const models = await discoverProviderModels(config, "fixture")
  expect(models.map(({ id }) => id)).toEqual(["account-responses"])
  const provider = createConfiguredProvider(
    "kimi",
    { ...config, models },
    "fixture",
  )
  expect(
    provider.models.resolve({ provider: "kimi", model: "account-responses" }),
  ).toMatchObject({
    instructionProfileId: "kimi-code",
    inputModalities: ["text", "image"],
    defaultEffort: "high",
    supportsNativeToolSearch: false,
  })
  const messages = { ...config, wireApi: "anthropic_messages" } as const
  const catalog = requireConfiguredModels(
    await discoverProviderModels(messages, "fixture"),
  )
  expect(catalog.map(({ id }) => id)).toEqual(["account-chat"])
  const chat = createConfiguredProvider(
    "kimi",
    { ...messages, models: catalog },
    "fixture",
  )
  expect(
    chat.models.resolve({ provider: "kimi", model: "account-chat" }).toolPolicy,
  ).toBe("chat_only")
})

it("honors a DeepSeek account restriction even for a known Messages model", async () => {
  const requests = await catalogEndpoint({
    data: [
      {
        id: "deepseek-flash",
        api_capabilities: {
          anthropic_messages: { tool_update: "leading-only" },
        },
      },
    ],
  })
  const config = {
    service: "deepseek",
    name: "DeepSeek",
    wireApi: "anthropic_messages",
    baseURL: "https://api.deepseek.com/anthropic",
    models: [],
  } as const
  const models = requireConfiguredModels(
    await discoverProviderModels(config, "fixture"),
  )
  expect(requests).toEqual([
    { path: "/models", authorization: "Bearer fixture", apiKey: undefined },
  ])
  const provider = createConfiguredProvider(
    "ds",
    { ...config, models },
    "fixture",
  )
  expect(
    provider.models.resolve({ provider: "ds", model: "deepseek-flash" })
      .supportsNativeToolSearch,
  ).toBe(false)
})

it.each([
  {
    service: "glm",
    baseURL: "https://api.z.ai/api/paas/v4/",
    model: "glm-5.2",
  },
  {
    service: "minimax",
    baseURL: "https://api.minimax.io/v1",
    model: "MiniMax-M3.1-Flash",
  },
])("keeps reported $service capabilities ahead of exact preset defaults", async ({
  service,
  baseURL,
  model,
}) => {
  await catalogEndpoint({
    data: [
      {
        id: model,
        context_length: 32_000,
        max_output_tokens: 4_000,
        input_modalities: ["text"],
        supported_reasoning_efforts: ["low", "max"],
      },
      { id: `${model}-unknown` },
    ],
  })
  const configuration: ProviderConfiguration = {
    name: "Personal",
    service,
    wireApi: "openai_chat_completions",
    baseURL,
    models: [],
  }
  const models = await discoverProviderModels(configuration, "test-key")
  expect(models.map((entry) => entry.id)).toEqual([model, `${model}-unknown`])
  expect(models[0]).toMatchObject({
    contextWindowTokens: 32_000,
    maxOutputTokens: 4_000,
    inputModalities: ["text"],
    efforts: ["low", "max"],
    defaultEffort: "max",
  })
  expect(models[1]?.inputModalities).toBeUndefined()
  const provider = createConfiguredProvider(
    "personal",
    { ...configuration, models },
    "test-key",
  )
  onTestFinished(() => provider.close?.())
  expect(
    provider.models.resolve({ provider: "personal", model }),
  ).toMatchObject({
    inputModalities: ["text"],
    maxOutputTokens: 4_000,
    efforts: ["low", "max"],
  })
  for (const unbound of [
    { ...configuration, baseURL: "https://relay.example/v1" },
    { ...configuration, baseURL: `${baseURL.replace(/\/$/, "")}/proxy` },
    { ...configuration, service: undefined },
  ]) {
    const { service: binding, ...rest } = unbound
    const discovered = await discoverProviderModels(
      { ...rest, ...(binding ? { service: binding } : {}) },
      "test-key",
    )
    expect(discovered[0]?.defaultEffort).toBeUndefined()
    expect(discovered[0]?.imageDetailModes).toBeUndefined()
  }
})

it.each(
  [
    {
      service: "glm",
      baseURL: "https://api.z.ai/api/paas/v4/",
      model: "glm-5.2",
    },
    {
      service: "minimax",
      baseURL: "https://api.minimax.io/v1",
      model: "MiniMax-M3.1-Flash",
    },
  ].flatMap((provider) => [
    {
      ...provider,
      state: "omitted",
      efforts: undefined,
      expectedDefault: "max",
    },
    {
      ...provider,
      state: "narrowed",
      efforts: ["low"],
      expectedDefault: undefined,
    },
    { ...provider, state: "disabled", efforts: [], expectedDefault: undefined },
  ]),
)("honors $service $state discovery efforts through configuration and the wire request", async ({
  service,
  baseURL,
  model,
  efforts,
  expectedDefault,
}) => {
  const bodies: Record<string, unknown>[] = []
  vi.stubGlobal(
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.pathname.endsWith("/models"))
        return Response.json({
          data: [
            {
              id: model,
              ...(efforts === undefined
                ? {}
                : { supported_reasoning_efforts: efforts }),
            },
          ],
        })
      bodies.push(JSON.parse(String(init?.body)))
      return new Response(
        'data: {"id":"test","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  )
  const configuration: ProviderConfiguration = {
    name: "Personal",
    service,
    wireApi: "openai_chat_completions",
    baseURL,
    models: [],
  }
  const discovered = await discoverProviderModels(configuration, "test-key")
  expect(discovered[0]?.defaultEffort).toBe(expectedDefault)
  if (efforts !== undefined) expect(discovered[0]?.efforts).toEqual(efforts)
  const models = requireConfiguredModels(discovered)
  const provider = createConfiguredProvider(
    "personal",
    { ...configuration, models },
    "test-key",
  )
  const turn = provider.startTurn({ maxAttempts: 1 })
  onTestFinished(async () => {
    await turn.close()
    await provider.close?.()
  })
  const selection = { provider: "personal", model }
  const step = SessionConfiguration.create(
    {
      selection,
      workspaceRoot: "/workspace",
      enabledTools: [],
      approvalPolicy: "always_approve",
      promptCacheKey: "discovered-efforts",
    },
    turn.models,
  ).resolveStep(selection, turn.models)
  expect(step.target.effort).toBe(expectedDefault)
  const events = []
  for await (const event of turn.stream({
    target: step.target,
    system: [],
    messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    tools: [],
    toolWireProtocol: "eager",
  }))
    events.push(event)
  expect(events.at(-1)?.type).toBe("response")
  expect(bodies).toHaveLength(1)
  expect(bodies[0]?.model).toBe(model)
  expect(bodies[0]?.reasoning_effort).toBe(expectedDefault)
})

it.each([
  { service: "moonshot", baseURL: "https://relay.example/v1" },
  { service: undefined, baseURL: "https://api.moonshot.ai/v1" },
])("does not apply service model restrictions to an unbound endpoint $baseURL", async (connection) => {
  await catalogEndpoint({ data: [{ id: "kimi-k2.6" }, { id: "custom-model" }] })
  const models = await discoverProviderModels(
    {
      name: "moonshot",
      preset: "moonshot",
      ...(connection.service === undefined
        ? {}
        : { service: connection.service }),
      baseURL: connection.baseURL,
      wireApi: "openai_responses",
      models: [],
    },
    "test-key",
  )
  expect(models.map((model) => model.id)).toEqual(["kimi-k2.6", "custom-model"])
})

it("does not substitute preset models when the requested protocol differs", async () => {
  await catalogEndpoint({}, 404)
  await expect(
    discoverProviderModels(
      {
        name: "Kimi Messages",
        service: "moonshot",
        baseURL: "https://api.moonshot.ai/v1",
        wireApi: "anthropic_messages",
        models: [],
      },
      "test-key",
    ),
  ).rejects.toThrow("Model catalog returned HTTP 404")
})

it.each([
  {
    baseURL: "https://api.siliconflow.cn/v1",
    path: "/v1/models?sub_type=chat",
  },
  { baseURL: "https://relay.example/v1", path: "/v1/models" },
])("uses SiliconFlow query parameters only on its confirmed endpoint $baseURL", async ({
  baseURL,
  path,
}) => {
  const requests = await catalogEndpoint({ data: [{ id: "coder" }] })
  await discoverProviderModels(
    {
      name: "Personal",
      service: "siliconflow",
      wireApi: "openai_chat_completions",
      baseURL,
      models: [],
    },
    "test-key",
  )
  expect(requests[0]?.path).toBe(path)
})

it.each([
  {
    baseURL: "https://openrouter.ai/api/v1",
    price: { inputPerMillion: 2, outputPerMillion: 8 },
  },
  { baseURL: "https://relay.example/v1", price: undefined },
])("interprets OpenRouter prices only on its confirmed endpoint $baseURL", async ({
  baseURL,
  price,
}) => {
  await catalogEndpoint({
    data: [
      { id: "coder", pricing: { prompt: "0.000002", completion: "0.000008" } },
    ],
  })
  const models = await discoverProviderModels(
    {
      name: "Personal",
      service: "openrouter",
      wireApi: "openai_chat_completions",
      baseURL,
      models: [],
    },
    "test-key",
  )
  expect(models[0]?.pricing).toEqual(price)
})

async function catalogEndpoint(body: object, status = 200) {
  const requests: {
    path: string | undefined
    authorization: string | undefined
    apiKey: string | string[] | undefined
  }[] = []
  const server = createServer((request, response) => {
    requests.push({
      path: request.url,
      authorization: request.headers.authorization,
      apiKey: request.headers["x-api-key"],
    })
    response.writeHead(status, { "content-type": "application/json" })
    response.end(JSON.stringify(body))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing port")
  const fetch = globalThis.fetch
  vi.stubGlobal(
    "fetch",
    (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input)
      return fetch(
        `http://127.0.0.1:${address.port}${url.pathname}${url.search}`,
        init,
      )
    },
  )
  return requests
}
