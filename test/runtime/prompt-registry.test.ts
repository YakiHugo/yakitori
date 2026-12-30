import { expect, it, onTestFinished } from "vitest"
import { resolveModel } from "../../src/runtime/models/model-catalog.ts"
import { getModelInstructions } from "../../src/runtime/prompt-registry.ts"
import manifest from "../../src/runtime/prompts/manifest.json" with {
  type: "json",
}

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
