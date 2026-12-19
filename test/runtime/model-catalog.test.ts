import { describe, expect, it } from "vitest"
import {
  catalogModelCapabilities,
  resolveModel,
  resolveModelWireEffort,
  validateModelSelection,
} from "../../src/runtime/models/model-catalog.ts"

describe("model catalog context windows", () => {
  it("resolves orthogonal tool capabilities and a conservative unknown fallback", () => {
    expect(
      catalogModelCapabilities({ provider: "codex", model: "gpt-5.6-sol" }),
    ).toMatchObject({
      shellToolType: "unified_exec",
      applyPatchToolType: "custom",
      fileEditingToolType: "none",
      supportsNativeToolSearch: true,
    })
    expect(
      catalogModelCapabilities({
        provider: "anthropic",
        model: "claude-sonnet-4-6",
      }),
    ).toMatchObject({
      shellToolType: "unified_exec",
      fileEditingToolType: "edit_write",
      supportsNativeToolSearch: true,
    })
    expect(
      catalogModelCapabilities({ provider: "unknown", model: "future" }),
    ).toMatchObject({
      shellToolType: "unified_exec",
      fileEditingToolType: "edit_write",
      supportsNativeToolSearch: false,
    })
  })

  it("validates the explicit Grok effort sets without inference", () => {
    expect(() =>
      validateModelSelection({
        provider: "grok",
        model: "grok-4.7",
        effort: "xhigh",
      }),
    ).not.toThrow()
    expect(() =>
      validateModelSelection({
        provider: "grok",
        model: "grok-4.6",
        effort: "xhigh",
      }),
    ).not.toThrow()
    expect(() =>
      validateModelSelection({
        provider: "grok",
        model: "grok-4.5",
        effort: "xhigh",
      }),
    ).toThrow("Reasoning effort xhigh is not supported by grok/grok-4.5.")
  })

  it("binds known profiles explicitly without guessing unknown models", () => {
    expect(
      resolveModel({ provider: "codex", model: "gpt-5.6-sol" }),
    ).toMatchObject({
      provider: "codex",
      model: "gpt-5.6-sol",
      instructionProfileId: "gpt-5.6-sol",
      applyPatchToolType: "custom",
      usedFallbackModelMetadata: false,
    })
    expect(
      resolveModel({
        provider: "codex",
        model: "gpt-5.6-sol-2026-09-01",
      }),
    ).toMatchObject({
      provider: "codex",
      model: "gpt-5.6-sol-2026-09-01",
      instructionProfileId: "default",
      usedFallbackModelMetadata: true,
    })
    expect(
      resolveModel({ provider: "openai", model: "gpt-5.2" }),
    ).toMatchObject({
      instructionProfileId: "default",
      usedFallbackModelMetadata: true,
    })
    expect(resolveModel({ provider: "openai", model: "gpt-50" })).toMatchObject(
      {
        instructionProfileId: "default",
        usedFallbackModelMetadata: true,
      },
    )
    expect(
      resolveModel({ provider: "codex", model: "gpt-future" }),
    ).toMatchObject({
      provider: "codex",
      model: "gpt-future",
      instructionProfileId: "default",
      supportsNativeToolSearch: false,
      usedFallbackModelMetadata: true,
    })
  })

  it("resolves the ultra alias to the model's real top effort on the wire", () => {
    // gpt-6-astra declares a multi-agent effort, so ultra delegates at xhigh.
    expect(
      resolveModelWireEffort({
        provider: "codex",
        model: "gpt-6-astra",
        effort: "ultra",
      }),
    ).toBe("xhigh")
    // Models without a multi-agent effort resolve ultra to max.
    expect(
      resolveModelWireEffort({
        provider: "codex",
        model: "gpt-5.6-sol",
        effort: "ultra",
      }),
    ).toBe("max")
    expect(
      resolveModelWireEffort({
        provider: "codex",
        model: "gpt-5.6-terra",
        effort: "ultra",
      }),
    ).toBe("max")
    // Non-ultra efforts and models without the alias pass through unchanged.
    expect(
      resolveModelWireEffort({
        provider: "codex",
        model: "gpt-5.6-sol",
        effort: "high",
      }),
    ).toBe("high")
    expect(
      resolveModelWireEffort({
        provider: "codex",
        model: "gpt-5.6-luna",
        effort: "max",
      }),
    ).toBe("max")
    expect(
      resolveModelWireEffort({
        provider: "faux",
        model: "scripted",
        effort: "ultra",
      }),
    ).toBe("ultra")
  })
})
