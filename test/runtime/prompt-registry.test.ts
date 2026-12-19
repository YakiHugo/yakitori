import { describe, expect, it, onTestFinished } from "vitest"
import catalog from "../../src/runtime/models/model-catalog.json" with {
  type: "json",
}
import {
  requireInstructionProfileId,
  resolveModel,
} from "../../src/runtime/models/model-catalog.ts"
import {
  getInstructionProfile,
  getModelInstructions,
} from "../../src/runtime/prompt-registry.ts"
import manifest from "../../src/runtime/prompts/manifest.json" with {
  type: "json",
}

const officialAgents = {
  openai: "codex",
  codex: "codex",
  "kimi-code": "kimi-code",
  grok: "grok-build",
  anthropic: "claude-code",
  faux: "yakitori",
}

describe("prompt registry", () => {
  it.each(
    catalog.models,
  )("binds $provider/$model to a versioned model profile", (model) => {
    const id = requireInstructionProfileId(model.instructionProfileId)
    const prompt = getInstructionProfile(id)
    expect(manifest[id].agent).toBe(
      officialAgents[model.provider as keyof typeof officialAgents],
    )
    expect(prompt.revision).toBe(manifest[id].sha256)
    expect(prompt.text).not.toMatch(
      /\$\{(?:\{|%|product_name|cwd)|\{\{ personality \}\}/,
    )
    expect(prompt.text).not.toMatch(/\/Users\/|\/tmp\/yakitori-/)
    expect(manifest[id].version).not.toBe("")
  })

  it("uses the same 6.3 prompt revision offline and for the reviewed Codex template only", () => {
    const model = resolveModel({ provider: "codex", model: "gpt-6.3-astra" })
    const entry = manifest["gpt-6.3-astra"]
    // Stand in for the vendor template without bundling a second prompt body.
    const original = entry.upstreamSha256
    onTestFinished(() => {
      entry.upstreamSha256 = original
    })
    entry.upstreamSha256 =
      "865988e5c79781ede356675f4b8a72527cc81e466d5b4637d3a0f8294d02d541"
    const offline = getModelInstructions(model)
    expect(offline.text).not.toMatch(/ALL_TOOLS|skills\.list|functions\./)
    expect(
      getModelInstructions({
        ...model,
        instructions: "Example Codex template",
      }),
    ).toEqual(offline)
    for (const instructions of ["Example Codex template v2", ""]) {
      const updated = getModelInstructions({ ...model, instructions })
      expect(updated.text).toBe(instructions)
      expect(updated.revision).not.toBe(offline.revision)
    }
  })
})
