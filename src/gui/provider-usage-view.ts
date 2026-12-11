import {
  hasIncompleteCost,
  type UsageDashboardSummary,
} from "../protocol/usage.ts"
import { totalTokens } from "./usage-view.ts"

export function providerUsageView(
  summary: UsageDashboardSummary,
  accountId: string,
) {
  const rows = summary.modelsBySource.filter(
    (row) => row.source === "yakitori" && row.provider === accountId,
  )
  let tokens = 0
  let incomplete = false
  let cost = 0
  for (const row of rows) {
    tokens += totalTokens(row)
    incomplete ||= hasIncompleteCost(row)
    cost += row.estimatedCostUsd
  }
  return { rows, tokens, incomplete, cost }
}
