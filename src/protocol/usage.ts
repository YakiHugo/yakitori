export type UsageTokenTotals = Readonly<{
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens: number
  cacheWriteInputTokens: number
}>

export type ModelUsage = UsageTokenTotals &
  Readonly<{ provider: string; model: string; turns: number }>

export type ThreadUsageSummary = Readonly<{
  generatedAt: string
  unavailableThreads?: number
  models: readonly ModelUsage[]
  // Concrete accounts ordered by their latest recorded conversation turn.
  recentAccountIds: readonly string[]
  modelDays: readonly (ModelUsage & Readonly<{ date: string }>)[]
  totals: UsageTokenTotals & Readonly<{ turns: number }>
  days: readonly (UsageTokenTotals &
    Readonly<{ date: string; turns: number }>)[]
  threads: readonly (UsageTokenTotals &
    Readonly<{
      threadId: string
      title: string
      updatedAt: string
      turns: number
      totalTokens: number
    }>)[]
}>

export type UsageSourceId =
  | "yakitori"
  | "claude-code"
  | "codex"
  | "opencode"
  | "antigravity"
  | "gemini-cli"
  | `acp:${string}`

export function isUsageSourceId(value: unknown): value is UsageSourceId {
  return (
    typeof value === "string" &&
    ([
      "yakitori",
      "claude-code",
      "codex",
      "opencode",
      "antigravity",
      "gemini-cli",
    ].includes(value) ||
      (value.startsWith("acp:") && value.slice(4).trim().length > 0))
  )
}

export type UsageRange = 7 | 30 | 90 | 366 | "all"
export type UsageReadParams = Readonly<{
  timeZone?: string
  range?: UsageRange
  date?: string
  refresh?: boolean
  // Account surfaces only need native account activity.
  nativeOnly?: boolean
}>

export type UsageMetrics = UsageTokenTotals &
  Readonly<{
    turns: number
    messages: number
    estimatedCostUsd: number
    pricedTokens: number
    // Some engines only report completion, with neither tokens nor a bill.
    unmeteredTurns?: number
    estimatedCacheSavingsUsd?: number
  }>

export function hasIncompleteCost(metrics: UsageMetrics): boolean {
  return (
    (metrics.unmeteredTurns ?? 0) > 0 ||
    metrics.pricedTokens < metrics.inputTokens + metrics.outputTokens
  )
}

export type UsageSourceStatus = Readonly<{
  id: UsageSourceId
  label: string
  kind: "native" | "external" | "acp"
  enabled: boolean
  status: "ready" | "not_found" | "error"
  sessions: number
  warning?: string
  dataPaths: readonly string[]
}>

export type SourceUsage = UsageMetrics &
  Readonly<{ source: UsageSourceId; sessions: number }>
export type ModelSourceUsage = SourceUsage &
  Readonly<{ provider: string; model: string }>
export type DailyModelSourceUsage = ModelSourceUsage &
  Readonly<{ date: string }>
export type HourlySourceUsage = SourceUsage & Readonly<{ hour: number }>
export type ProjectSourceUsage = SourceUsage &
  Readonly<{
    projectKey: string
    name: string
    path?: string
    lastActiveAt: string
  }>
export type UsageSessionRow = UsageMetrics &
  Readonly<{
    sessionId: string
    source: UsageSourceId
    title: string
    projectName?: string
    updatedAt: string
    totalTokens: number
  }>

export type CostWindow =
  | "today"
  | "thisWeek"
  | "previousWeek"
  | "thisMonth"
  | "previousMonth"
  | "allTime"
export type CostWindowSummary = Readonly<{
  todayUsd: number
  thisWeekUsd: number
  previousWeekUsd: number
  thisMonthUsd: number
  previousMonthUsd: number
  allTimeUsd: number
  unpricedWindows: readonly CostWindow[]
  projectedMonthUsd?: number
  activeDaysAllTime: number
  dayOfMonth: number
  daysInMonth: number
}>
export type UsagePricingStatus = Readonly<{
  updatedAt: string
  source: "remote" | "bundled"
  stale: boolean
  unknownModels: readonly string[]
}>

export type UsageDashboardSummary = Readonly<{
  generatedAt: string
  timeZone: string
  unavailableThreads?: number
  recentAccountIds: readonly string[]
  sources: readonly UsageSourceStatus[]
  totalsBySource: readonly SourceUsage[]
  modelsBySource: readonly ModelSourceUsage[]
  hourlyBySource: readonly HourlySourceUsage[]
  projects: readonly ProjectSourceUsage[]
  topSessions: readonly UsageSessionRow[]
  // Calendar context stays intact when a range or an individual day is selected.
  dailyBySource: readonly (SourceUsage & Readonly<{ date: string }>)[]
  dailyBreakdown: readonly DailyModelSourceUsage[]
  costWindowsBySource: Readonly<Record<string, CostWindowSummary>>
  pricing: UsagePricingStatus
}>
