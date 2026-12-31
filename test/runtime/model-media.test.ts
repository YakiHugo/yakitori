import { expect, it } from "vitest"
import { prepareProviderMedia } from "../../src/runtime/models/asset-media.ts"
import type { ModelMessage } from "../../src/runtime/models/model.ts"
import { prepareModelMedia } from "../../src/runtime/models/model-media.ts"
import { pngImageBase64 } from "../fixtures/images.ts"

it("sends the sampled sheet in place of the video and keeps the original for replay", async () => {
  const { default: sharp } = await import("sharp")
  const bytes = await sharp(Buffer.from(pngImageBase64, "base64"))
    .jpeg()
    .toBuffer()
  const storyboard = {
    name: "video-frames.jpg",
    mediaType: "image/jpeg",
    sizeBytes: bytes.length,
    file: { rolloutId: "r", path: "attachments/requests/one/2.jpg" },
  } as const
  const history: ModelMessage[] = [
    {
      role: "user",
      content: [
        { type: "text", text: "Watch this" },
        {
          type: "video",
          name: "demo.mp4",
          mediaType: "video/mp4",
          sizeBytes: 4000,
          file: { rolloutId: "r", path: "attachments/requests/one/1.mp4" },
          durationMs: 3500,
          storyboard,
        },
        { type: "text", text: "What changed?" },
      ],
    },
  ]
  const original = JSON.stringify(history)
  const target = {
    provider: "codex",
    model: "gpt-6.3-astra",
    instructionProfileId: "default",
  }
  const messages = await prepareModelMedia(history, {
    target,
    imageCapabilities: {
      inputModalities: ["text", "image"],
      imageDetailModes: ["high"],
    },
    rolloutAssets: undefined,
    documentReading: { nativePdf: false, images: true },
    userDocumentReading: { nativePdf: false, images: true },
  })
  const media = await prepareProviderMedia({
    target,
    messages,
    system: [],
    tools: [],
    toolWireProtocol: "eager",
    assets: {
      async read(file) {
        expect(file).toEqual(storyboard.file)
        return bytes
      },
    },
  })
  expect(media.messages).toMatchObject([
    {
      role: "user",
      content: [
        { type: "text", text: "Watch this" },
        {
          type: "text",
          text: expect.stringMatching(/demo\.mp4.*3\.5s.*timestamps.*Audio/),
        },
        {
          type: "image",
          mediaType: "image/jpeg",
          data: bytes.toString("base64"),
        },
        { type: "text", text: "What changed?" },
      ],
    },
  ])
  expect(JSON.stringify(media.messages)).not.toContain("1.mp4")
  expect(JSON.stringify(history)).toBe(original)
})

it("reserves the inline video budget for the newest prompt without reordering history", async () => {
  const target = {
    provider: "account",
    model: "gemini-3.8-flash",
    instructionProfileId: "default",
  }
  const history = ["earlier", "latest"].map((id) => ({
    role: "user" as const,
    content: [
      {
        type: "video" as const,
        originalFor: target.provider,
        name: `${id}.mp4`,
        mediaType: "video/mp4" as const,
        sizeBytes: 40_000_000,
        durationMs: 10_000,
        file: { rolloutId: "r", path: `attachments/requests/${id}/1.mp4` },
        storyboard: {
          name: `${id}.jpg`,
          mediaType: "image/jpeg" as const,
          sizeBytes: 1000,
          file: { rolloutId: "r", path: `attachments/requests/${id}/2.jpg` },
        },
      },
    ],
  }))
  const result = await prepareModelMedia(history, {
    target,
    nativeVideo: { mode: "inline", maxRequestBytes: 100_000_000 },
    imageCapabilities: {
      inputModalities: ["text", "image"],
      imageDetailModes: ["high"],
    },
    rolloutAssets: undefined,
    documentReading: { nativePdf: false, images: true },
    userDocumentReading: { nativePdf: false, images: true },
  })
  expect(result).toMatchObject([
    { content: [{ type: "text" }, { type: "image", name: "earlier.jpg" }] },
    { content: [{ type: "video", name: "latest.mp4" }] },
  ])
})

it("identifies the earlier corrupt inline image without mutating history or the current message", async () => {
  const messages: ModelMessage[] = [
    {
      role: "user",
      content: [
        { type: "text", text: "Earlier image" },
        {
          type: "image",
          mediaType: "image/png",
          data: Buffer.from(pngImageBase64, "base64")
            .subarray(0, 24)
            .toString("base64"),
        },
      ],
    },
    { role: "user", content: [{ type: "text", text: "Current message" }] },
  ]
  const original = JSON.stringify(messages)
  await expect(
    prepareModelMedia(messages, {
      target: {
        provider: "test",
        model: "vision",
        instructionProfileId: "default",
      },
      imageCapabilities: {
        inputModalities: ["text", "image"],
        imageDetailModes: ["high"],
      },
      rolloutAssets: undefined,
      documentReading: { nativePdf: false, images: true },
      userDocumentReading: { nativePdf: false, images: true },
    }),
  ).rejects.toThrow("Image in user message 1, part 2: Image was not sent")
  expect(JSON.stringify(messages)).toBe(original)
})

it.each([
  [true, "claude-sonnet-4-6"],
  [false, "claude-sonnet-4-6"],
  [true, "claude-future"],
] as const)("preserves source resolution before a model-specific adapter regardless of deferred preparation (%s, %s)", async (deferImagePreparation, model) => {
  const { default: sharp } = await import("sharp")
  const bytes = await sharp({
    create: { width: 2400, height: 1200, channels: 3, background: "red" },
  })
    .jpeg()
    .toBuffer()
  const messages: ModelMessage[] = [
    {
      role: "user",
      content: [
        {
          type: "image",
          mediaType: "image/jpeg",
          data: bytes.toString("base64"),
          detail: "high",
        },
      ],
    },
  ]
  const original = JSON.stringify(messages)
  const projected = await prepareModelMedia(messages, {
    deferImagePreparation,
    target: {
      provider: "custom-label",
      model,
      instructionProfileId: "default",
    },
    imageCapabilities: {
      inputModalities: ["text", "image"],
      imageDetailModes: ["high"],
    },
    rolloutAssets: undefined,
    documentReading: { nativePdf: false, images: true },
    userDocumentReading: { nativePdf: false, images: true },
  })
  const message = projected[0]
  if (message?.role !== "user") throw new Error("Missing user message")
  const image = message.content[0]
  if (image?.type !== "image" || image.data === undefined)
    throw new Error("Missing image")
  expect(
    (await sharp(Buffer.from(image.data, "base64")).metadata()).width,
  ).toBe(2400)
  expect(image.data).toBe(bytes.toString("base64"))
  expect(JSON.stringify(messages)).toBe(original)
})
