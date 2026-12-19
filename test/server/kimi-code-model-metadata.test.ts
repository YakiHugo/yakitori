import { expect, it, onTestFinished } from "vitest"
import { createProviderRegistry } from "../../src/runtime/models/provider-registry.ts"
import { createConfiguredProvider } from "../../src/server/configured-provider.ts"

it("keeps an unbound relay on generic metadata for directory and settings-only models", () => {
  const provider = createConfiguredProvider(
    "kimi-code",
    {
      name: "Kimi Code relay",
      service: "kimi-code",
      wireApi: "anthropic_messages",
      baseURL: "https://relay.example/coding",
      models: [
        {
          id: "future-code-model",
          contextWindowTokens: 640_000,
          inputModalities: ["text", "image"],
          efforts: ["low", "high", "max"],
        },
      ],
    },
    "fixture",
  )
  const selection = { provider: "kimi-code", model: "future-code-model" }
  expect(provider.info.serviceId).toBeUndefined()
  expect(provider.models.resolve(selection)).toMatchObject({
    instructionProfileId: "default",
    usedFallbackModelMetadata: true,
    inputModalities: ["text", "image"],
  })
  expect(provider.models.capacity(selection)?.contextWindowTokens).toBe(640_000)
  const registry = createProviderRegistry(
    { "kimi-code": provider },
    { settings: () => ({ "settings-only-model": { visible: true } }) },
  )
  onTestFinished(() => registry.close())
  const models = registry.models("kimi-code")
  const settingsOnly = { provider: "kimi-code", model: "settings-only-model" }
  const resolved = models.resolve(settingsOnly)
  expect(resolved).toMatchObject({
    provider: "kimi-code",
    model: "settings-only-model",
    instructionProfileId: "default",
    usedFallbackModelMetadata: true,
    inputModalities: ["text"],
    supportsCustomTools: false,
    supportsNativeToolSearch: false,
  })
  expect(resolved.efforts).toBeUndefined()
  expect(resolved.defaultEffort).toBeUndefined()
  expect(models.capacity(settingsOnly)).toBeUndefined()
})
