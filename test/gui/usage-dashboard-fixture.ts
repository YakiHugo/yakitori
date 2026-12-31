import type {
  SourceUsage,
  UsageDashboardSummary,
} from "../../src/protocol/usage.ts"

export const native: SourceUsage = {
  source: "yakitori",
  sessions: 2,
  messages: 3,
  turns: 2,
  inputTokens: 100,
  outputTokens: 20,
  cacheReadInputTokens: 60,
  cacheWriteInputTokens: 10,
  estimatedCostUsd: 3,
  pricedTokens: 120,
  estimatedCacheSavingsUsd: 0.75,
}
export const dashboardFixture: UsageDashboardSummary = {
  generatedAt: "2026-10-02T17:30:00.000Z",
  timeZone: "Asia/Shanghai",
  recentAccountIds: ["work"],
  sources: [
    {
      id: "yakitori",
      label: "Yakitori",
      kind: "native",
      enabled: true,
      status: "ready",
      sessions: 2,
      dataPaths: [],
    },
  ],
  totalsBySource: [native],
  modelsBySource: [{ ...native, model: "Lark", provider: "work" }],
  dailyBySource: [{ ...native, date: "2026-10-03" }],
  dailyBreakdown: [],
  hourlyBySource: [],
  projects: [],
  topSessions: [],
  costWindowsBySource: {},
  pricing: {
    updatedAt: "2026-09-01",
    source: "bundled",
    stale: false,
    unknownModels: [],
  },
}
export const emptyDashboard: UsageDashboardSummary = {
  ...dashboardFixture,
  totalsBySource: [],
  modelsBySource: [],
  dailyBySource: [],
  dailyBreakdown: [],
  sources: [],
  recentAccountIds: [],
}
