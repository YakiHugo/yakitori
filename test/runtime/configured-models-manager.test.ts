import { describe, expect, it } from "vitest"
import { createConfiguredModelsManager } from "../../src/runtime/models/configured-models-manager.ts"

describe("configured models manager", () => {
  it("validates wire instruction profile IDs before using native model metadata", () => {
    expect(() =>
      createConfiguredModelsManager({
        provider: "custom",
        models: [
          { id: "custom-model", instructionProfileId: "unknown-profile" },
        ],
      }),
    ).toThrow("Unknown instruction profile ID")
  })

  it("does not infer catalog capabilities from a connection name or model prefix", () => {
    const namedLikeCatalog = createConfiguredModelsManager({
      provider: "openai",
      models: [{ id: "gpt-6-sol" }],
    })
    const unknownVersion = createConfiguredModelsManager({
      provider: "work",
      catalogProvider: "openai",
      models: [{ id: "gpt-6-sol-custom" }],
    })

    for (const [manager, model] of [
      [namedLikeCatalog, "gpt-6-sol"],
      [unknownVersion, "gpt-6-sol-custom"],
    ] as const) {
      const selection = { provider: manager.provider, model }
      expect(manager.resolve(selection)).toMatchObject({
        instructionProfileId: "default",
        inputModalities: ["text"],
        shellToolType: "unified_exec",
        fileEditingToolType: "edit_write",
        supportsNativeToolSearch: false,
        supportsCustomTools: false,
        usedFallbackModelMetadata: true,
      })
      expect(manager.capacity(selection)).toBeUndefined()
      expect(() =>
        manager.validate({ ...selection, effort: "high" }),
      ).not.toThrow()
      expect(() => manager.validate({ ...selection, speed: "fast" })).toThrow(
        "Speed fast is not supported",
      )
    }
  })

  it.each([
    { efforts: [] },
    { efforts: ["low"] },
  ])("replaces inherited limits and removes defaults outside configured efforts $efforts", async ({
    efforts,
  }) => {
    const manager = createConfiguredModelsManager({
      provider: "work",
      catalogProvider: "openai",
      models: [
        {
          id: "gpt-6-sol",
          contextWindowTokens: 100_000,
          maxOutputTokens: 4_000,
          inputModalities: ["text"],
          efforts,
        },
      ],
    })
    const selection = { provider: "work", model: "gpt-6-sol" }

    expect(manager.resolve(selection)).toMatchObject({
      inputModalities: ["text"],
      maxOutputTokens: 4_000,
      efforts,
    })
    expect(manager.resolve(selection).defaultEffort).toBeUndefined()
    expect(manager.capacity(selection)?.contextWindowTokens).toBe(100_000)
    expect((await manager.listModels())[0]).toMatchObject({
      efforts,
      effortStyle: efforts.length === 0 ? "none" : "levels",
    })
    expect((await manager.listModels())[0]?.defaultEffort).toBeUndefined()
    expect(() => manager.validate({ ...selection, effort: "medium" })).toThrow(
      "Reasoning effort medium is not supported",
    )
  })

  it("caps Responses tool capabilities and speeds when the connection uses Chat Completions", async () => {
    const manager = createConfiguredModelsManager({
      provider: "chat-gateway",
      catalogProvider: "openai",
      wireApi: "openai_chat_completions",
      models: [{ id: "gpt-6-sol" }],
    })
    const model = manager.resolve({
      provider: "chat-gateway",
      model: "gpt-6-sol",
    })

    expect(model).toMatchObject({
      instructionProfileId: "gpt-6-sol",
      fileEditingToolType: "edit_write",
      supportsCustomTools: false,
      supportsNativeToolSearch: false,
    })
    expect(model.applyPatchToolType).toBeUndefined()
    expect(model.speeds).toBeUndefined()
    expect((await manager.listModels())[0]?.speeds).toBeUndefined()
    expect(() =>
      manager.validate({
        provider: "chat-gateway",
        model: "gpt-6-sol",
        speed: "fast",
      }),
    ).toThrow("Speed fast is not supported")
  })

  it("retains native Messages tool search only for an exact Anthropic model", () => {
    const anthropic = createConfiguredModelsManager({
      provider: "claude-work",
      catalogProvider: "anthropic",
      wireApi: "anthropic_messages",
      models: [{ id: "claude-sonnet-4-6" }, { id: "claude-custom" }],
    })
    const responsesModel = createConfiguredModelsManager({
      provider: "messages-gateway",
      catalogProvider: "openai",
      wireApi: "anthropic_messages",
      models: [{ id: "gpt-6-sol" }],
    })

    expect(
      anthropic.resolve({
        provider: "claude-work",
        model: "claude-sonnet-4-6",
      }),
    ).toMatchObject({
      supportsNativeToolSearch: true,
      supportsCustomTools: false,
      fileEditingToolType: "edit_write",
    })
    expect(
      anthropic.resolve({ provider: "claude-work", model: "claude-custom" })
        .supportsNativeToolSearch,
    ).toBe(false)
    expect(
      responsesModel.resolve({
        provider: "messages-gateway",
        model: "gpt-6-sol",
      }).supportsNativeToolSearch,
    ).toBe(false)
  })

  it("rejects defaults outside the model's configured effort levels", () => {
    expect(() =>
      createConfiguredModelsManager({
        provider: "work",
        models: [{ id: "custom", efforts: ["low"], defaultEffort: "high" }],
      }),
    ).toThrow("Default effort high is not supported")
  })

  it("rejects empty and repeated model IDs before exposing a directory", () => {
    expect(() =>
      createConfiguredModelsManager({
        provider: "work",
        models: [{ id: " " }],
      }),
    ).toThrow("Invalid or duplicate configured model ID")
    expect(() =>
      createConfiguredModelsManager({
        provider: "work",
        models: [{ id: "custom" }, { id: "custom" }],
      }),
    ).toThrow("Invalid or duplicate configured model ID")
  })
})

it.each([
  { serviceId: "longcat", chatOnly: true },
  { serviceId: "sensenova", chatOnly: true },
  { serviceId: "tencent", chatOnly: false },
])("preserves $serviceId restriction scope for an unverified configured model", async ({
  serviceId,
  chatOnly,
}) => {
  const manager = createConfiguredModelsManager({
    provider: "personal",
    serviceId,
    wireApi: "openai_chat_completions",
    models: [
      {
        id: "unverified-model",
        inputModalities: ["text", "image"],
        efforts: ["high"],
        defaultEffort: "high",
        speeds: ["fast"],
        contextWindowTokens: 9_000,
        maxOutputTokens: 2_000,
      },
    ],
  })
  const target = { provider: "personal", model: "unverified-model" }
  const model = manager.resolve(target)
  expect(model.toolPolicy).toBe(chatOnly ? "chat_only" : undefined)
  expect(model.inputModalities).toEqual(chatOnly ? ["text"] : ["text", "image"])
  expect(model.shellToolType).toBe(chatOnly ? "disabled" : "unified_exec")
  expect(model.fileEditingToolType).toBe(chatOnly ? "none" : "edit_write")
  expect(model.efforts).toEqual(chatOnly ? [] : ["high"])
  expect(model.defaultEffort).toBe(chatOnly ? undefined : "high")
  expect(model.speeds).toEqual(chatOnly ? [] : ["fast"])
  expect(model.maxOutputTokens).toBe(2_000)
  expect(manager.capacity(target)?.contextWindowTokens).toBe(9_000)
  expect((await manager.listModels())[0]?.toolPolicy).toBe(model.toolPolicy)
})
