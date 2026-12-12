import { expect, it } from "vitest"
import {
  resolveModel,
  resolveModelWireEffort,
} from "../../src/runtime/models/model-catalog.ts"
import { discoverCodexModels } from "../../src/runtime/models/model-discovery.ts"
import {
  createDiscoveringModelsManager,
  createStaticModelsManager,
} from "../../src/runtime/models/models-manager.ts"
import { getModelInstructions } from "../../src/runtime/prompt-registry.ts"
import manifest from "../../src/runtime/prompts/manifest.json" with {
  type: "json",
}

// Metadata verified against openai/codex models.json @ 7e8143a8970394e38830ff7b30143da539bd0a18.
// GPT-6.3 Astra verified against the same catalog at rust-v0.177.3.
it.each([
  ["gpt-6.3-astra", 272000],
  ["gpt-6.1-sol", 272000],
  ["gpt-6.1-terra", 500000],
] as const)("provides offline %s metadata without substituting public API limits", async (model, contextWindowTokens) => {
  const manager = createStaticModelsManager("personal", "codex")
  const target = { provider: "personal", model }
  const resolved = manager.resolve(target)
  expect(
    (await manager.listModels()).some((entry) => entry.model === model),
  ).toBe(true)
  expect(resolved).toMatchObject({
    inputModalities: ["text", "image"],
    imageDetailModes: ["high", "original"],
    defaultEffort: "low",
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    multiAgentReasoningEffort: "xhigh",
    speeds: ["standard", "fast"],
    shellToolType: "unified_exec",
    applyPatchToolType: "custom",
    supportsNativeToolSearch: true,
    usedFallbackModelMetadata: false,
    toolOutputTruncation: { mode: "tokens", limit: 10000 },
  })
  expect(manager.capacity(target)).toEqual({
    contextWindowTokens,
    maxContextWindowTokens: 872000,
    effectiveContextWindowPercent: 95,
    contextWindowScope: "input",
  })
  expect(() =>
    manager.validate({ ...target, effort: "ultra", speed: "fast" }),
  ).not.toThrow()
  expect(resolveModelWireEffort({ ...target, effort: "ultra" }, resolved)).toBe(
    "xhigh",
  )
  expect(getModelInstructions(resolved)).toMatchObject({
    id: model,
    revision: manifest[model].sha256,
  })
  expect(resolveModel({ provider: "openai", model }).imageDetailModes).toEqual([
    "high",
  ])
  expect(
    resolveModel({ provider: "codex", model: `${model}-custom` })
      .usedFallbackModelMetadata,
  ).toBe(true)
})

it.each([
  "gpt-6.3-astra",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
])("lets fresh %s discovery override bundled image capability and instructions", async (model) => {
  const manager = createDiscoveringModelsManager({
    provider: "personal",
    catalogProvider: "codex",
    identity: async () => "test-account",
    discover: () =>
      discoverCodexModels({
        baseUrl: "https://codex.example",
        accessToken: "test",
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              models: [
                {
                  slug: model,
                  shell_type: "shell_command",
                  apply_patch_tool_type: "freeform",
                  input_modalities: ["text", "image"],
                  supports_image_detail_original: false,
                  context_window: 123456,
                  max_context_window: 234567,
                  model_messages: {
                    instructions_template: "Fresh model-specific instructions",
                  },
                  supported_reasoning_levels: [{ effort: "high" }],
                  default_reasoning_level: "high",
                },
              ],
            }),
          ),
      }),
  })
  await manager.refresh()
  const target = { provider: "personal", model }
  expect(manager.resolve(target)).toMatchObject({
    imageDetailModes: ["high"],
    defaultEffort: "high",
    efforts: ["high"],
  })
  expect(manager.capacity(target)?.contextWindowTokens).toBe(123456)
  expect(getModelInstructions(manager.resolve(target)).text).toBe(
    "Fresh model-specific instructions",
  )
})
