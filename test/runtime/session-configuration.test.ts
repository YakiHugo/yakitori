import { describe, expect, it } from "vitest"
import { createStaticModelsManager } from "../../src/runtime/models/models-manager.ts"
import {
  createTurnContext,
  SessionConfiguration,
} from "../../src/runtime/session-configuration.ts"

function resolveSessionConfiguration(
  input: Omit<
    Parameters<typeof SessionConfiguration.create>[0],
    "promptCacheKey"
  >,
) {
  const session = SessionConfiguration.create({
    ...input,
    promptCacheKey: "session-cache",
  })
  return session.resolveStep(input.selection)
}

describe("session configuration", () => {
  it("drops the obsolete response byte cap when restoring an existing session", () => {
    const created = SessionConfiguration.create({
      selection: { provider: "faux", model: "scripted" },
      workspaceRoot: "/workspace",
      promptCacheKey: "existing-session",
      enabledTools: [],
      approvalPolicy: "always_approve",
    })
    expect(created.snapshot.executionPolicyDefaults).not.toHaveProperty(
      "assistantResponseBytes",
    )
    const persisted = {
      ...created.snapshot,
      executionPolicyDefaults: {
        ...created.snapshot.executionPolicyDefaults,
        assistantResponseBytes: 262_144,
      },
    }
    const restored = SessionConfiguration.restore(persisted)
    expect(restored.snapshot).toEqual(created.snapshot)
    expect(
      SessionConfiguration.create({
        selection: persisted.defaultTarget,
        workspaceRoot: persisted.workspaceRoot,
        promptCacheKey: persisted.promptCacheKey,
        enabledTools: persisted.enabledTools,
        approvalPolicy: persisted.approvalPolicy,
        executionPolicy: persisted.executionPolicyDefaults,
      }).snapshot.executionPolicyDefaults,
    ).toEqual(created.snapshot.executionPolicyDefaults)
    expect(
      createTurnContext({
        requestSettings: restored.resolveStep(persisted.defaultTarget),
        mateId: "mate",
        mateRevisionId: "revision",
      }).execution.executionPolicy,
    ).toEqual(created.snapshot.executionPolicyDefaults)
    expect(persisted.executionPolicyDefaults.assistantResponseBytes).toBe(
      262_144,
    )
  })

  const previousDefaultTools = [
    "read_file",
    "view_image",
    "read_document",
    "grep",
    "glob",
    "edit_file",
    "write_file",
    "apply_patch",
    "exec_command",
    "write_stdin",
    "web_fetch",
    "web_search",
    "request_user_input_async",
    "spawn_agent",
    "send_message",
    "followup_task",
    "wait_agent",
    "interrupt_agent",
    "list_agents",
  ]
  const threadTools = [
    "list_threads",
    "read_thread",
    "send_message_to_thread",
    "wait_threads",
    "list_models",
    "create_thread",
  ]

  it("restores creation for prior main sessions but not a messaging-only allowlist", () => {
    const messaging = [
      "list_threads",
      "read_thread",
      "send_message_to_thread",
      "wait_threads",
    ]
    const defaults = [
      ...previousDefaultTools,
      "skill",
      "run_script",
      ...messaging,
      "configure_model_sources",
    ]
    const restore = (enabledTools: string[]) =>
      SessionConfiguration.restore(
        SessionConfiguration.create({
          selection: { provider: "faux", model: "scripted" },
          workspaceRoot: "/workspace",
          promptCacheKey: "old-main",
          enabledTools,
          approvalPolicy: "always_approve",
        }).snapshot,
      ).snapshot.enabledTools
    expect(restore(defaults)).toEqual([
      ...defaults,
      "list_models",
      "create_thread",
    ])
    expect(restore(messaging)).toEqual(messaging)
  })

  it.each(
    [
      previousDefaultTools,
      [
        ...previousDefaultTools,
        "get_goal",
        "create_goal",
        "update_goal",
        "configure_model_sources",
      ],
      [
        ...previousDefaultTools.filter(
          (name) => name !== "request_user_input_async",
        ),
        "get_goal",
        "create_goal",
        "update_goal",
        "configure_model_sources",
      ],
    ].map((enabledTools) => ({ enabledTools })),
  )("adds current collaboration defaults to a complete historical default list with $enabledTools.length tools", ({
    enabledTools,
  }) => {
    const { collaborationToolsVersion: _version, ...legacy } =
      SessionConfiguration.create({
        selection: { provider: "faux", model: "scripted" },
        workspaceRoot: "/workspace",
        promptCacheKey: "historical-session",
        enabledTools,
        approvalPolicy: "always_approve",
        baseInstructions: "Persisted custom instructions remain authoritative.",
      }).snapshot
    const before = structuredClone(legacy)
    const restored = SessionConfiguration.restore(legacy)

    expect(restored.snapshot).toEqual({
      ...legacy,
      collaborationToolsVersion: 2,
      enabledTools: [...enabledTools, ...threadTools],
    })
    expect(legacy).toEqual(before)
    expect(SessionConfiguration.restore(restored.snapshot).snapshot).toEqual(
      restored.snapshot,
    )
  })

  it.each(
    [
      [],
      ["read_file"],
      [
        "spawn_agent",
        "send_message",
        "followup_task",
        "wait_agent",
        "interrupt_agent",
        "list_agents",
      ],
      previousDefaultTools.filter((name) => name !== "web_search"),
      [...previousDefaultTools, "custom_tool"],
      [...previousDefaultTools, "list_threads"],
    ].map((enabledTools) => ({ enabledTools })),
  )("preserves an unknown or restricted historical allowlist with $enabledTools.length tools", ({
    enabledTools,
  }) => {
    const { collaborationToolsVersion: _version, ...legacy } =
      SessionConfiguration.create({
        selection: { provider: "faux", model: "scripted" },
        workspaceRoot: "/workspace",
        promptCacheKey: "restricted-session",
        enabledTools,
        approvalPolicy: "always_approve",
      }).snapshot

    expect(SessionConfiguration.restore(legacy).snapshot.enabledTools).toEqual(
      enabledTools,
    )
  })

  it("keeps an explicit current allowlist authoritative even when it matches the old defaults", () => {
    const created = SessionConfiguration.create({
      selection: { provider: "faux", model: "scripted" },
      workspaceRoot: "/workspace",
      promptCacheKey: "explicit-session",
      enabledTools: previousDefaultTools,
      approvalPolicy: "always_approve",
    })

    expect(created.snapshot.collaborationToolsVersion).toBe(2)
    expect(
      SessionConfiguration.restore(created.snapshot).snapshot.enabledTools,
    ).toEqual(previousDefaultTools)
  })

  it.each([
    { model: "claude-sonnet-4-6", window: 1_000_000, outputCap: 128_000 },
    { model: "claude-opus-4-6", window: 1_000_000, outputCap: 128_000 },
    { model: "claude-haiku-4-5", window: 200_000, outputCap: 64_000 },
  ])("resolves $model's request budget and partial catalog capacity through its manager", ({
    model,
    window,
    outputCap,
  }) => {
    const models = createStaticModelsManager("anthropic")
    const selection = { provider: "anthropic", model }
    const session = SessionConfiguration.create(
      {
        selection,
        workspaceRoot: "/workspace",
        enabledTools: [],
        approvalPolicy: "always_approve",
        promptCacheKey: "session-cache",
      },
      models,
    )
    const step = session.resolveStep(selection, models)
    expect(step.modelInfo).toMatchObject({
      defaultOutputTokens: 32_000,
      maxOutputTokens: outputCap,
    })
    expect(step.maxOutputTokens).toBe(32_000)
    expect(step.modelCapacity).toMatchObject({
      contextWindowTokens: window,
      maxContextWindowTokens: window,
      effectiveContextWindowPercent: 100,
      contextWindowScope: "total",
      inputContextLimitTokens: window - 32_000,
    })
    expect(step.autoCompact.limitTokens).toBe(
      window === 200_000 ? 180_000 : 900_000,
    )
  })

  it("clamps the requested default to the model output capability without double-reserving context headroom", () => {
    const base = createStaticModelsManager("faux")
    const models = {
      ...base,
      capture() {
        return this
      },
      resolve(selection: Parameters<typeof base.resolve>[0]) {
        return {
          ...base.resolve(selection),
          ...(selection.model === "cap-only"
            ? {}
            : { defaultOutputTokens: 32_000 }),
          maxOutputTokens: selection.model === "small-output" ? 8_000 : 16_000,
        }
      },
      capacity() {
        return {
          contextWindowTokens: 100_000,
          maxContextWindowTokens: 100_000,
          effectiveContextWindowPercent: 90,
          contextWindowScope: "total" as const,
        }
      },
    }
    const selection = { provider: "faux", model: "small-output" }
    const session = SessionConfiguration.create(
      {
        selection,
        workspaceRoot: "/workspace",
        enabledTools: [],
        approvalPolicy: "always_approve",
        promptCacheKey: "session-cache",
      },
      models,
    )
    const small = session.resolveStep(selection, models)
    expect(small.maxOutputTokens).toBe(8_000)
    expect(small.modelCapacity?.inputContextLimitTokens).toBe(90_000)
    const larger = session.resolveStep(
      { provider: "faux", model: "larger-output" },
      models,
    )
    expect(larger.maxOutputTokens).toBe(16_000)
    expect(larger.modelCapacity?.inputContextLimitTokens).toBe(84_000)
    expect(small.maxOutputTokens).toBe(8_000)
    const capOnly = session.resolveStep(
      { provider: "faux", model: "cap-only" },
      models,
    )
    expect(capOnly.modelInfo.maxOutputTokens).toBe(16_000)
    expect(capOnly.maxOutputTokens).toBeUndefined()
    expect(capOnly.modelCapacity?.inputContextLimitTokens).toBe(90_000)
  })

  it.each([
    { provider: "openai", model: "gpt-6-sol", inputCapacity: 100 },
    { provider: "openai", model: "unknown-openai", inputCapacity: 100 },
    { provider: "grok", model: "grok-4.7", inputCapacity: 100 },
    { provider: "grok", model: "unknown-grok", inputCapacity: 100 },
    { provider: "codex", model: "gpt-6-sol", inputCapacity: 95 },
    { provider: "codex", model: "unknown-codex", inputCapacity: 100 },
    { provider: "faux", model: "scripted", inputCapacity: 100 },
  ])("leaves $provider/$model's optional output budget unset and preserves the configured input capacity", ({
    provider,
    model,
    inputCapacity,
  }) => {
    const configuration = resolveSessionConfiguration({
      selection: { provider, model },
      workspaceRoot: "/workspace",
      enabledTools: [],
      approvalPolicy: "always_approve",
      modelContextWindowTokens: 100,
    })
    expect(configuration).not.toHaveProperty("maxOutputTokens")
    expect(configuration.modelInfo.maxOutputTokens).toBeUndefined()
    expect(configuration.modelCapacity).toMatchObject({
      inputContextLimitTokens: inputCapacity,
    })
  })

  it.each([
    { provider: "anthropic", model: "unknown-claude" },
    { provider: "kimi-code", model: "k3" },
    { provider: "kimi-code", model: "unknown-kimi" },
  ])("requests the application Messages budget for $provider/$model without inventing a model capability", ({
    provider,
    model,
  }) => {
    const configuration = resolveSessionConfiguration({
      selection: { provider, model },
      workspaceRoot: "/workspace",
      enabledTools: [],
      approvalPolicy: "always_approve",
    })
    expect(configuration.maxOutputTokens).toBe(32_000)
    expect(configuration.modelInfo.defaultOutputTokens).toBe(32_000)
    expect(configuration.modelInfo.maxOutputTokens).toBeUndefined()
    if (model === "k3") {
      expect(configuration.modelCapacity?.inputContextLimitTokens).toBe(
        1_016_576,
      )
    }
  })

  it("resolves provider transport overrides from the persisted Turn snapshot", () => {
    const session = SessionConfiguration.create({
      promptCacheKey: "session-cache",
      selection: { provider: "kimi-code", model: "k3" },
      workspaceRoot: "/workspace",
      enabledTools: [],
      approvalPolicy: "always_approve",
      modelTransport: {
        maxAttempts: 4,
        streamIdleTimeoutMs: 300_000,
        providers: {
          "kimi-code": { maxAttempts: 6, streamIdleTimeoutMs: 420_000 },
        },
      },
    })

    expect(session.snapshot.modelTransport).toEqual({
      maxAttempts: 4,
      streamIdleTimeoutMs: 300_000,
      providers: {
        "kimi-code": { maxAttempts: 6, streamIdleTimeoutMs: 420_000 },
      },
    })
    expect(
      session.resolveStep({ provider: "kimi-code", model: "k3" })
        .modelRequestPolicy,
    ).toEqual({ maxAttempts: 6, streamIdleTimeoutMs: 420_000 })
    expect(
      session.resolveStep({ provider: "openai", model: "gpt-5" })
        .modelRequestPolicy,
    ).toEqual({ maxAttempts: 4, streamIdleTimeoutMs: 300_000 })
  })

  it.each([
    { provider: "kimi-code", model: "k3", window: 1048576, limit: 943718 },
    { provider: "kimi-code", model: "k3-256k", window: 262144, limit: 235929 },
    {
      provider: "kimi-code",
      model: "kimi-for-coding",
      window: 1048576,
      limit: 943718,
    },
    {
      provider: "kimi-code",
      model: "kimi-for-coding-highspeed",
      window: 262144,
      limit: 235929,
    },
    { provider: "grok", model: "grok-4.7", window: 500000, limit: 450000 },
    { provider: "grok", model: "grok-4.5", window: 500000, limit: 450000 },
    { provider: "grok", model: "grok-4.6", window: 500000, limit: 450000 },
  ])("resolves $provider/$model instructions and compaction without discovery", ({
    provider,
    model,
    window,
    limit,
  }) => {
    const models = createStaticModelsManager(provider)
    const selection = { provider, model }
    const session = SessionConfiguration.create(
      {
        selection,
        workspaceRoot: "/workspace",
        enabledTools: [],
        approvalPolicy: "always_approve",
        promptCacheKey: "test",
      },
      models,
    )
    const step = session.resolveStep(selection, models)
    expect(step.target.instructionProfileId).toBe(model)
    expect(step.baseInstructions.text).toContain(
      provider === "kimi-code"
        ? "You are Kimi Code CLI"
        : `You are Grok ${model.split("-")[1]}`,
    )
    expect(step.modelInstructions.text).not.toContain("{{ model }}")
    expect(step.modelCapacity).toMatchObject({
      contextWindowTokens: window,
      maxContextWindowTokens: window,
    })
    expect(step.autoCompact.limitTokens).toBe(limit)
  })

  it("rejects the legacy never approval policy at the restore boundary", () => {
    const current = SessionConfiguration.create({
      promptCacheKey: "session-cache",
      selection: { provider: "codex", model: "gpt-5.6-sol" },
      workspaceRoot: "/workspace",
      enabledTools: [],
      approvalPolicy: "always_approve",
    })
    const legacy = {
      ...current.snapshot,
      approvalPolicy: "never",
    }

    expect(() =>
      SessionConfiguration.restore(
        legacy as unknown as Parameters<typeof SessionConfiguration.restore>[0],
      ),
    ).toThrow("Invalid Session configuration snapshot")
  })

  it.each([
    "gpt-6-sol",
    "gpt-6-luna",
    "gpt-5.6-sol",
  ])("keeps Codex %s at 272k unless extended context is explicitly configured", (model) => {
    const configuration = resolveSessionConfiguration({
      selection: { provider: "codex", model },
      workspaceRoot: "/workspace",
      enabledTools: ["read_file"],
      approvalPolicy: "auto_file_tools",
    })
    const turn = createTurnContext({
      requestSettings: configuration,
      mateId: "mate_1",
      mateRevisionId: "mate_revision_1",
    })

    expect(configuration.modelCapacity).toEqual({
      defaultContextWindowTokens: 272_000,
      contextWindowTokens: 272_000,
      maxContextWindowTokens: 872_000,
      effectiveContextWindowPercent: 95,
      effectiveContextWindowTokens: 258_400,
      contextWindowScope: "input",
      inputContextLimitTokens: 258_400,
    })
    expect(configuration.autoCompact).toEqual({
      limitTokens: 244_800,
      scope: "total",
    })
    expect(turn.execution).toMatchObject({
      instructionProfileId: model,
      baseInstructionsRevision: configuration.baseInstructions.revision,
      modelInstructionsRevision: configuration.modelInstructions.revision,
      modelContextWindowTokens: 272_000,
      effectiveModelContextWindowTokens: 258_400,
    })
  })

  it("caps an explicit auto-compaction limit at 90% of the selected window", () => {
    const configured = resolveSessionConfiguration({
      selection: { provider: "codex", model: "gpt-5.6-sol" },
      workspaceRoot: "/workspace",
      enabledTools: [],
      approvalPolicy: "always_approve",
      modelContextWindowTokens: 600_000,
      modelAutoCompactTokenLimit: 700_000,
      modelAutoCompactTokenLimitScope: "body_after_prefix",
    })
    expect(configured.autoCompact).toEqual({
      limitTokens: 540_000,
      scope: "body_after_prefix",
    })
  })

  it.each([
    "gpt-6-sol",
    "gpt-6-luna",
    "gpt-5.6-sol",
  ])("extends Codex %s only through an explicit override and clamps its maximum", (model) => {
    const configuration = resolveSessionConfiguration({
      selection: { provider: "codex", model },
      workspaceRoot: "/workspace",
      enabledTools: [],
      approvalPolicy: "always_approve",
      modelContextWindowTokens: 600_000,
    })

    expect(configuration.modelCapacity).toMatchObject({
      defaultContextWindowTokens: 272_000,
      contextWindowTokens: 600_000,
      maxContextWindowTokens: 872_000,
      effectiveContextWindowTokens: 570_000,
    })
    expect(() =>
      resolveSessionConfiguration({
        selection: { provider: "codex", model },
        workspaceRoot: "/workspace",
        enabledTools: [],
        approvalPolicy: "always_approve",
        modelContextWindowTokens: 900_000,
      }),
    ).toThrow(`exceeds codex/${model} maximum of 872000`)
  })

  it("restores the exact persisted base instructions instead of re-resolving them", () => {
    const created = SessionConfiguration.create({
      promptCacheKey: "session-cache",
      selection: { provider: "codex", model: "gpt-5.6-sol" },
      workspaceRoot: "/workspace",
      enabledTools: ["read_file"],
      approvalPolicy: "always_approve",
    })
    const restored = SessionConfiguration.restore({
      ...created.snapshot,
      baseInstructions: {
        ...created.snapshot.baseInstructions,
        text: "persisted session instructions",
        revision: "persisted-revision",
      },
    }).resolveStep(created.snapshot.defaultTarget)

    expect(restored.baseInstructions).toEqual({
      id: "base.instructions",
      revision: "persisted-revision",
      text: "persisted session instructions",
    })
    expect(restored.modelInstructions.text).not.toBe(
      "persisted session instructions",
    )
  })

  it("persists custom base instructions across model changes", () => {
    const session = SessionConfiguration.create({
      promptCacheKey: "tree-cache",
      selection: { provider: "codex", model: "gpt-5.6-sol" },
      workspaceRoot: "/workspace",
      enabledTools: [],
      approvalPolicy: "always_approve",
      baseInstructions: "  Follow the custom harness contract.  ",
    })
    const switched = session.resolveStep({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    })

    expect(session.snapshot.baseInstructions).toEqual({
      text: "Follow the custom harness contract.",
      revision: expect.stringMatching(/^[a-f0-9]{64}$/),
      provenance: { type: "custom" },
    })
    expect(switched).toMatchObject({
      promptCacheKey: "tree-cache",
      baseInstructions: { text: "Follow the custom harness contract." },
    })
    expect(switched.modelInstructions.text).not.toBe(
      switched.baseInstructions.text,
    )
  })

  it("persists cache identity as required session metadata", () => {
    const created = SessionConfiguration.create({
      promptCacheKey: "persisted-cache",
      selection: { provider: "codex", model: "gpt-5.6-sol" },
      workspaceRoot: "/workspace",
      enabledTools: [],
      approvalPolicy: "always_approve",
    })
    expect(
      SessionConfiguration.restore(created.snapshot).resolveStep(
        created.snapshot.defaultTarget,
      ).promptCacheKey,
    ).toBe("persisted-cache")
  })

  it("rejects an explicitly unsupported effort or speed", () => {
    expect(() =>
      SessionConfiguration.create({
        promptCacheKey: "session-cache",
        selection: {
          provider: "codex",
          model: "gpt-5.5",
          effort: "max",
        },
        workspaceRoot: "/workspace",
        enabledTools: [],
        approvalPolicy: "always_approve",
      }),
    ).toThrow("Reasoning effort max is not supported")
    expect(() =>
      SessionConfiguration.create({
        promptCacheKey: "session-cache",
        selection: {
          provider: "codex",
          model: "gpt-5.6-sol",
          speed: "turbo",
        },
        workspaceRoot: "/workspace",
        enabledTools: [],
        approvalPolicy: "always_approve",
      }),
    ).toThrow("Speed turbo is not supported")
  })
})
