import { createChatCompletionsProvider } from "../../src/runtime/providers/chat-completions-provider.ts"
import type { ModelRequest } from "../../src/runtime/models/model.ts"
import { afterEach, expect, it, vi } from "vitest"
import { createConfiguredProvider } from "../../src/server/configured-provider.ts"
import { createProviderRegistry } from "../../src/runtime/models/provider-registry.ts"
import { SessionConfiguration } from "../../src/runtime/session-configuration.ts"
import { createTencentImagePolicy } from "../../src/runtime/providers/tencent-image-policy.ts"
import { tencentVisionModel } from "../../src/runtime/providers/tencent-chat-only.ts"
import { pngImageBase64 } from "../fixtures/images.ts"

const selection = { provider: "renamed-account", model: tencentVisionModel }
function provider(
  baseURL = "https://tokenhub.tencentmaas.com/v1",
  service = "tencent",
) {
  return createConfiguredProvider(
    selection.provider,
    {
      name: "Editable account label",
      service,
      baseURL,
      wireApi: "openai_chat_completions",
      models: [
        {
          id: tencentVisionModel,
          contextWindowTokens: 999_999,
          maxOutputTokens: 999_999,
          inputModalities: ["text", "image", "video"],
          efforts: ["high"],
        },
      ],
    },
    "not-a-real-key",
  )
}
afterEach(() => vi.restoreAllMocks())

it.each([
  ["https://relay.example/v1", "tencent"],
  ["https://tokenhub.tencentmaas.com/proxy/v1", "tencent"],
  ["https://tokenhub.tencentmaas.com/v1", "openrouter"],
])("does not infer official capability from a model or label (%s)", async (url, service) => {
  const p = provider(url, service)
  expect(p.models.resolve(selection).toolPolicy).toBeUndefined()
  await p.close?.()
})

it("sends original images with Bearer credentials and no tool or detail fields", async () => {
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(
      new Response(
        'data: {"id":"chat","choices":[{"index":0,"delta":{"role":"assistant","content":"A picture"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      ),
    )
  const p = provider()
  const registry = createProviderRegistry({ [selection.provider]: p })
  try {
    const events = await Array.fromAsync(
      registry.stream({
        target: { ...selection, instructionProfileId: "default" },
        system: [],
        tools: [],
        toolWireProtocol: "eager",
        messages: [
          {
            role: "user",
            content: [
              { type: "image", mediaType: "image/png", data: pngImageBase64 },
            ],
          },
        ],
      }),
    )
    expect(events.at(-1)?.type).toBe("response")
    expect(fetch).toHaveBeenCalledTimes(1)
    const call = fetch.mock.calls[0]
    if (call === undefined) throw new Error("Missing request")
    const [url, init] = call
    expect(String(url)).toBe(
      "https://tokenhub.tencentmaas.com/v1/chat/completions",
    )
    expect(new Headers(init?.headers).get("authorization")).toBe(
      "Bearer not-a-real-key",
    )
    const body = JSON.parse(String(init?.body))
    expect(body.model).toBe(tencentVisionModel)
    expect(body).not.toHaveProperty("tools")
    expect(body).not.toHaveProperty("tool_choice")
    expect(body.messages).toEqual([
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
  } finally {
    await registry.close()
  }
})

it("bounds the complete JSON request, including text beyond image bytes", () => {
  const policy = createTencentImagePolicy()
  // Use one shared string repeatedly: check the real wire size without an
  // equally large serialized intermediate allocation.
  const chunk = "x".repeat(1_000_000)
  expect(() =>
    policy.validateBody({ messages: Array(100).fill(chunk) }),
  ).toThrow("100 MB")
  expect(() =>
    policy.validateBody({ messages: Array(99).fill(chunk) }),
  ).not.toThrow()
})

it("rejects old tool history without changing it and permits a fresh conversation", async () => {
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(
      new Response(
        'data: {"id":"chat","choices":[{"index":0,"delta":{"role":"assistant","content":"fresh"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      ),
    )
  const registry = createProviderRegistry({ [selection.provider]: provider() })
  const request: ModelRequest = {
    target: { ...selection, instructionProfileId: "default" },
    system: [],
    tools: [],
    toolWireProtocol: "eager",
    messages: [
      { role: "user", content: [{ type: "text", text: "keep this" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_call",
            id: "call",
            name: "mutate",
            input: { path: "original" },
          },
        ],
      },
      {
        role: "tool",
        toolCallId: "call",
        content: [{ type: "text", text: "original result" }],
      },
    ],
  }
  const original = structuredClone(request)
  try {
    const events = await Array.fromAsync(registry.stream(request))
    expect(JSON.stringify(events)).toContain("Start a new conversation")
    expect(request).toEqual(original)
    expect(fetch).not.toHaveBeenCalled()
    const fresh = await Array.fromAsync(
      registry.stream({ ...request, messages: request.messages.slice(0, 1) }),
    )
    expect(fresh.at(-1)?.type).toBe("response")
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(request).toEqual(original)
  } finally {
    await registry.close()
  }
})

it("projects chat-only instructions without destroying an older model-owned coding prompt", async () => {
  const old = provider("https://relay.example/v1")
  const current = provider()
  try {
    const config = SessionConfiguration.create(
      {
        selection,
        workspaceRoot: "/tmp",
        enabledTools: [],
        approvalPolicy: "always_approve",
        promptCacheKey: "old",
      },
      old.models,
    )
    const original = structuredClone(config.snapshot)
    const projected = config.resolveStep(selection, current.models)
    expect(projected.baseInstructions.text).toBe(
      projected.modelInstructions.text,
    )
    expect(projected.baseInstructions.text).toContain("cannot call tools")
    expect(config.snapshot).toEqual(original)
    expect(
      config.resolveStep(selection, old.models).baseInstructions.text,
    ).toBe(original.baseInstructions.text)
  } finally {
    await old.close?.()
    await current.close?.()
  }
})

it("rejects direct TokenHub transport tool controls before any network request", async () => {
  const fetch = vi.spyOn(globalThis, "fetch")
  const stream = createChatCompletionsProvider({
    apiKey: "fixture",
    baseURL: "https://tokenhub.tencentmaas.com/v1",
    model: tencentVisionModel,
    flavor: "tencent",
  })
  const events = await Array.fromAsync(
    stream({
      target: { ...selection, instructionProfileId: "default" },
      system: [],
      messages: [],
      tools: [],
      toolWireProtocol: "eager",
      providerOptions: {
        provider: selection.provider,
        wireApi: "openai_chat_completions",
        body: { enable_search: true },
      },
    }),
  )
  expect(events).toMatchObject([
    {
      type: "failure",
      failure: { kind: "invalid_request", stage: "request_build" },
    },
  ])
  expect(fetch).not.toHaveBeenCalled()
})
