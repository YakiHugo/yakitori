import sharp from "sharp"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createChatCompletionsProvider } from "../../src/runtime/providers/chat-completions-provider.ts"
import type {
  ModelImageBlock,
  ModelRequest,
} from "../../src/runtime/models/model.ts"
import { qwenEndpointPolicy } from "../../src/runtime/providers/qwen-endpoints.ts"
import {
  prepareQwenImage,
  validateQwenImageRequest,
} from "../../src/runtime/providers/qwen-image-policy.ts"

afterEach(() => vi.restoreAllMocks())

const dashscope = {
  requestBytes: 16 * 1024 * 1024,
  requestLimit: "16 MiB DashScope",
}

const image = async (
  width = 32,
  height = 32,
): Promise<ModelImageBlock & { data: string }> => ({
  type: "image",
  mediaType: "image/png",
  data: (
    await sharp({ create: { width, height, channels: 3, background: "red" } })
      .png()
      .toBuffer()
  ).toString("base64"),
})
const request = (block: ModelImageBlock, text = "Inspect"): ModelRequest => ({
  target: {
    provider: "personal",
    model: "qwen3.8-max",
    instructionProfileId: "default",
  },
  system: [],
  messages: [{ role: "user", content: [{ type: "text", text }, block] }],
  tools: [],
  toolWireProtocol: "eager",
})

describe("direct Qwen images", () => {
  it.each([
    [10, 32],
    [32, 10],
    [2211, 11],
  ])("rejects unsupported geometry %ix%i", async (width, height) => {
    const original = await image(width, height)
    await expect(
      prepareQwenImage(Buffer.from(original.data, "base64"), original),
    ).rejects.toThrow("aspect ratio")
  })

  it("rejects image count and data URI overflow locally", () => {
    const part = {
      type: "image_url" as const,
      image_url: { url: "https://example.com/a.png" },
    }
    expect(() =>
      validateQwenImageRequest(
        {
          messages: [
            {
              role: "user",
              content: Array(251).fill({
                ...part,
                image_url: { url: "data:image/png;base64,AAAA" },
              }),
            },
          ],
        },
        dashscope,
        "qwen3.8-max",
      ),
    ).toThrow("250-image")
    expect(() =>
      validateQwenImageRequest(
        {
          messages: [
            {
              role: "user",
              content: [
                {
                  ...part,
                  image_url: {
                    url: `data:image/png;base64,${"A".repeat(20_000_000)}`,
                  },
                },
              ],
            },
          ],
        },
        dashscope,
        "qwen3.8-max",
      ),
    ).toThrow("20 MB")
  })

  it.each([
    {
      endpoint: dashscope,
      limit: 16 * 1024 * 1024,
      label: "16 MiB",
    },
    {
      endpoint: qwenEndpointPolicy(
        "https://maas.qwencloudapi.com/compatible-mode/v1",
      ),
      limit: 64_000_000,
      label: "64 MB",
    },
  ])("enforces the full $label UTF-8 body budget", ({
    endpoint,
    limit,
    label,
  }) => {
    if (!endpoint) throw new Error("Missing Qwen endpoint")
    const messages = [
      {
        role: "user" as const,
        content: [
          {
            type: "image_url" as const,
            image_url: { url: "https://example.com/image.png" },
          },
        ],
      },
    ]
    const body = {
      messages,
      tools: [{ description: '界\n"🙂', parameters: { type: "object" } }],
      padding: "",
    }
    body.padding = "a".repeat(
      limit - Buffer.byteLength(JSON.stringify(body), "utf8"),
    )
    expect(Buffer.byteLength(JSON.stringify(body), "utf8")).toBe(limit)
    expect(() =>
      validateQwenImageRequest(body, endpoint, "qwen3.8-max"),
    ).not.toThrow()
    body.padding += "a"
    expect(() =>
      validateQwenImageRequest(body, endpoint, "qwen3.8-max"),
    ).toThrow(label)
  })

  it("counts final text and images in the 16 MiB request before network", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Unexpected fetch"))
    const events = []
    for await (const event of createChatCompletionsProvider({
      apiKey: "unused",
      model: "qwen3.8-max",
      flavor: "qwen",
      baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    })(request(await image(), "界".repeat(6_000_000))))
      events.push(event)
    expect(events).toEqual([
      expect.objectContaining({
        type: "failure",
        failure: expect.objectContaining({
          stage: "request_build",
          kind: "invalid_request",
          message: expect.stringContaining("16 MiB"),
        }),
      }),
    ])
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([
    ["qwen3.8-max", 2048],
    ["qwen3.8-max-0902", 2048],
    ["qwen3.7-plus", 2048],
    ["qwen3.6-plus", 256],
    ["qwen3.6-flash", 256],
    ["qwen3.5-plus", 256],
  ])("uses %s URL allowance without treating it as base64", (model, count) => {
    const endpoint = qwenEndpointPolicy(
      "https://maas.qwencloudapi.com/compatible-mode/v1",
    )
    if (!endpoint) throw new Error("Missing Qwen endpoint")
    const part = {
      type: "image_url" as const,
      image_url: { url: "https://example.com/image.png" },
    }
    const content = Array.from({ length: count }, () => part)
    const body = { messages: [{ role: "user" as const, content }] }
    expect(() => validateQwenImageRequest(body, endpoint, model)).not.toThrow()
    content.push(part)
    expect(() => validateQwenImageRequest(body, endpoint, model)).toThrow(
      `${count}-image`,
    )
    content.splice(250)
    content.push({
      type: "image_url",
      image_url: { url: "data:image/png;base64,AAAA" },
    })
    expect(() => validateQwenImageRequest(body, endpoint, model)).toThrow(
      "250-image",
    )
  })

  it.each([
    "https://maas.qwencloudapi.com/compatible-mode/v1",
    "https://workspace-123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
  ])("uses %s budget instead of the DashScope limit on the wire", async (baseURL) => {
    const bodies: string[] = []
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, options) => {
      bodies.push(String(options?.body))
      return new Response(
        'data: {"id":"reply","choices":[{"index":0,"delta":{"content":"Seen"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } },
      )
    })
    const block = await image(3000, 20)
    const events = []
    for await (const event of createChatCompletionsProvider({
      apiKey: "unused",
      model: "qwen3.8-flash",
      flavor: "qwen",
      baseURL,
    })({
      ...request(block, "a".repeat(17_000_000)),
      target: {
        provider: "personal",
        model: "qwen3.8-flash",
        instructionProfileId: "default",
      },
    }))
      events.push(event)
    expect(events.at(-1), JSON.stringify(events)).toMatchObject({
      type: "response",
    })
    expect(bodies[0]).toContain(block.data)
    expect(bodies[0]).not.toContain('"detail"')
  })

  it.each([
    "qwen3.7-max",
    "qwen3-coder-plus",
    "qwen3-coder-next",
    "qwen3-max-2026-01-23",
  ])("does not send images to text-only %s even for a direct caller", async (model) => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Unexpected fetch"))
    const block = await image()
    const events = []
    for await (const event of createChatCompletionsProvider({
      apiKey: "unused",
      model,
      flavor: "qwen",
      baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    })({
      ...request(block),
      target: { provider: "personal", model, instructionProfileId: "default" },
    }))
      events.push(event)
    expect(events).toEqual([
      expect.objectContaining({
        type: "failure",
        failure: expect.objectContaining({
          stage: "request_build",
          message: expect.stringContaining("text-only"),
        }),
      }),
    ])
    expect(fetch).not.toHaveBeenCalled()
  })

  it("keeps encoded-image admission budgets local to each request on a reused provider", async () => {
    const bodies: string[] = []
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_url, options) => {
        bodies.push(String(options?.body))
        return new Response(
          'data: {"id":"reply","choices":[{"index":0,"delta":{"content":"Seen"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } },
        )
      })
    const small = await image()
    const source = Buffer.concat([
      Buffer.from(small.data, "base64"),
      Buffer.alloc(6_500_000),
    ])
    const block: ModelImageBlock = { ...small, data: source.toString("base64") }
    const stream = createChatCompletionsProvider({
      apiKey: "unused",
      model: "qwen3.8-max",
      flavor: "qwen",
      baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    })
    for (let attempt = 0; attempt < 2; attempt++) {
      const events = await Array.fromAsync(stream(request(block)))
      expect(events.at(-1)).toMatchObject({ type: "response" })
    }
    const events = await Array.fromAsync(
      stream({
        ...request(block),
        messages: [{ role: "user", content: [block, block] }],
      }),
    )
    expect(events.at(-1)).toMatchObject({
      type: "failure",
      failure: { kind: "invalid_request", stage: "request_build" },
    })
    expect(JSON.stringify(events)).toContain("16 MiB DashScope")
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(
      bodies.every((body) => body.includes(source.toString("base64"))),
    ).toBe(true)
  })
})
