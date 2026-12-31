import type {
  UsageDashboardSummary,
  UsageMetrics,
  UsageRange,
  UsageSourceId,
  UsageTokenTotals,
} from "../protocol/usage.ts"

export type UsageWindow = Readonly<{ range: UsageRange; date?: string }>
export type UsageMetric = "tokens" | "cost"
export type UsageSource = "all" | UsageSourceId
export type UsageCounts = UsageMetrics & Readonly<{ sessions: number }>
export type UsageDay = UsageCounts & Readonly<{ date: string }>

const zero: UsageCounts = {
  sessions: 0,
  turns: 0,
  messages: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
  pricedTokens: 0,
  estimatedCostUsd: 0,
  estimatedCacheSavingsUsd: 0,
}

const SOURCE_PALETTE = [
  "var(--usage-series-1)",
  "var(--usage-series-2)",
  "var(--usage-series-3)",
  "var(--usage-series-4)",
  "var(--usage-series-5)",
] as const

const KNOWN_SOURCE_COLORS: Partial<Record<UsageSourceId, string>> = {
  yakitori: "var(--usage-series-1)",
  "claude-code": "var(--usage-series-2)",
  codex: "var(--usage-series-3)",
  antigravity: "var(--usage-series-4)",
  "gemini-cli": "var(--usage-series-5)",
  opencode: "var(--usage-series-4)",
}

export function sourceColor(source: UsageSourceId, index = 0): string {
  return (
    KNOWN_SOURCE_COLORS[source] ??
    SOURCE_PALETTE[index % SOURCE_PALETTE.length] ??
    "var(--usage-series-1)"
  )
}

export function totalTokens(row: UsageTokenTotals) {
  return row.inputTokens + row.outputTokens
}

export function metricValue(row: UsageMetrics, metric: UsageMetric) {
  return metric === "tokens" ? totalTokens(row) : row.estimatedCostUsd
}

export function cacheHitRate(row: UsageTokenTotals): number | undefined {
  return row.inputTokens > 0
    ? row.cacheReadInputTokens / row.inputTokens
    : undefined
}

function addCounts(a: UsageCounts, b: UsageCounts): UsageCounts {
  return {
    sessions: a.sessions + b.sessions,
    turns: a.turns + b.turns,
    messages: a.messages + b.messages,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadInputTokens: a.cacheReadInputTokens + b.cacheReadInputTokens,
    cacheWriteInputTokens: a.cacheWriteInputTokens + b.cacheWriteInputTokens,
    estimatedCostUsd: a.estimatedCostUsd + b.estimatedCostUsd,
    pricedTokens: a.pricedTokens + b.pricedTokens,
    unmeteredTurns: (a.unmeteredTurns ?? 0) + (b.unmeteredTurns ?? 0),
    ...(a.estimatedCacheSavingsUsd === undefined ||
    b.estimatedCacheSavingsUsd === undefined
      ? {}
      : {
          estimatedCacheSavingsUsd:
            a.estimatedCacheSavingsUsd + b.estimatedCacheSavingsUsd,
        }),
  }
}

// YYYY-MM-DD keys are already local civil dates. Step over calendar labels in
// UTC so moving across a 23- or 25-hour day never skips or repeats a label.
function calendarEnding(today: string, active: Map<string, UsageDay>) {
  const last = Date.parse(`${today}T00:00:00Z`)
  return Array.from({ length: 366 }, (_, index) => {
    const date = new Date(last - (365 - index) * 86_400_000)
      .toISOString()
      .slice(0, 10)
    return active.get(date) ?? { ...zero, date }
  })
}

export function usageView(
  summary: UsageDashboardSummary,
  source: UsageSource,
  window: UsageWindow,
) {
  const included = new Map(
    summary.sources
      .filter((s) => s.enabled && (source === "all" || s.id === source))
      .map((s) => [s.id, s.label]),
  )
  const matches = (row: { source: UsageSourceId }) => included.has(row.source)
  const agents = summary.totalsBySource
    .filter(matches)
    .map((row, index) => ({
      ...row,
      label: included.get(row.source) ?? row.source,
      color: sourceColor(row.source, index),
    }))
  // A source's server total counts distinct sessions across the entire window.
  const totals = agents.reduce(addCounts, zero)
  const modelRows = new Map<
    string,
    UsageCounts & { model: string; provider: string; key: string }
  >()
  for (const row of summary.modelsBySource) {
    if (!matches(row)) continue
    const key = JSON.stringify([row.provider, row.model])
    modelRows.set(key, {
      ...addCounts(modelRows.get(key) ?? zero, row),
      model: row.model,
      provider: row.provider,
      key,
    })
  }
  const models = [...modelRows.values()].sort(
    (a, b) => totalTokens(b) - totalTokens(a) || a.key.localeCompare(b.key),
  )
  const hours = Array.from({ length: 24 }, () => zero)
  for (const row of summary.hourlyBySource) {
    if (matches(row)) hours[row.hour] = addCounts(hours[row.hour] ?? zero, row)
  }
  const projectRows = new Map<
    string,
    UsageCounts & {
      key: string
      name: string
      path?: string
      lastActiveAt: string
    }
  >()
  for (const row of summary.projects) {
    if (!matches(row)) continue
    const previous = projectRows.get(row.projectKey)
    const latest =
      previous && previous.lastActiveAt > row.lastActiveAt ? previous : row
    projectRows.set(row.projectKey, {
      ...latest,
      key: row.projectKey,
      ...addCounts(previous ?? zero, row),
    })
  }
  const projects = [...projectRows.values()].sort(
    (a, b) =>
      b.sessions - a.sessions || b.lastActiveAt.localeCompare(a.lastActiveAt),
  )
  const active = new Map<string, UsageDay>()
  const dailyByDateAndSource = new Map<string, Map<UsageSourceId, UsageCounts>>()
  for (const row of summary.dailyBySource) {
    if (!matches(row)) continue
    active.set(row.date, {
      ...addCounts(active.get(row.date) ?? zero, row),
      date: row.date,
    })
    let bySource = dailyByDateAndSource.get(row.date)
    if (!bySource) {
      bySource = new Map()
      dailyByDateAndSource.set(row.date, bySource)
    }
    bySource.set(row.source, addCounts(bySource.get(row.source) ?? zero, row))
  }
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: summary.timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(summary.generatedAt))
  const calendar = calendarEnding(today, active)
  const chartDays =
    window.range === "all"
      ? [...active.values()].sort((a, b) => a.date.localeCompare(b.date))
      : calendar.slice(-window.range)
  const days =
    window.date === undefined
      ? chartDays
      : [active.get(window.date) ?? { ...zero, date: window.date }]
  const activeDays = days.filter((d) => active.has(d.date)).length
  const sessions = summary.topSessions
    .filter(matches)
    .toSorted(
      (a, b) =>
        b.totalTokens - a.totalTokens ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        a.sessionId.localeCompare(b.sessionId),
    )
    .slice(0, 50)
  return {
    totals,
    models,
    agents,
    included,
    hours,
    projects,
    sessions,
    activeDays,
    days,
    chartDays,
    calendar,
    dailyByDateAndSource,
    pacing: summary.costWindowsBySource[source],
  }
}

export type UsageView = ReturnType<typeof usageView>
