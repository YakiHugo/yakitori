import { afterEach, expect, it, vi } from "vitest"
import { createConfiguredModelsManager } from "../../src/runtime/models/configured-models-manager.ts"
import { adaptImagesForModel } from "../../src/runtime/models/model-images.ts"
import { createProviderRegistry } from "../../src/runtime/models/provider-registry.ts"
import { createConfiguredProvider } from "../../src/server/configured-provider.ts"
import { pngImageBase64 } from "../fixtures/images.ts"

afterEach(() => vi.unstubAllGlobals())

const configuration = {
  name: "Personal account",
  service: "gemini",
  wireApi: "gemini_generate_content",
  baseURL: "https://generativelanguage.googleapis.com/v1beta",
  models: [],
} as const
const current = [
  "gemini-3.8-flash",
  "gemini-3.1-pro-preview",
  "gemini-3.1-pro-preview-customtools",
  "gemini-3-flash-preview",
  "gemini-3.5-flash",
  "gemini-3.6-flash",
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite",
  "gemma-4-31b-it",
  "gemma-4-26b-a4b-it",
]
const legacy = [
  "gemini-2.5-flash-lite",
  "gemini-2.5-pro",
  "gemini-2.5-flash",
  "gemini-3-pro-preview",
  "gemini-3.1-flash-lite-preview",
]
const unknown = [
  "gemini-3-flash",
  "gemini-3-future-text",
  "gemini-embedding-001",
  "gemma-3-1b-it",
  "auto",
  "flash",
  "none",
]
const image = {
  type: "image",
  mediaType: "image/png",
  data: pngImageBase64,
  detail: "high",
} as const

it("repairs saved native visual defaults while preserving explicit capability and visibility choices", async () => {
  const manager = createConfiguredModelsManager({
    provider: "personal",
    serviceId: "gemini",
    wireApi: "gemini_generate_content",
    models: [
      ...[...current, ...legacy, ...unknown].map((id) => ({
        id,
        defaultVisible: true,
      })),
    ],
  })
  const listed = await manager.listModels()
  for (const id of [...current, ...legacy]) {
    const target = {
      provider: "personal",
      model: id,
      instructionProfileId: "default" as const,
    }
    const resolved = manager.resolve(target)
    expect(resolved.inputModalities).toEqual(["text", "image"])
    expect(
      adaptImagesForModel(
        [{ role: "user", content: [image] }],
        target,
        resolved,
      ).omittedImageCount,
    ).toBe(0)
    expect(listed.some((entry) => entry.model === id)).toBe(
      !legacy.includes(id),
    )
  }
  for (const id of unknown) {
    expect(
      manager.resolve({ provider: "personal", model: id }).inputModalities,
    ).toEqual(["text"])
  }
  const explicit = createConfiguredModelsManager({
    provider: "personal",
    serviceId: "gemini",
    wireApi: "gemini_generate_content",
    models: [
      {
        id: "gemini-2.5-pro",
        visible: true,
        inputModalities: ["text"],
        imageDetailModes: [],
      },
    ],
  })
  expect(await explicit.listModels()).toMatchObject([
    { model: "gemini-2.5-pro", inputModalities: ["text"] },
  ])
  const custom = createConfiguredProvider(
    "personal",
    {
      ...configuration,
      baseURL: "https://compatible.example/v1beta",
      models: [{ id: "gemini-3.1-pro-preview" }],
    },
    "test",
  )
  expect(
    custom.models.resolve({
      provider: "personal",
      model: "gemini-3.1-pro-preview",
    }).inputModalities,
  ).toEqual(["text"])
})

it("refuses unknown text models and invalid Gemma thinking before a network request", async () => {
  const fetchFn = vi.fn()
  vi.stubGlobal("fetch", fetchFn)
  const registry = createProviderRegistry({
    personal: createConfiguredProvider(
      "personal",
      {
        ...configuration,
        models: [{ id: "gemini-3-future-text" }, { id: "gemma-4-31b-it" }],
      },
      "test",
    ),
  })
  try {
    for (const [model, effort, providerCode] of [
      ["gemini-3-future-text", undefined, "unsupported_modality"],
      ["gemma-4-31b-it", "medium", "unsupported_effort"],
    ] as const) {
      const events = await Array.fromAsync(
        registry.stream({
          target: {
            provider: "personal",
            model,
            instructionProfileId: "default",
            ...(effort ? { effort } : {}),
          },
          messages: [{ role: "user", content: [image] }],
          system: [],
          tools: [],
          toolWireProtocol: "eager",
        }),
      )
      expect(events.at(-1)).toMatchObject({
        type: "failure",
        failure: {
          kind: "invalid_request",
          stage: "request_build",
          providerCode,
        },
      })
    }
    expect(fetchFn).not.toHaveBeenCalled()
  } finally {
    await registry.close()
  }
})
