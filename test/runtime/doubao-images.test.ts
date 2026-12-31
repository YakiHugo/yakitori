import sharp from "sharp"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createChatCompletionsProvider } from "../../src/runtime/providers/chat-completions-provider.ts"
import type {
  ModelImageBlock,
  ModelRequest,
} from "../../src/runtime/models/model.ts"

afterEach(() => vi.restoreAllMocks())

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
const request = (
  block: ModelImageBlock,
  text = "Inspect",
  model = "doubao-seed-2-1-pro-260915",
): ModelRequest => ({
  target: {
    provider: "personal",
    model,
    instructionProfileId: "default",
  },
  system: [],
  messages: [{ role: "user", content: [{ type: "text", text }, block] }],
  tools: [],
  toolWireProtocol: "eager",
})

async function collect(input: ModelRequest) {
  const events = []
  for await (const event of createChatCompletionsProvider({
    apiKey: "unused",
    model: input.target.model,
    flavor: "doubao",
    baseURL: "https://ark.cn-beijing.volces.com/api/v3",
  })(input))
    events.push(event)
  return events
}

describe("Doubao image admission", () => {
  it.each([
    ["doubao-seed-2-1-pro-260915", 14, 32],
    ["doubao-seed-2-1-pro-260915", 2401, 15],
  ] as const)("rejects invalid geometry for %s (%ix%i) before network", async (model, width, height) => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Unexpected fetch"))
    const events = await collect(
      request(await image(width, height), "Inspect", model),
    )
    expect(events.at(-1)).toMatchObject({
      type: "failure",
      failure: {
        stage: "request_build",
        kind: "invalid_request",
        message: expect.stringContaining("14 pixels"),
      },
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  it("rejects an unverified model instead of silently preparing images generically", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Unexpected fetch"))
    const input = request(await image())
    expect(
      (
        await collect({
          ...input,
          target: {
            ...input.target,
            model: `${input.target.model}-unverified`,
          },
        })
      ).at(-1),
    ).toMatchObject({
      type: "failure",
      failure: {
        stage: "request_build",
        message: expect.stringContaining("documented Seed"),
      },
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  it("rejects 10 MB images before decoding or network", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Unexpected fetch"))
    const block: ModelImageBlock = {
      type: "image",
      mediaType: "image/png",
      data: Buffer.alloc(10_000_000).toString("base64"),
    }
    expect((await collect(request(block))).at(-1)).toMatchObject({
      type: "failure",
      failure: {
        stage: "request_build",
        message: expect.stringContaining("smaller than 10 MB"),
      },
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  it("counts UTF-8 text in the final 64 MB body before network", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Unexpected fetch"))
    expect(
      (await collect(request(await image(), "界".repeat(22_000_000)))).at(-1),
    ).toMatchObject({
      type: "failure",
      failure: {
        stage: "request_build",
        message: expect.stringContaining("64 MB"),
      },
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([
    false,
    true,
  ])("keeps remote image URLs provider-owned (assets=%s)", async (withAssets) => {
    const read = vi.fn(async () => {
      throw new Error("External URLs are not owned rollout files.")
    })
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url, options) => {
        expect(String(url)).toBe(
          "https://ark.cn-beijing.volces.com/api/v3/chat/completions",
        )
        expect(String(options?.body)).toContain("https://cdn.example/image.png")
        return new Response(
          'data: {"id":"reply","choices":[{"index":0,"delta":{"content":"Seen"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { "content-type": "text/event-stream" } },
        )
      })
    const input = request({
      type: "image",
      mediaType: "image/png",
      sizeBytes: 0,
      file: { url: "https://cdn.example/image.png" },
    })
    expect(
      (
        await collect({ ...input, ...(withAssets ? { assets: { read } } : {}) })
      ).at(-1),
    ).toMatchObject({ type: "response" })
    expect(read).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})
