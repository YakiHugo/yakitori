import { describe, expect, it, vi } from "vitest"
import { discoverCodexModels } from "../../src/runtime/models/model-discovery.ts"
import { createDiscoveringModelsManager } from "../../src/runtime/models/models-manager.ts"

describe("provider model discovery", () => {
  it("rejects contradictory Codex effort metadata before publishing a catalog", async () => {
    await expect(
      discoverCodexModels({
        baseUrl: "https://chatgpt.example/backend-api/codex",
        accessToken: "test",
        fetchFn: async () =>
          Response.json({
            models: [
              {
                slug: "gpt-new-coder",
                default_reasoning_level: "medium",
                supported_reasoning_levels: [{ effort: "low" }],
              },
            ],
          }),
      }),
    ).rejects.toThrow("unsupported default effort")
  })

  it("lets discovered disabled capabilities override a known model's bundled tools", async () => {
    const manager = createDiscoveringModelsManager({
      provider: "codex",
      identity: async () => "account",
      discover: () =>
        discoverCodexModels({
          baseUrl: "https://chatgpt.example/backend-api/codex",
          accessToken: "test",
          fetchFn: async () =>
            new Response(
              JSON.stringify({
                models: [
                  {
                    slug: "gpt-6-astra",
                    input_modalities: ["text"],
                    shell_type: "disabled",
                    apply_patch_tool_type: null,
                    supports_search_tool: false,
                  },
                ],
              }),
            ),
        }),
    })
    await manager.refresh()
    expect(
      manager.resolve({ provider: "codex", model: "gpt-6-astra" }),
    ).toMatchObject({
      inputModalities: ["text"],
      imageDetailModes: [],
      shellToolType: "disabled",
      supportsNativeToolSearch: false,
      supportsCustomTools: false,
    })
    expect(
      manager.resolve({ provider: "codex", model: "gpt-6-astra" })
        .applyPatchToolType,
    ).toBeUndefined()
  })

  it("serves an expired cache while revalidating, and retains it after discovery fails", async () => {
    let now = 0
    const discover = vi
      .fn<
        () => Promise<readonly [{ id: string; contextWindowTokens: number }]>
      >()
      .mockResolvedValueOnce([
        { id: "gpt-5.6-sol", contextWindowTokens: 333_000 },
      ])
      .mockRejectedValue(new Error("offline"))
    const manager = createDiscoveringModelsManager({
      provider: "codex",
      identity: async () => "account",
      discover,
      now: () => now,
      ttlMs: 100,
    })

    expect((await manager.listModels())[0]?.model).toBe("gpt-5.6-sol")
    expect(
      manager.capacity({ provider: "codex", model: "gpt-5.6-sol" }),
    ).toMatchObject({ contextWindowTokens: 333_000 })

    now = 101
    // The expired cache is served immediately; revalidation runs behind it.
    const models = await manager.listModels()
    expect(models.some((model) => model.model === "gpt-5.6-sol")).toBe(true)
    await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(2))
    expect(
      manager.capacity({ provider: "codex", model: "gpt-5.6-sol" }),
    ).toMatchObject({ contextWindowTokens: 333_000 })
  })

  it("keeps conservative capabilities for a discovered model without a bundled profile", async () => {
    const manager = createDiscoveringModelsManager({
      provider: "codex",
      identity: async () => "account",
      discover: async () => [
        { id: "future-model", contextWindowTokens: 42_000 },
      ],
    })

    await manager.refresh()

    expect(
      manager.resolve({ provider: "codex", model: "future-model" }),
    ).toMatchObject({
      model: "future-model",
      usedFallbackModelMetadata: true,
    })
  })
})

it("exposes unknown models while keeping generation models out of the chat directory", async () => {
  const grok = createDiscoveringModelsManager({
    provider: "grok",
    identity: async () => "account",
    discover: async () => [
      { id: "grok-4.6" },
      { id: "grok-imagine-image", kind: "image" },
      { id: "unknown-model" },
    ],
  })
  expect((await grok.listModels()).map((model) => model.model)).toEqual([
    "grok-4.6",
    "unknown-model",
  ])
  expect(
    (await grok.listModels({ includeHidden: true })).map(
      (model) => model.model,
    ),
  ).toEqual(["grok-4.6", "unknown-model"])
  const codex = createDiscoveringModelsManager({
    provider: "codex",
    identity: async () => "account",
    discover: async () => [
      {
        id: "gpt-new-coder",
        instructions: "Official new coding-agent instructions",
      },
    ],
  })
  expect((await codex.listModels())[0]?.model).toBe("gpt-new-coder")
  expect(
    codex.resolve({ provider: "codex", model: "gpt-new-coder" }).instructions,
  ).toBe("Official new coding-agent instructions")
})
