import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import type { ApiConfiguredProvider } from "../../../src/protocol/providers.ts"
import { PricingStore } from "../../../src/server/usage/pricing-store.ts"

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "usage-prices-"))
})
afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

const event = {
  key: "turn",
  at: 0,
  provider: "account",
  model: "test-model",
  turns: 1,
  messages: 0,
  inputTokens: 1_000_000,
  outputTokens: 200_000,
  cacheReadInputTokens: 400_000,
  cacheWriteInputTokens: 100_000,
}
const inputOnly = {
  ...event,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
}
const account: ApiConfiguredProvider = {
  id: "account",
  credential: "optional",
  configuration: {
    name: "My account",
    wireApi: "openai_responses",
    baseURL: "https://example.com",
    models: [
      {
        id: "test-model",
        pricing: {
          inputPerMillion: 4,
          outputPerMillion: 10,
          cacheReadPerMillion: 1,
          cacheWritePerMillion: 5,
        },
      },
    ],
  },
  catalog: {
    models: [
      {
        id: "test-model",
        pricing: { inputPerMillion: 10, outputPerMillion: 10 },
      },
    ],
  },
}
it("prices the disjoint input buckets, honors account overrides and prefers the reported bill", async () => {
  const store = new PricingStore(directory)
  const { estimate } = await store.prices([account])
  expect(estimate(event, "yakitori")).toEqual({ cost: 4.9, savings: 1.1 })
  expect(estimate({ ...event, reportedCostUsd: 1.23 }, "yakitori").cost).toBe(
    1.23,
  )
  expect(
    estimate({ ...event, provider: "other" }, "yakitori").cost,
  ).toBeUndefined()
  expect(
    estimate({ ...event, model: "gpt-5-mini" }, "yakitori").cost,
  ).toBeUndefined()
  expect(
    estimate(
      { ...event, model: "anthropic/claude-sonnet-4.5-20251001" },
      "yakitori",
    ).cost,
  ).toBeCloseTo(4.995)
})

it("prices bundled Gemini effort variants, including cached input", async () => {
  const { estimate } = await new PricingStore(directory).prices([])
  const turn = {
    ...event,
    provider: "google",
    inputTokens: 100_000,
    cacheReadInputTokens: 20_000,
    cacheWriteInputTokens: 0,
    outputTokens: 5_000,
  }
  for (const level of ["low", "medium", "high", "xhigh", "max", "minimal"]) {
    expect(
      estimate({ ...turn, model: `gemini-4-neon-${level}` }, "antigravity"),
    ).toEqual({
      cost: 0.318,
      savings: 0.057,
    })
  }
  expect(
    estimate(
      { ...turn, model: "google/gemini-4-hydrogen-medium" },
      "gemini-cli",
    ).cost,
  ).toBe(0.159)
  expect(
    estimate({ ...turn, model: "gemini-4-neon-preview" }, "antigravity").cost,
  ).toBeUndefined()
})

it("prefers exact and canonical model prices before removing effort and preserves dated base prices", async () => {
  const { estimate } = await new PricingStore(directory).prices([
    {
      ...account,
      configuration: {
        ...account.configuration,
        models: (
          [
            ["google/example-2-1", 1],
            ["google/example-2-1-max", 2],
            ["google/example-2-1-max-20261201", 3],
            ["google/example-2-1-20261201", 4],
          ] as const
        ).map(([id, inputPerMillion]) => ({
          id,
          pricing: { inputPerMillion, outputPerMillion: 0 },
        })),
      },
    },
  ])
  const cost = (model: string) =>
    estimate({ ...inputOnly, model }, "yakitori").cost
  expect(cost("google/example-2-1-max-20261201")).toBe(3)
  expect(cost("example-2.1-max-2026-12-01")).toBe(2)
  expect(cost("google/example-2.1-2026-12-01-max")).toBe(2)
  expect(cost("google/example-2-1-high-20261201")).toBe(4)
  expect(cost("google/example-2-1-20261201-low")).toBe(4)
  expect(cost("anthropic/example-2.1-max")).toBeUndefined()
})

const geminiAccount: ApiConfiguredProvider = {
  id: "work",
  credential: "stored",
  configuration: {
    name: "Company account",
    service: "gemini",
    baseURL: "https://generativelanguage.googleapis.com/v1beta",
    wireApi: "gemini_generate_content",
    models: [],
  },
  catalog: {
    models: [
      {
        id: "test-model",
        pricing: { inputPerMillion: 7, outputPerMillion: 1 },
      },
    ],
  },
}

it("uses matching service or endpoint-backed preset prices for external provider labels", async () => {
  const store = new PricingStore(directory)
  const turn = { ...inputOnly, provider: "google" }
  for (const account of [
    geminiAccount,
    {
      ...geminiAccount,
      configuration: {
        ...geminiAccount.configuration,
        service: "generic",
        preset: "gemini",
      },
    },
  ]) {
    const { estimate } = await store.prices([account])
    expect(estimate(turn, "antigravity").cost).toBe(7)
    expect(estimate(turn, "yakitori").cost).toBeUndefined()
    expect(estimate(turn, "acp:google").cost).toBeUndefined()
    expect(estimate({ ...turn, provider: "work" }, "yakitori").cost).toBe(7)
  }
  const relay = {
    ...geminiAccount,
    configuration: {
      ...geminiAccount.configuration,
      preset: "gemini",
      baseURL: "https://relay.example/v1",
    },
  }
  expect(
    (await store.prices([relay])).estimate(turn, "antigravity").cost,
  ).toBeUndefined()
})

it("respects exact account IDs and uses shared prices only when the matching accounts agree", async () => {
  const store = new PricingStore(directory)
  const turn = { ...inputOnly, provider: "google" }
  const duplicate = { ...geminiAccount, id: "personal" }
  const conflict = {
    ...duplicate,
    configuration: {
      ...duplicate.configuration,
      models: [
        {
          id: "test-model",
          pricing: { inputPerMillion: 7, outputPerMillion: 2 },
        },
      ],
    },
  }
  expect(
    (await store.prices([geminiAccount, duplicate])).estimate(
      turn,
      "gemini-cli",
    ).cost,
  ).toBe(7)
  const { estimate } = await store.prices([conflict, geminiAccount])
  expect(estimate(turn, "gemini-cli").cost).toBeUndefined()
  expect(estimate({ ...turn, reportedCostUsd: 0.27 }, "gemini-cli").cost).toBe(
    0.27,
  )
  expect(
    estimate(
      { ...turn, provider: "personal", outputTokens: 1_000_000 },
      "yakitori",
    ).cost,
  ).toBe(9)
  const direct = await store.prices([
    { ...account, id: "google" },
    geminiAccount,
  ])
  expect(direct.estimate(turn, "gemini-cli").cost).toBe(4)
  const emptyDirect = await store.prices([
    { ...geminiAccount, id: "google", catalog: { models: [] } },
    geminiAccount,
  ])
  expect(emptyDirect.estimate(turn, "gemini-cli").cost).toBe(7)
  expect(emptyDirect.estimate(turn, "yakitori").cost).toBeUndefined()
})

it("prices the published GPT-6 and Claude 5.5 SKUs at standard API rates", async () => {
  const { estimate } = await new PricingStore(directory).prices([])
  const turn = {
    ...event,
    inputTokens: 100_000,
    cacheReadInputTokens: 40_000,
    cacheWriteInputTokens: 10_000,
    outputTokens: 20_000,
  }
  expect(
    estimate({ ...turn, provider: "openai", model: "gpt-6.3-astra" }, "codex")
      .cost,
  ).toBe(1.316)
  expect(
    estimate({ ...turn, provider: "openai", model: "gpt-6.2-astra" }, "codex")
      .cost,
  ).toBe(1.316)
  expect(
    estimate({ ...turn, provider: "openai", model: "gpt-6.2-sol" }, "codex")
      .cost,
  ).toBe(0.329)
  expect(
    estimate(
      { ...turn, provider: "anthropic", model: "claude-sonnet-5-5-high" },
      "claude-code",
    ).cost,
  ).toBe(0.329)
  expect(
    estimate(
      { ...turn, provider: "anthropic", model: "claude-opus-5-5-high" },
      "claude-code",
    ).cost,
  ).toBe(0.658)
  expect(
    estimate(
      { ...turn, provider: "openai", model: "codex-auto-review" },
      "codex",
    ).cost,
  ).toBeUndefined()
})

it("atomically publishes validated remote rows and preserves the working cache through failed refreshes", async () => {
  const updated = Date.parse("2026-05-01T01:00:00Z")
  let sheet: unknown = {
    "anthropic/claude-sonnet-4-5": {
      input_cost_per_token: 0.000002,
      output_cost_per_token: 0.000003,
      cache_read_input_token_cost: 0.000001,
      cache_creation_input_token_cost: 0.000004,
    },
    "bad-cache": {
      input_cost_per_token: 1,
      output_cost_per_token: 1,
      cache_read_input_token_cost: -1,
    },
    "bad-type": { input_cost_per_token: "5", output_cost_per_token: 10 },
  }
  const store = new PricingStore(
    directory,
    async () => Response.json(sheet),
    () => updated,
  )
  expect((await store.refresh()).source).toBe("remote")
  const path = join(directory, "usage-pricing-cache.json")
  const saved = await readFile(path, "utf8")
  expect(JSON.parse(saved).models).toEqual({
    "anthropic/claude-sonnet-4-5": {
      inputPerMillion: 2,
      outputPerMillion: 3,
      cacheReadPerMillion: 1,
      cacheWritePerMillion: 4,
    },
  })
  sheet = {}
  await expect(store.refresh()).rejects.toThrow("no usable token prices")
  expect(await readFile(path, "utf8")).toBe(saved)
  const cached = await new PricingStore(
    directory,
    fetch,
    () => updated + 15 * 86_400_000,
  ).prices([])
  expect(cached.status).toMatchObject({
    source: "remote",
    stale: true,
    updatedAt: "2026-05-01T01:00:00.000Z",
  })
  expect(
    cached.estimate(
      { ...event, model: "claude-sonnet-4.5-2025-10-01" },
      "claude-code",
    ).cost,
  ).toBe(2.4)
  await writeFile(path, '{"models":')
  expect((await new PricingStore(directory).prices([])).status.source).toBe(
    "bundled",
  )
})
