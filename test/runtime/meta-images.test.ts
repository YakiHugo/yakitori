import sharp from "sharp"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createChatCompletionsProvider } from "../../src/runtime/providers/chat-completions-provider.ts"
import {
  prepareMetaImage,
  validateMetaImageRequest,
} from "../../src/runtime/providers/meta-image-policy.ts"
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
const request = (block: ModelImageBlock, text = "Inspect"): ModelRequest => ({
  target: {
    provider: "personal",
    model: "muse-spark-1.3",
    instructionProfileId: "default",
  },
  system: [],
  messages: [{ role: "user", content: [{ type: "text", text }, block] }],
  tools: [],
  toolWireProtocol: "eager",
})

describe("direct Meta images", () => {
  it("rejects oversized or invalid bytes without conversion", async () => {
    await expect(prepareMetaImage(Buffer.alloc(50_000_001))).rejects.toThrow(
      "50 MB",
    )
    await expect(prepareMetaImage(Buffer.from("broken"))).rejects.toThrow()
  })

  it("counts URLs and inline images together, accepting exactly 50", () => {
    const part = {
      type: "image_url" as const,
      image_url: { url: "https://example.com/picture.png" },
    }
    expect(() =>
      validateMetaImageRequest({
        messages: [{ role: "user", content: Array(50).fill(part) }],
      }),
    ).not.toThrow()
    expect(() =>
      validateMetaImageRequest({
        messages: [{ role: "user", content: Array(51).fill(part) }],
      }),
    ).toThrow("50 images")
  })

  it("rejects unknown models, image count and final JSON overflow before fetch", async () => {
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Must not send"))
    const stream = createChatCompletionsProvider({
      apiKey: "unused",
      model: "muse-spark-1.3",
      baseURL: "https://api.meta.ai/v1",
      flavor: "meta",
    })
    const block = await image()
    const initial = request(block)
    const cases: ModelRequest[] = [
      {
        ...initial,
        target: { ...initial.target, model: "muse-spark-1.3-unverified" },
      },
      {
        ...initial,
        messages: [{ role: "user", content: Array(51).fill(block) }],
      },
      {
        ...initial,
        system: [
          { id: "large", revision: "1", text: "a".repeat(80 * 1024 * 1024) },
        ],
      },
    ]
    for (const input of cases) {
      const events = await Array.fromAsync(stream(input))
      expect(events.at(-1), JSON.stringify(events)).toMatchObject({
        type: "failure",
        failure: { kind: "invalid_request", stage: "request_build" },
      })
    }
    expect(fetch).not.toHaveBeenCalled()
  })
})
