import sharp from "sharp"
import { afterEach, expect, it, vi } from "vitest"
import {
  createChatCompletionsProvider,
  toChatCompletionsMessages,
} from "../../src/runtime/providers/chat-completions-provider.ts"
import type {
  ModelMessage,
  ModelRequest,
} from "../../src/runtime/models/model.ts"
import { prepareModelMedia } from "../../src/runtime/models/model-media.ts"
import { createProviderRegistry } from "../../src/runtime/models/provider-registry.ts"
import { SessionConfiguration } from "../../src/runtime/session-configuration.ts"
import { createToolRegistry } from "../../src/runtime/tools/registry.ts"
import { captureStepContext } from "../../src/runtime/tools/spec-plan.ts"
import { createConfiguredProvider } from "../../src/server/configured-provider.ts"
import { fixtureChatDialect } from "../fixtures/chat-dialects.ts"
import { pngImageBase64 } from "../fixtures/images.ts"

afterEach(() => vi.restoreAllMocks())

const nativeEndpoints = [
  {
    flavor: "stepfun",
    baseURL: "https://api.stepfun.com/step_plan/v1",
    model: "step-3.7",
    tokenField: "max_tokens",
  },
  {
    flavor: "mimo",
    baseURL: "https://api.xiaomimimo.com/v1",
    model: "mimo-v2.6-pro",
    tokenField: "max_completion_tokens",
  },
  {
    flavor: "sensenova",
    baseURL: "https://token.sensenova.ai/v1",
    model: "sensenova-6.8-flash-lite",
    tokenField: "max_tokens",
  },
  {
    flavor: "longcat",
    baseURL: "https://api.longcat.chat/openai/v1",
    model: "LongCat-2.5",
    tokenField: "max_tokens",
  },
  {
    flavor: "reka",
    baseURL: "https://api.reka.ai/v1",
    model: "reka-edge-2603",
    tokenField: "max_tokens",
  },
  {
    flavor: "spark",
    baseURL: "https://maas-api.cn-huabei-1.xf-yun.com/v2",
    model: "spark-x2.5",
    tokenField: "max_completion_tokens",
  },
  {
    flavor: "glm",
    baseURL: "https://api.z.ai/api/paas/v4",
    model: "glm-5.2",
    tokenField: "max_tokens",
  },
] as const

it.each(
  nativeEndpoints,
)("keeps $flavor token fields request-local and omits stream_options", async (endpoint) => {
  const bodies = captureBodies()
  const stream = createChatCompletionsProvider({
    ...endpoint,
    baseURL: `${endpoint.baseURL}/`,
    apiKey: "unused",
  })
  for (const maxOutputTokens of [1024, undefined]) {
    const events = await Array.fromAsync(
      stream({
        ...request(endpoint.model),
        ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      }),
    )
    expect(events.at(-1)).toMatchObject({ type: "response" })
  }
  expect(bodies).toHaveLength(2)
  expect(bodies[0]).toHaveProperty(endpoint.tokenField, 1024)
  for (const body of bodies) expect(body).not.toHaveProperty("stream_options")
  const otherField =
    endpoint.tokenField === "max_tokens"
      ? "max_completion_tokens"
      : "max_tokens"
  expect(bodies[0]).not.toHaveProperty(otherField)
  expect(bodies[1]).not.toHaveProperty("max_tokens")
  expect(bodies[1]).not.toHaveProperty("max_completion_tokens")
})

it.each(
  nativeEndpoints,
)("keeps generic wire fields outside the verified $flavor endpoint", async (endpoint) => {
  const bodies = captureBodies()
  for (const options of [
    { ...endpoint, baseURL: "https://relay.example/v1" },
    { ...endpoint, baseURL: `${endpoint.baseURL}?relay=1` },
    { ...endpoint, baseURL: `${endpoint.baseURL}//` },
    { ...endpoint, flavor: "generic" as const },
  ]) {
    const events = await Array.fromAsync(
      createChatCompletionsProvider({ ...options, apiKey: "unused" })({
        ...request(endpoint.model),
        maxOutputTokens: 1024,
      }),
    )
    expect(events.at(-1)).toMatchObject({ type: "response" })
  }
  expect(bodies).toHaveLength(4)
  for (const body of bodies) {
    expect(body).toMatchObject({
      max_tokens: 1024,
      stream_options: { include_usage: true },
    })
    expect(body).not.toHaveProperty("max_completion_tokens")
  }
})

it.each([
  "glm-5.3-flash",
  "glm-5.3",
  "glm-custom",
])("does not apply the GLM text dialect to %s", async (model) => {
  const bodies = captureBodies()
  const events = await Array.fromAsync(
    createChatCompletionsProvider({
      flavor: "glm",
      baseURL: "https://api.z.ai/api/paas/v4",
      model,
      apiKey: "unused",
    })(request(model)),
  )
  expect(events.at(-1)).toMatchObject({ type: "response" })
  expect(bodies[0]).toHaveProperty("stream_options", { include_usage: true })
})

it.each([
  { flavor: "generic", detail: "high" },
  { flavor: "qwen", detail: undefined },
  { flavor: "glm", detail: undefined },
  { flavor: "tencent", detail: undefined },
  { flavor: "reka", detail: undefined },
  { flavor: "mimo", detail: undefined },
] as const)("serializes $flavor detail consistently for user and tool images", ({
  flavor,
  detail,
}) => {
  const image = {
    type: "image",
    mediaType: "image/png",
    data: pngImageBase64,
  } as const
  const messages = toChatCompletionsMessages(
    [
      { role: "user", content: [image] },
      {
        role: "assistant",
        content: [
          { type: "tool_call", id: "call", name: "inspect", input: {} },
        ],
      },
      { role: "tool", toolCallId: "call", content: [image] },
    ],
    "personal",
    undefined,
    fixtureChatDialect(flavor),
  )
  const images = messages.flatMap((message) =>
    Array.isArray(message.content)
      ? message.content.filter((part) => part.type === "image_url")
      : [],
  )
  expect(images).toHaveLength(2)
  for (const part of images) {
    expect(part).toEqual({
      type: "image_url",
      image_url: {
        url: `data:image/png;base64,${pngImageBase64}`,
        ...(detail === undefined ? {} : { detail }),
      },
    })
  }
})

it.each([
  "sensenova",
  "longcat",
] as const)("omits detail in portable %s user image chat", (flavor) => {
  expect(
    toChatCompletionsMessages(
      [
        {
          role: "user",
          content: [
            { type: "image", mediaType: "image/png", data: pngImageBase64 },
          ],
        },
      ],
      "personal",
      undefined,
      fixtureChatDialect(flavor),
    ),
  ).toEqual([
    {
      role: "user",
      content: [
        {
          type: "image_url",
          image_url: { url: `data:image/png;base64,${pngImageBase64}` },
        },
      ],
    },
  ])
})

function request(model: string): ModelRequest {
  return {
    target: { provider: "personal", model, instructionProfileId: "default" },
    system: [],
    messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    tools: [],
    toolWireProtocol: "eager",
  }
}

it.each([
  { flavor: "doubao", model: "relay-text-model" },
  { flavor: "minimax", model: "relay-text-model" },
  { flavor: "tencent", model: "relay-text-model" },
] as const)("does not apply $flavor media admission to a relay", async ({
  flavor,
  model,
}) => {
  const bodies = captureBodies()
  const events = await Array.fromAsync(
    createChatCompletionsProvider({
      apiKey: "unused",
      baseURL: "https://relay.example/v1",
      model,
      flavor,
    })({
      ...request(model),
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              mediaType: "image/png",
              data: pngImageBase64,
            },
          ],
        },
      ],
    }),
  )
  expect(events.at(-1)).toMatchObject({ type: "response" })
  expect(bodies).toHaveLength(1)
  expect(bodies[0]?.messages).toMatchObject([
    {
      role: "user",
      content: [
        {
          type: "image_url",
          image_url: { detail: "high" },
        },
      ],
    },
  ])
})

it.each([
  ["qwen", "qwen3.8-max", "https://dashscope.aliyuncs.com/compatible-mode/v1"],
  ["qwen", "qwen3.8-max", "https://relay.example/v1"],
  [
    "doubao",
    "doubao-seed-2-1-pro-260915",
    "https://ark.cn-beijing.volces.com/api/v3",
  ],
  ["doubao", "doubao-seed-2-1-pro-260915", "https://relay.example/v1"],
  ["meta", "muse-spark-1.3", "https://api.meta.ai/v1"],
] as const)("keeps user and tool images distinct on %s/%s via %s", async (service, model, baseURL) => {
  const bodies = captureBodies()
  const provider = createConfiguredProvider(
    "personal",
    {
      name: "My account",
      service,
      wireApi: "openai_chat_completions",
      baseURL,
      models: [{ id: model, inputModalities: ["text", "image"] }],
    },
    "unused",
  )
  const providers = createProviderRegistry({ personal: provider })
  const tools = createToolRegistry([])
  const turn = providers.createClient().startTurn("personal")
  const selection = { provider: "personal", model }
  const configuration = SessionConfiguration.create(
    {
      selection,
      workspaceRoot: "/tmp",
      enabledTools: [],
      approvalPolicy: "always_approve",
      promptCacheKey: "image",
    },
    provider.models,
  ).resolveStep(selection, provider.models)
  const step = captureStepContext({
    registry: tools,
    configuration,
    ...(turn.serviceId === undefined ? {} : { serviceId: turn.serviceId }),
    ...(turn.wireApi === undefined ? {} : { wireApi: turn.wireApi }),
  })
  try {
    const image = async (background: string) => {
      const bytes = await sharp({
        create: { width: 3000, height: 32, channels: 3, background },
      })
        .png()
        .toBuffer()
      return {
        type: "image",
        mediaType: "image/png",
        data: bytes.toString("base64"),
      } as const
    }
    const user = await image("red")
    const tool = await image("blue")
    const history: ModelMessage[] = [
      { role: "user", content: [user] },
      {
        role: "assistant",
        content: [
          { type: "tool_call", id: "call_1", name: "inspect", input: {} },
        ],
      },
      { role: "tool", toolCallId: "call_1", content: [tool] },
      { role: "user", content: [{ type: "text", text: "Inspect again" }] },
    ]
    const original = structuredClone(history)
    const messages = await prepareModelMedia(history, {
      target: step.target,
      deferImagePreparation: step.deferImagePreparation,
      imageCapabilities: step.modelInfo,
      rolloutAssets: undefined,
      documentReading: step.documentReading,
      userDocumentReading: step.userDocumentReading,
    })
    const events = await Array.fromAsync(
      turn.stream({
        ...request(model),
        target: step.target,
        messages,
      }),
    )
    expect(events.at(-1)).toMatchObject({ type: "response" })
    expect(history).toEqual(original)
    expect(bodies).toHaveLength(1)
    const wireImage = (data: string) => ({
      type: "image_url",
      image_url: { url: `data:image/png;base64,${data}` },
    })
    expect(bodies[0]?.messages).toMatchObject([
      { role: "user", content: [wireImage(user.data)] },
      { role: "assistant", tool_calls: [{ id: "call_1" }] },
      { role: "tool", content: expect.stringContaining("call_1") },
      {
        role: "user",
        content: [
          { text: expect.stringContaining("call_1") },
          wireImage(tool.data),
        ],
      },
      { role: "user", content: "Inspect again" },
    ])
    const direct = baseURL !== "https://relay.example/v1"
    if (service === "doubao") {
      expect(step.imageTokenEstimator?.(user, "history")).toBe(
        direct ? 1280 : undefined,
      )
      expect(bodies[0]?.reasoning_effort).toBe(direct ? "high" : undefined)
    }
    if (service === "qwen") {
      const path = ["messages", 3, "content", 1, "image_url", "detail"]
      if (direct) expect(bodies[0]).not.toHaveProperty(path)
      else expect(bodies[0]).toHaveProperty(path, "high")
    }
  } finally {
    await step.toolRouter.release()
    await turn.close()
    await tools.dispose()
    await providers.close()
  }
})

function captureBodies(): Record<string, unknown>[] {
  const bodies: Record<string, unknown>[] = []
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, options) => {
    bodies.push(JSON.parse(String(options?.body)))
    return new Response(
      'data: {"id":"reply","choices":[{"index":0,"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } },
    )
  })
  return bodies
}
