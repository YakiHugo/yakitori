import { expect, it, onTestFinished, vi } from "vitest"
import { createSmokeEnvironment } from "../smoke/fixtures.ts"

it("keeps inherited provider credentials out of test workers and smoke children", async () => {
  const keys = [
    "GEMINI_API_KEY",
    "OPENROUTER_API_KEY",
    "AWS_BEARER_TOKEN_BEDROCK",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CONFIG_DIR",
  ]
  // Report only names if a developer's environment leaks into this worker.
  expect(keys.filter((key) => key in process.env)).toEqual([])
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  for (const key of keys) vi.stubEnv(key, "fixture")
  const smoke = await createSmokeEnvironment()
  onTestFinished(smoke.cleanup)
  expect(keys.filter((key) => key in smoke.env)).toEqual([])
  expect(process.env.GEMINI_API_KEY).toBe("fixture")
})
