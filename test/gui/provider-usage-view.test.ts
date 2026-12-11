import { expect, it } from "vitest"
import { providerUsageView } from "../../src/gui/provider-usage-view.ts"
import { usageFormat } from "../../src/gui/usage-format.ts"
import {
  dashboardFixture,
  external,
  native,
} from "./usage-dashboard-fixture.ts"

it("sums the account's native rows using server prices and keeps coverage for the known lower bound", () => {
  const view = providerUsageView(
    {
      ...dashboardFixture,
      modelsBySource: [
        { ...native, provider: "work", model: "Lark" },
        { ...external, provider: "work", model: "CLI" },
        { ...native, provider: "personal", model: "Lark" },
        {
          ...native,
          inputTokens: 30,
          outputTokens: 10,
          cacheReadInputTokens: 0,
          cacheWriteInputTokens: 0,
          pricedTokens: 0,
          estimatedCostUsd: 0,
          provider: "work",
          model: "unlisted",
        },
      ],
    },
    "work",
  )
  expect(view.rows.map((row) => row.model)).toEqual(["Lark", "unlisted"])
  expect(view).toMatchObject({ tokens: 160, incomplete: true, cost: 3 })
})

it("distinguishes unknown, partial, tiny nonzero, and known zero-dollar costs", () => {
  const format = usageFormat("en")
  expect(format.cost(external)).toBe("—")
  expect(
    format.cost({ ...external, pricedTokens: 100, estimatedCostUsd: 0.25 }),
  ).toBe("≥ $0.25")
  expect(format.cost({ ...native, estimatedCostUsd: 0.00004 })).toBe("$0.00004")
  expect(format.cost({ ...native, estimatedCostUsd: 0 })).toBe("$0.00")
})
