import type {
  DailyModelSourceUsage,
  HourlySourceUsage,
  ModelSourceUsage,
  ProjectSourceUsage,
  SourceUsage,
  UsageDashboardSummary,
  UsageMetrics,
  UsageReadParams,
  UsageSessionRow,
  UsageSourceId,
} from "../../protocol/usage.ts"
import type { PricingStore } from "./pricing-store.ts"
import type { projectResolver } from "./project-resolver.ts"
import type { UsageRecordSession } from "./records.ts"
import { costWindows, localCalendar, shiftDate } from "./timezone.ts"

type Metrics = { -readonly [K in keyof UsageMetrics]: UsageMetrics[K] }
const empty: Metrics = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
  messages: 0,
  turns: 0,
  estimatedCostUsd: 0,
  pricedTokens: 0,
  estimatedCacheSavingsUsd: 0,
}
function add(to: Metrics, row: UsageMetrics) {
  to.inputTokens += row.inputTokens
  to.outputTokens += row.outputTokens
  to.cacheReadInputTokens += row.cacheReadInputTokens
  to.cacheWriteInputTokens += row.cacheWriteInputTokens
  to.messages += row.messages
  to.turns += row.turns
  to.estimatedCostUsd += row.estimatedCostUsd
  to.pricedTokens += row.pricedTokens
  if (row.unmeteredTurns)
    to.unmeteredTurns = (to.unmeteredTurns ?? 0) + row.unmeteredTurns
  if (row.estimatedCacheSavingsUsd === undefined)
    delete to.estimatedCacheSavingsUsd
  else if (to.estimatedCacheSavingsUsd !== undefined)
    to.estimatedCacheSavingsUsd += row.estimatedCacheSavingsUsd
}

// Sessions are traversed one at a time. A bucket only needs its last session
// identity to count distinct sessions, including sessions spanning midnight.
class Groups<T extends { source: UsageSourceId }> {
  private readonly groups = new Map<
    string,
    { fields: T; metrics: Metrics; sessions: number; lastId?: string }
  >()
  append(key: string, fields: T, id: string, metrics: Metrics) {
    let group = this.groups.get(key)
    if (!group) {
      group = { fields, metrics: { ...empty }, sessions: 0 }
      this.groups.set(key, group)
    }
    if (id !== group.lastId) {
      group.lastId = id
      group.sessions++
    }
    add(group.metrics, metrics)
    return group.fields
  }
  rows() {
    return Array.from(
      this.groups.values(),
      ({ fields, metrics, sessions }) => ({ ...fields, ...metrics, sessions }),
    )
  }
}
type Fields<T> = Omit<T, keyof UsageMetrics | "sessions">

export function aggregateUsage(input: {
  sessions: readonly UsageRecordSession[]
  sources: UsageDashboardSummary["sources"]
  recentAccountIds: readonly string[]
  unavailableThreads?: number
  params: UsageReadParams
  prices: Awaited<ReturnType<PricingStore["prices"]>>
  project: ReturnType<typeof projectResolver>
  now: number
}): UsageDashboardSummary {
  const { params, prices, now } = input
  const timeZone =
    params.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const calendar = localCalendar(timeZone)
  const today = calendar(now).date
  const range = params.range ?? 30
  const start = range === "all" ? "" : shiftDate(today, 1 - range)
  const heatmapStart = shiftDate(today, -365)
  const totals = new Groups<Fields<SourceUsage>>()
  const models = new Groups<Fields<ModelSourceUsage>>()
  const daily = new Groups<{ source: UsageSourceId; date: string }>()
  const modelDays = new Groups<Fields<DailyModelSourceUsage>>()
  const hours = new Groups<Fields<HourlySourceUsage>>()
  const projects = new Groups<
    Omit<Fields<ProjectSourceUsage>, "lastActiveAt"> & { lastActive: number }
  >()
  const bySource = new Map<UsageSourceId, UsageSessionRow[]>()
  const unknownModels = new Set<string>()

  for (const session of input.sessions) {
    const { source, sessionId: id } = session
    const project = input.project(session.cwd, session.projectId)
    const sessionMetrics = { ...empty }
    let lastActive: number | undefined
    for (const event of session.events) {
      if (event.at > now) continue
      const { date, hour } = calendar(event.at)
      const { provider, model } = event
      const { cost, savings } = prices.estimate(event, source)
      const metrics: Metrics = {
        ...event,
        estimatedCostUsd: cost ?? 0,
        ...(event.unmetered ? { unmeteredTurns: event.turns } : {}),
        pricedTokens:
          cost === undefined ? 0 : event.inputTokens + event.outputTokens,
        ...(savings === undefined ? {} : { estimatedCacheSavingsUsd: savings }),
      }
      const hasModel =
        event.turns > 0 ||
        event.inputTokens + event.outputTokens > 0 ||
        Boolean(event.reportedCostUsd)
      daily.append(
        JSON.stringify([source, date]),
        { source, date },
        id,
        metrics,
      )
      if (date >= heatmapStart)
        modelDays.append(
          JSON.stringify([source, date, provider, model]),
          { source, date, provider, model },
          id,
          metrics,
        )
      if (params.date ? date !== params.date : date < start) continue
      if (cost === undefined && !event.unmetered)
        unknownModels.add(model || "Unknown")
      totals.append(source, { source }, id, metrics)
      if (hasModel)
        models.append(
          JSON.stringify([source, provider, model]),
          { source, provider, model },
          id,
          metrics,
        )
      hours.append(
        JSON.stringify([source, hour]),
        { source, hour },
        id,
        metrics,
      )
      add(sessionMetrics, metrics)
      lastActive = Math.max(lastActive ?? event.at, event.at)
    }
    if (lastActive === undefined) continue
    if (project) {
      const group = projects.append(
        JSON.stringify([source, project.projectKey]),
        {
          source,
          projectKey: project.projectKey,
          name: project.name,
          ...(project.path === undefined ? {} : { path: project.path }),
          lastActive,
        },
        id,
        sessionMetrics,
      )
      group.lastActive = Math.max(group.lastActive, lastActive)
    }
    const list = bySource.get(source) ?? []
    list.push({
      ...sessionMetrics,
      source,
      sessionId: id,
      title: session.title,
      updatedAt: new Date(lastActive).toISOString(),
      ...(project ? { projectName: project.name } : {}),
      totalTokens: sessionMetrics.inputTokens + sessionMetrics.outputTokens,
    })
    bySource.set(source, list)
  }
  const dailyBySource = daily
    .rows()
    .sort((a, b) => a.date.localeCompare(b.date))
  return {
    generatedAt: new Date(now).toISOString(),
    timeZone,
    recentAccountIds: input.recentAccountIds,
    sources: input.sources,
    ...(input.unavailableThreads
      ? { unavailableThreads: input.unavailableThreads }
      : {}),
    totalsBySource: totals.rows(),
    modelsBySource: models.rows(),
    hourlyBySource: hours.rows(),
    dailyBySource,
    dailyBreakdown: modelDays.rows(),
    projects: projects.rows().map(({ lastActive, ...row }) => ({
      ...row,
      lastActiveAt: new Date(lastActive).toISOString(),
    })),
    topSessions: Array.from(bySource.values()).flatMap((sessions) =>
      sessions
        .sort(
          (a, b) =>
            b.totalTokens - a.totalTokens ||
            b.updatedAt.localeCompare(a.updatedAt) ||
            a.sessionId.localeCompare(b.sessionId),
        )
        .slice(0, 50),
    ),
    costWindowsBySource: Object.fromEntries([
      ["all", costWindows(today, dailyBySource)],
      ...input.sources
        .filter((source) => source.enabled)
        .map(({ id }) => [
          id,
          costWindows(
            today,
            dailyBySource.filter((day) => day.source === id),
          ),
        ]),
    ]),
    pricing: { ...prices.status, unknownModels: [...unknownModels].sort() },
  }
}
