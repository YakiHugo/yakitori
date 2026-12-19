import { expect, it } from "vitest"
import type { ProviderModelSettings } from "../../src/protocol/providers.ts"
import { createConfiguredModelsManager } from "../../src/runtime/models/configured-models-manager.ts"
import { createModelProvider } from "../../src/runtime/models/model-provider.ts"
import { createModelSettingsManager } from "../../src/runtime/models/model-settings-manager.ts"
import { createDiscoveringModelsManager } from "../../src/runtime/models/models-manager.ts"
import { createProviderRegistry } from "../../src/runtime/models/provider-registry.ts"

it("uses the same overridden profile and image details in listing and execution", async () => {
  const manager = createModelSettingsManager(
    createConfiguredModelsManager({
      provider: "work",
      catalogProvider: "openai",
      models: [{ id: "gpt-6-sol" }],
    }),
    () => ({
      "gpt-6-sol": {
        instructionProfileId: "kimi-code",
        imageDetailModes: ["high"],
        maxOutputTokens: 1024,
      },
    }),
  )
  const selection = { provider: "work", model: "gpt-6-sol" }
  expect(manager.resolve(selection)).toMatchObject({
    instructionProfileId: "kimi-code",
    imageDetailModes: ["high"],
    maxOutputTokens: 1024,
  })
  expect((await manager.listModels())[0]).toMatchObject({
    instructionProfileId: "kimi-code",
    imageDetailModes: ["high"],
    maxOutputTokens: 1024,
  })
})

it("copies settings when capturing a Turn even when callers mutate the same object", async () => {
  const settings = {
    coder: { efforts: ["low"], defaultEffort: "low" },
  }
  const manager = createModelSettingsManager(
    createConfiguredModelsManager({
      provider: "work",
      models: [{ id: "coder" }],
    }),
    () => settings,
  )
  const active = manager.capture?.()
  settings.coder = { efforts: ["high"], defaultEffort: "high" }
  expect(
    active?.resolve({ provider: "work", model: "coder" }).defaultEffort,
  ).toBe("low")
  expect((await active?.listModels())?.[0]?.defaultEffort).toBe("low")
  expect(
    manager.resolve({ provider: "work", model: "coder" }).defaultEffort,
  ).toBe("high")
})

it.each([
  { efforts: [] },
  { efforts: ["low"] },
])("validates effective efforts $efforts without dropping the source speed contract", async ({
  efforts,
}) => {
  const source = createConfiguredModelsManager({
    provider: "work",
    models: [
      {
        id: "coder",
        efforts: ["low", "high"],
        defaultEffort: "high",
        speeds: ["standard"],
      },
    ],
  })
  const manager = createModelSettingsManager(source, () => ({
    coder: { efforts },
  }))
  expect(
    manager.resolve({ provider: "work", model: "coder" }).defaultEffort,
  ).toBeUndefined()
  const [listed] = await manager.listModels()
  expect(listed?.efforts).toEqual(efforts)
  expect(listed?.defaultEffort).toBeUndefined()
  expect(
    source.resolve({ provider: "work", model: "coder" }).defaultEffort,
  ).toBe("high")
  expect(() =>
    manager.validate({ provider: "work", model: "coder", effort: "high" }),
  ).toThrow("not supported")
  expect(() =>
    manager.validate({ provider: "work", model: "coder", speed: "fast" }),
  ).toThrow("not supported")
})

it.each([
  { defaultEffort: "invalid" },
  { efforts: ["low"], defaultEffort: "high" },
])("rejects explicit defaults outside the effective effort list %j", async (override) => {
  const manager = createModelSettingsManager(
    createConfiguredModelsManager({
      provider: "work",
      models: [
        { id: "coder", efforts: ["low", "high"], defaultEffort: "high" },
      ],
    }),
    () => ({ coder: override }),
  )
  expect(() => manager.resolve({ provider: "work", model: "coder" })).toThrow(
    "Default effort",
  )
  await expect(manager.listModels()).rejects.toThrow("Default effort")
})

it("limits user budgets to the source model's known hard limits", async () => {
  const source = createConfiguredModelsManager({
    provider: "work",
    models: [
      {
        id: "coder",
        contextWindowTokens: 64_000,
        maxContextWindowTokens: 128_000,
        maxOutputTokens: 8_000,
      },
    ],
  })
  const manager = createModelSettingsManager(source, () => ({
    coder: {
      contextWindowTokens: 256_000,
      maxContextWindowTokens: 512_000,
      maxOutputTokens: 16_000,
    },
  }))
  const selection = { provider: "work", model: "coder" }
  expect(manager.resolve(selection).maxOutputTokens).toBe(8_000)
  expect(manager.capacity(selection)).toMatchObject({
    contextWindowTokens: 128_000,
    maxContextWindowTokens: 128_000,
  })
  expect((await manager.listModels())[0]).toMatchObject({
    contextWindowTokens: 128_000,
    maxContextWindowTokens: 128_000,
    maxOutputTokens: 8_000,
  })
  expect(source.capacity(selection)).toMatchObject({
    contextWindowTokens: 64_000,
    maxContextWindowTokens: 128_000,
  })
})

it("narrows the current window when a user maximum is below the source default", async () => {
  const manager = createModelSettingsManager(
    createConfiguredModelsManager({
      provider: "work",
      models: [{ id: "coder", contextWindowTokens: 64_000 }],
    }),
    () => ({ coder: { maxContextWindowTokens: 32_000 } }),
  )
  const selection = { provider: "work", model: "coder" }
  expect(manager.capacity(selection)).toMatchObject({
    contextWindowTokens: 32_000,
    maxContextWindowTokens: 32_000,
  })
  expect((await manager.listModels())[0]).toMatchObject({
    contextWindowTokens: 32_000,
    maxContextWindowTokens: 32_000,
  })
})

it("captures user model settings for active Turns while applying new settings to later Turns", async () => {
  let settings: ProviderModelSettings = {
    coder: { maxOutputTokens: 1000, defaultEffort: "low" },
  }
  const seen: (string | undefined)[] = []
  const registry = createProviderRegistry(
    {
      work: createModelProvider({
        info: {
          id: "work",
          wireApi: "openai_responses",
          capabilities: {},
        },
        models: createConfiguredModelsManager({
          provider: "work",
          models: [
            { id: "coder", efforts: ["low", "high"], defaultEffort: "high" },
          ],
        }),
        stream: async function* (request) {
          seen.push(request.reasoning?.defaultEffort)
          yield {
            type: "response",
            response: { stopReason: "end_turn", content: [] },
          }
        },
      }),
    },
    { settings: () => settings },
  )
  const client = registry.createClient()
  const active = client.startTurn("work")
  settings = { coder: { maxOutputTokens: 2000, defaultEffort: "high" } }
  const next = client.startTurn("work")
  expect(
    active.models.resolve({ provider: "work", model: "coder" }).maxOutputTokens,
  ).toBe(1000)
  expect(
    next.models.resolve({ provider: "work", model: "coder" }).maxOutputTokens,
  ).toBe(2000)
  for (const turn of [active, next])
    for await (const event of turn.stream({
      target: {
        provider: "work",
        model: "coder",
        instructionProfileId: "default",
      },
      system: [],
      messages: [],
      tools: [],
      toolWireProtocol: "eager",
      signal: new AbortController().signal,
    }))
      void event
  expect(seen).toEqual(["low", "high"])
  await client.close()
  await registry.close()
})

it("does not turn a generation model into a chat model through a visibility override", async () => {
  const source = createDiscoveringModelsManager({
    provider: "grok",
    identity: async () => "account",
    discover: async () => [
      { id: "new-coder" },
      { id: "draw", kind: "image" },
      { id: "film", kind: "video" },
    ],
  })
  const manager = createModelSettingsManager(source, () => ({
    draw: { visible: true },
    film: { visible: true },
  }))
  expect(
    (await manager.listModels({ includeHidden: true })).map((m) => m.model),
  ).toEqual(["new-coder"])
  expect(() => manager.resolve({ provider: "grok", model: "draw" })).toThrow(
    "not a chat model",
  )
  expect(() => manager.validate({ provider: "grok", model: "film" })).toThrow(
    "not a chat model",
  )
})

it("does not resurrect native non-chat models from settings when discovery omits them", async () => {
  const source = createConfiguredModelsManager({
    provider: "personal",
    serviceId: "openai",
    catalogProvider: "openai",
    wireApi: "openai_responses",
    models: [],
  })
  const manager = createModelSettingsManager(source, () => ({
    "whisper-1": { visible: true },
    "gpt-image-1": { visible: true },
    "custom-future-model": { visible: true },
  }))
  expect(
    (await manager.listModels({ includeHidden: true })).map(
      (model) => model.model,
    ),
  ).toEqual(["custom-future-model"])
  expect(() =>
    manager.resolve({ provider: "personal", model: "whisper-1" }),
  ).toThrow("not a chat model")
  expect(
    manager.resolve({ provider: "personal", model: "custom-future-model" })
      .model,
  ).toBe("custom-future-model")
})
