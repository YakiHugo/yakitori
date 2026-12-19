import sharp from "sharp"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createChatCompletionsProvider } from "../../src/runtime/providers/chat-completions-provider.ts"
import { createDeclarativeChatImagePolicy } from "../../src/runtime/models/chat-image-admission.ts"
import { glmImageSpec } from "../../src/runtime/models/chat-image-specs.ts"
import type {
  ModelImageBlock,
  ModelMessage,
  ModelRequest,
} from "../../src/runtime/models/model.ts"

const nativeURL = "https://api.z.ai/api/paas/v4/"
const model = "glm-5.3-flash"
const png = (width = 32, height = 32) =>
  sharp({ create: { width, height, channels: 3, background: "red" } })
    .png()
    .toBuffer()
const inline = (bytes: Buffer): ModelImageBlock => ({
  type: "image",
  mediaType: "image/png",
  data: bytes.toString("base64"),
})
const request = (messages: readonly ModelMessage[]): ModelRequest => ({
  target: { provider: "personal", model, instructionProfileId: "default" },
  system: [],
  tools: [],
  toolWireProtocol: "eager",
  messages,
})
const response = () =>
  new Response(
    'data: {"id":"reply","choices":[{"index":0,"delta":{"content":"Seen"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    { headers: { "content-type": "text/event-stream" } },
  )

afterEach(() => vi.restoreAllMocks())

async function run(input: ModelRequest) {
  const bodies: string[] = []
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (_url, options) => {
      bodies.push(String(options?.body))
      return response()
    })
  const events = []
  for await (const event of createChatCompletionsProvider({
    apiKey: "unused",
    baseURL: nativeURL,
    model,
    flavor: "glm",
  })(input))
    events.push(event)
  return { bodies, events, fetch }
}

describe("native Z.AI GLM vision", () => {
  it.each([
    "gif",
    "webp",
  ] as const)("rejects unsupported actual %s pixels before inference", async (format) => {
    const bytes = await sharp(await png())
      .toFormat(format)
      .toBuffer()
    const result = await run(
      request([{ role: "user", content: [inline(bytes)] }]),
    )
    expect(result.fetch).not.toHaveBeenCalled()
    expect(result.events.at(-1)).toMatchObject({
      type: "failure",
      failure: {
        kind: "invalid_request",
        stage: "request_build",
        message: expect.stringContaining("PNG and JPEG"),
      },
    })
  })

  it("enforces conservative encoded size without rewriting originals", async () => {
    const small = await png()
    const below = Buffer.concat([small, Buffer.alloc(3_749_982 - small.length)])
    const above = Buffer.concat([below, Buffer.alloc(1)])
    const policy = createGlmImagePolicy(request([]))
    expect((await policy.prepareImage(below, inline(below))).data).toBe(
      below.toString("base64"),
    )
    await expect(policy.prepareImage(above, inline(above))).rejects.toThrow(
      "under-5-MB",
    )
    expect(above.length).toBe(3_749_983)
  })

  it("bounds image count before reading assets and cumulative bytes before later assets", async () => {
    const small = await png()
    const bytes = Buffer.concat([small, Buffer.alloc(3_000_000 - small.length)])
    const asset: ModelImageBlock = {
      type: "image",
      mediaType: "image/png",
      file: { rolloutId: "rollout_test", path: "large.png" },
      sizeBytes: bytes.length,
    }
    const read = vi.fn(async () => bytes)
    const tooMany = await run({
      ...request([
        { role: "user", content: Array.from({ length: 151 }, () => asset) },
      ]),
      assets: { read },
    })
    expect(read).not.toHaveBeenCalled()
    expect(tooMany.fetch).not.toHaveBeenCalled()
    expect(JSON.stringify(tooMany.events)).toContain("local 150-image")
    const cumulative = await run({
      ...request([
        {
          role: "user",
          content: Array.from({ length: 10 }, () => ({ ...asset })),
        },
      ]),
      assets: { read },
    })
    expect(read).toHaveBeenCalledTimes(8)
    expect(cumulative.fetch).not.toHaveBeenCalled()
    expect(JSON.stringify(cumulative.events)).toContain("local 32 MB")
  })

  it("counts final UTF-8 tools/text at the exact body budget boundary", async () => {
    const block = inline(await png())
    const policy = createGlmImagePolicy(
      request([{ role: "user", content: [block] }]),
    )
    const body = {
      messages: [
        {
          role: "user" as const,
          content: [
            {
              type: "image_url" as const,
              image_url: { url: `data:image/png;base64,${block.data}` },
            },
          ],
        },
      ],
      tools: [{ description: '界\n"🙂' }],
      padding: "",
    }
    body.padding = "a".repeat(
      32_000_000 - Buffer.byteLength(JSON.stringify(body), "utf8"),
    )
    expect(Buffer.byteLength(JSON.stringify(body), "utf8")).toBe(32_000_000)
    expect(() => policy.validateBody(body)).not.toThrow()
    body.padding += "a"
    expect(() => policy.validateBody(body)).toThrow("local 32 MB")
  })

  it("leaves external URL fetching to Z.AI instead of downloading on the user's host", async () => {
    const calls: string[] = []
    const bodies: string[] = []
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
      calls.push(String(url))
      bodies.push(String(options?.body))
      return response()
    })
    const url = "https://example.com/image.png"
    const input = request([
      {
        role: "user",
        content: [
          {
            type: "image",
            mediaType: "image/png",
            file: { url },
            sizeBytes: 0,
          },
        ],
      },
    ])
    const events = []
    for await (const event of createChatCompletionsProvider({
      apiKey: "unused",
      model,
      baseURL: nativeURL,
      flavor: "glm",
    })(input))
      events.push(event)
    expect(calls).toEqual(["https://api.z.ai/api/paas/v4/chat/completions"])
    expect(JSON.parse(bodies[0] ?? "{}").messages[0].content).toEqual([
      { type: "image_url", image_url: { url } },
    ])
    expect(events.at(-1)).toMatchObject({ type: "response" })
  })
})

function createGlmImagePolicy(input: ModelRequest) {
  const policy = createDeclarativeChatImagePolicy(
    glmImageSpec,
    input,
    input.target.model,
  )
  if (policy === undefined) throw new Error("Missing GLM policy")
  return policy
}
