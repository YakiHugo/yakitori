import { describe, expect, it } from "vitest"
import { createConfiguredModelsManager } from "../../../src/runtime/models/configured-models-manager.ts"
import type { ModelTarget } from "../../../src/runtime/models/model.ts"
import { SessionConfiguration } from "../../../src/runtime/session-configuration.ts"
import { toOpenAITools } from "../../../src/runtime/providers/openai-provider.ts"
import { createToolRegistry } from "../../../src/runtime/tools/registry.ts"
import { captureStepContext } from "../../../src/runtime/tools/spec-plan.ts"
import type { RuntimeTool } from "../../../src/runtime/tools/types.ts"

describe("Step tool planning", () => {
  it.each([
    {
      wireApi: "gemini_generate_content",
      model: "gemini-2.5-pro",
      user: true,
      tool: false,
    },
    {
      wireApi: "gemini_generate_content",
      model: "gemini-2.5-flash",
      user: true,
      tool: false,
    },
    {
      wireApi: "gemini_generate_content",
      model: "gemini-2.5-flash-lite",
      user: true,
      tool: false,
    },
    {
      wireApi: "gemini_generate_content",
      model: "models/gemini-3.8-flash",
      user: true,
      tool: true,
    },
    {
      wireApi: "gemini_generate_content",
      model: "gemini-4-custom",
      user: false,
      tool: false,
    },
    {
      wireApi: "openai_chat_completions",
      model: "gpt-6-astra",
      effort: "high",
      user: true,
      tool: false,
    },
    {
      wireApi: "openai_chat_completions",
      model: "gpt-6.1-sol",
      effort: "low",
      user: true,
      tool: false,
    },
    {
      wireApi: "openai_chat_completions",
      model: "gpt-6-sol",
      effort: "none",
      user: true,
      tool: true,
    },
    {
      wireApi: "openai_chat_completions",
      model: "gpt-6-sol",
      effort: "high",
      user: true,
      tool: false,
    },
    {
      wireApi: "openai_chat_completions",
      model: "gpt-5.1-codex",
      user: false,
      tool: false,
    },
    {
      wireApi: "openai_chat_completions",
      model: "gpt-custom",
      user: false,
      tool: false,
    },
    {
      wireApi: "gemini_interactions",
      model: "gemini-3.8-flash",
      user: true,
      tool: false,
    },
    {
      wireApi: "openai_responses",
      model: "gpt-6-astra",
      user: true,
      tool: true,
    },
    {
      wireApi: "anthropic_messages",
      model: "claude-sonnet-4-6",
      user: true,
      tool: true,
    },
  ] as const)("separates user/tool PDF capability for $wireApi/$model", async (entry) => {
    const provider = "personal"
    const models = createConfiguredModelsManager({
      provider,
      catalogProvider:
        entry.wireApi === "anthropic_messages" ? "anthropic" : "openai",
      wireApi: entry.wireApi,
      models: [
        {
          id: entry.model,
          inputModalities: ["text", "image"],
          efforts: ["none", "low", "high"],
        },
      ],
    })
    const registry = createToolRegistry([])
    const selection = {
      provider,
      model: entry.model,
      ...("effort" in entry ? { effort: entry.effort } : {}),
    }
    const configuration = SessionConfiguration.create(
      {
        selection,
        workspaceRoot: "/workspace",
        enabledTools: [],
        approvalPolicy: "always_approve",
        promptCacheKey: "pdf",
      },
      models,
    ).resolveStep(selection, models)
    for (const nativePdf of [true, false]) {
      const step = captureStepContext({
        registry,
        configuration,
        wireApi: entry.wireApi,
        nativePdf,
      })
      expect(step.documentReading.nativePdf).toBe(nativePdf && entry.tool)
      expect(step.userDocumentReading.nativePdf).toBe(nativePdf && entry.user)
      if (
        nativePdf &&
        entry.user &&
        (entry.wireApi === "gemini_generate_content" ||
          entry.wireApi === "gemini_interactions")
      ) {
        expect(step.userDocumentReading.nativePdfLimits).toEqual({
          maxFileBytes: 50_000_000,
          maxRequestPages: 1_000,
          maxInlineBytes: 100_000_000,
        })
      }
      if (
        nativePdf &&
        entry.user &&
        (entry.wireApi === "openai_chat_completions" ||
          entry.wireApi === "openai_responses")
      ) {
        expect(step.userDocumentReading.nativePdfLimits).toEqual({
          maxFileBytes: 50_000_000,
          fileLimitExclusive: true,
          maxRequestBytes: 50_000_000,
        })
      }
      if (!nativePdf)
        expect(step.userDocumentReading.nativePdfLimits).toBeUndefined()
      await step.toolRouter.release()
    }
    await registry.dispose()
  })

  it.each([
    { model: "claude-sonnet-5-5", configuredWindow: 200_000, media: 600 },
    { model: "claude-opus-5-5", configuredWindow: 1_000, media: 600 },
    { model: "claude-haiku-5-5", configuredWindow: 1_000, media: 600 },
    { model: "claude-fable-5-1", configuredWindow: 1_000, media: 600 },
    { model: "claude-opus-5", configuredWindow: 1_000, media: 600 },
    { model: "claude-sonnet-5", configuredWindow: 1_000, media: 600 },
    { model: "claude-fable-5", configuredWindow: 1_000, media: 600 },
    { model: "claude-opus-4-8", configuredWindow: 1_000, media: 600 },
    { model: "claude-opus-4-7", configuredWindow: 1_000, media: 600 },
    { model: "claude-sonnet-4-6", configuredWindow: 200_000, media: 600 },
    { model: "claude-opus-4-6", configuredWindow: 1_000, media: 600 },
    { model: "claude-haiku-4-5", configuredWindow: 1_000_000, media: 100 },
    { model: "claude-custom", configuredWindow: 1_000_000, media: 100 },
  ])("uses verified media capacity rather than the configured window for $model", async ({
    model,
    configuredWindow,
    media,
  }) => {
    const provider = "personal"
    const models = createConfiguredModelsManager({
      provider,
      catalogProvider: "anthropic",
      wireApi: "anthropic_messages",
      models: [
        {
          id: model,
          contextWindowTokens: configuredWindow,
          inputModalities: ["text", "image"],
        },
      ],
    })
    const selection = { provider, model }
    const registry = createToolRegistry([])
    const configuration = SessionConfiguration.create(
      {
        selection,
        workspaceRoot: "/workspace",
        enabledTools: [],
        approvalPolicy: "always_approve",
        promptCacheKey: "pdf",
      },
      models,
    ).resolveStep(selection, models)
    const step = captureStepContext({
      registry,
      configuration,
      nativePdf: true,
      wireApi: "anthropic_messages",
    })
    const limits = {
      maxInlineBytes: 32_000_000,
      maxRequestMediaUnits: media,
      ...(model === "claude-custom" ? { mediaLimitIsConservative: true } : {}),
    }
    expect(step.documentReading).toEqual({
      nativePdf: true,
      images: true,
      nativePdfLimits: limits,
    })
    expect(step.userDocumentReading).toEqual(step.documentReading)
    await step.toolRouter.release()
    await registry.dispose()
  })

  it.each([
    target("openai", "gpt-5", "codex"),
    target("anthropic", "claude-sonnet-4-6", "anthropic"),
    target("faux", "model", "default"),
  ])("uses explicit Gemini wire capabilities before legacy provider $provider defaults", async (target) => {
    const registry = createToolRegistry()
    registry.replaceExternalSource("calendar", [externalDeferredTool()])
    const step = captureStepContext({
      registry,
      configuration: configuration(target, registry.trustedToolNames()),
      wireApi: "gemini_generate_content",
    })
    expect(step.toolWireProtocol).toBe("meta_dispatch")
    expect(step.toolRouter.modelDefinitions.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["tool_search", "use_tool"]),
    )
    expect(
      step.toolRouter.modelDefinitions.every((tool) => tool.kind !== "custom"),
    ).toBe(true)
    await step.toolRouter.release()
    await registry.dispose()
  })

  it("lets Turn capabilities restrict the Responses tool defaults", async () => {
    const registry = createToolRegistry()
    registry.replaceExternalSource("calendar", [externalDeferredTool()])
    const step = captureStepContext({
      registry,
      configuration: configuration(
        target("openai", "gpt-5", "codex"),
        registry.trustedToolNames(),
      ),
      wireApi: "openai_responses",
      toolCapabilities: { supportsCustomTools: false },
    })

    expect(step.toolWireProtocol).toBe("meta_dispatch")
    expect(step.toolRouter.modelDefinitions.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["tool_search", "use_tool"]),
    )
    expect(
      step.toolRouter.modelDefinitions.every((tool) => tool.kind !== "custom"),
    ).toBe(true)
    await step.toolRouter.release()
    await registry.dispose()
  })

  it("keeps image tools disabled for text-only Chat models", async () => {
    const models = createConfiguredModelsManager({
      provider: "text-only",
      wireApi: "openai_chat_completions",
      models: [{ id: "model", inputModalities: ["text"] }],
    })
    const registry = createToolRegistry()
    const selection = { provider: "text-only", model: "model" }
    const config = SessionConfiguration.create(
      {
        selection,
        workspaceRoot: "/workspace",
        enabledTools: registry.trustedToolNames(),
        approvalPolicy: "always_approve",
        promptCacheKey: "text-only",
      },
      models,
    )
    const step = captureStepContext({
      registry,
      configuration: config.resolveStep(selection, models),
      wireApi: "openai_chat_completions",
    })
    expect(step.documentReading).toEqual({ nativePdf: false, images: false })
    expect(
      step.toolRouter.modelDefinitions.map(({ name }) => name),
    ).not.toContain("view_image")
    await step.toolRouter.release()
    await registry.dispose()
  })

  it("reproduces the same tool bytes after switching away and back", async () => {
    const registry = createToolRegistry()
    const enabledTools = registry.trustedToolNames()
    const codex = target("codex", "gpt-5.6-sol", "codex")
    const first = captureStepContext({
      registry,
      configuration: configuration(codex, enabledTools),
    })
    const firstBytes = JSON.stringify(first.toolRouter.modelDefinitions)
    await first.toolRouter.release()
    const anthropic = captureStepContext({
      registry,
      configuration: configuration(
        target("anthropic", "claude-sonnet-4-6", "anthropic"),
        enabledTools,
      ),
    })
    await anthropic.toolRouter.release()
    const second = captureStepContext({
      registry,
      configuration: configuration(codex, enabledTools),
    })

    expect(JSON.stringify(second.toolRouter.modelDefinitions)).toBe(firstBytes)
  })

  it("keeps external definition order stable across source refresh order", async () => {
    const registry = createToolRegistry()
    registry.replaceExternalSource("calendar", [
      externalDeferredTool("z_events"),
      externalDeferredTool("a_events"),
    ])
    const modelTarget = target("codex", "gpt-5.6-sol", "codex")
    const enabledTools = registry.trustedToolNames()
    const first = captureStepContext({
      registry,
      configuration: configuration(modelTarget, enabledTools),
    })
    const firstBytes = JSON.stringify(first.toolRouter.modelDefinitions)
    await first.toolRouter.release()

    registry.replaceExternalSource("calendar", [
      externalDeferredTool("a_events"),
      externalDeferredTool("z_events"),
    ])
    const second = captureStepContext({
      registry,
      configuration: configuration(modelTarget, enabledTools),
    })

    expect(JSON.stringify(second.toolRouter.modelDefinitions)).toBe(firstBytes)
  })

  it("keeps native search results out of the GPT shell prefix and preserves direct search under approval", async () => {
    const registry = createToolRegistry(undefined, { shellHasRipgrep: true })
    const settings = configuration(
      target("codex", "gpt-6.3-astra", "gpt-6.3-astra"),
      registry.trustedToolNames(),
    )
    const plan = () =>
      captureStepContext({ registry, configuration: settings }).toolRouter
    const initial = plan()
    const tools = toOpenAITools(initial.modelDefinitions)
    expect(initial.definitions.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "run_script",
        "read_file",
        "apply_patch",
        "exec_command",
      ]),
    )
    expect(initial.search("grep")[0]?.name).toBe("grep")
    expect(
      initial.definitions.some(
        ({ name }) => name === "grep" || name === "glob",
      ),
    ).toBe(false)
    registry.replaceExternalSource("calendar", [externalDeferredTool()])
    const next = plan()
    expect(toOpenAITools(next.modelDefinitions)).toEqual(tools)
    const limited = captureStepContext({
      registry,
      configuration: { ...settings, approvalPolicy: "auto_file_tools" },
    }).toolRouter
    expect(limited.definitions.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["grep", "glob"]),
    )
    await Promise.all([initial.release(), next.release(), limited.release()])
    await registry.dispose()
  })

  it("keeps meta-dispatch and native deferred projections isolated", async () => {
    const registry = createToolRegistry()
    registry.replaceExternalSource("calendar", [externalDeferredTool()])
    const enabledTools = registry.trustedToolNames()
    const kimiTarget = target("kimi-code", "k3", "kimi-code")
    const kimi = captureStepContext({
      registry,
      configuration: configuration(kimiTarget, enabledTools),
    })
    expect(kimi.toolRouter.modelDefinitions.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["tool_search", "use_tool"]),
    )
    expect(
      kimi.toolRouter.modelDefinitions.map(({ name }) => name),
    ).not.toContain("calendar__search_events")
    expect(kimi.toolRouter.search("calendar events")).toMatchObject([
      { name: "calendar__search_events" },
    ])
    await kimi.toolRouter.release()

    const anthropicTarget = target(
      "anthropic",
      "claude-sonnet-4-6",
      "anthropic",
    )
    const anthropic = captureStepContext({
      registry,
      configuration: configuration(anthropicTarget, enabledTools),
    })
    expect(
      anthropic.toolRouter.modelDefinitions.map(({ name }) => name),
    ).toEqual(
      expect.arrayContaining(["tool_search", "calendar__search_events"]),
    )
    expect(
      anthropic.toolRouter.modelDefinitions.map(({ name }) => name),
    ).not.toContain("use_tool")
    await anthropic.toolRouter.release()

    const kimiAgain = captureStepContext({
      registry,
      configuration: configuration(kimiTarget, enabledTools),
    })
    expect(
      kimiAgain.toolRouter.modelDefinitions.map(({ name }) => name),
    ).toEqual(expect.arrayContaining(["tool_search", "use_tool"]))
    expect(
      kimiAgain.toolRouter.modelDefinitions.map(({ name }) => name),
    ).not.toContain("calendar__search_events")
  })
})

function target(
  provider: string,
  model: string,
  instructionProfileId: string,
): ModelTarget {
  return { provider, model, instructionProfileId }
}

function configuration(
  modelTarget: ModelTarget,
  enabledTools: readonly string[],
) {
  const selection = {
    provider: modelTarget.provider,
    model: modelTarget.model,
    ...(modelTarget.effort === undefined ? {} : { effort: modelTarget.effort }),
    ...(modelTarget.speed === undefined ? {} : { speed: modelTarget.speed }),
  }
  return SessionConfiguration.create({
    selection,
    workspaceRoot: "/workspace",
    enabledTools,
    approvalPolicy: "always_approve",
    promptCacheKey: "step-test",
  }).resolveStep(selection)
}

function externalDeferredTool(name = "search_events"): RuntimeTool {
  return {
    toolName: { namespace: "calendar", name },
    exposure: "deferred",
    description: "Search calendar events",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
    effect: "observe",
    approvalRequirement: { kind: "none" },
    async execute() {
      return { ok: true, output: {}, content: "found" }
    },
  }
}

it.each([
  ["anthropic", "anthropic_messages", true],
  ["anthropic", "openai_chat_completions", false],
  [undefined, "anthropic_messages", false],
  ["kimi-code", "anthropic_messages", true],
  ["moonshot", "openai_responses", true],
  ["moonshot", "openai_chat_completions", false],
  ["gemini", "gemini_generate_content", true],
  ["gemini", "gemini_interactions", false],
  ["gemini", "openai_chat_completions", false],
  ["qwen", "openai_chat_completions", true],
  ["qwen", "openai_responses", false],
  [undefined, "openai_chat_completions", false],
] as const)("captures native image delegation from service and protocol, not provider label (%s, %s)", (serviceId, wireApi, expected) => {
  const step = captureStepContext({
    registry: createToolRegistry([]),
    configuration: configuration(
      target(
        "anthropic",
        serviceId === "qwen" ? "qwen3.8-max" : "claude-sonnet-4-6",
        "anthropic",
      ),
      [],
    ),
    ...(serviceId === undefined ? {} : { serviceId }),
    wireApi,
  })
  expect(step.deferImagePreparation).toBe(expected)
})
