import type { DatabaseSync } from "node:sqlite"
import type { ThreadStore } from "../../core/thread-store.ts"
import type {
  UsageReadParams,
  UsageSourceStatus,
} from "../../protocol/usage.ts"
import type { ProviderService } from "../provider-service.ts"
import type { SessionSidebarStore } from "../session-sidebar-store.ts"
import type { ProjectStore } from "../sqlite-project-store.ts"
import type { UserConfigStore } from "../user-config.ts"
import { readAcpUsageSessions } from "./adapters/acp-sessions.ts"
import { readNativeUsageSessions } from "./adapters/native-sessions.ts"
import { aggregateUsage } from "./aggregate.ts"
import { ExternalUsageCache } from "./external-usage-cache.ts"
import { PricingStore } from "./pricing-store.ts"
import { projectResolver, readUsageProjects } from "./project-resolver.ts"
import { ExternalSessionHours } from "./session-hours.ts"

export function createUsageService(options: {
  database: DatabaseSync
  store: Pick<ThreadStore, "readRawUsageRecords">
  sidebar: Pick<SessionSidebarStore, "read">
  projects: ProjectStore
  providers: Pick<ProviderService, "read">
  config: Pick<UserConfigStore, "readConfiguration">
  rootDir: string
  homeDir?: string
  fetchFn?: typeof fetch
  now?: () => number
}) {
  const { database } = options
  const now = options.now ?? Date.now
  const prices = new PricingStore(options.rootDir, options.fetchFn, now)
  const sessionHours = new ExternalSessionHours()
  const cache = new ExternalUsageCache(
    database,
    options.homeDir === undefined ? {} : { homeDir: options.homeDir },
  )
  let recent: { key: string; result: ReturnType<typeof cache.scan> } | undefined
  let evict: NodeJS.Timeout | undefined

  return {
    refreshPricing: () => prices.refresh(),
    async read(params: UsageReadParams) {
      const native = readNativeUsageSessions(options.store)
      const pricing = options.providers
        .read()
        .then(({ providers }) => prices.prices(providers))
      const config = options.config.readConfiguration()
      const projects = readUsageProjects(options.projects)
      const external = params.nativeOnly
        ? undefined
        : config.then(({ usage }) => {
            const disabled = usage?.disabledSources ?? []
            const key = JSON.stringify(disabled)
            if (!params.refresh && recent?.key === key) return recent.result
            const result = cache
              .scan({ disabledSources: disabled })
              .catch((error: unknown) => {
                if (recent?.result === result) {
                  recent = undefined
                  clearTimeout(evict)
                }
                throw error
              })
            recent = { key, result }
            // Range/day navigation reuses the parsed records. Release them shortly
            // afterwards so a closed settings window does not retain a large scan.
            clearTimeout(evict)
            evict = setTimeout(() => {
              recent = undefined
            }, 30_000).unref()
            return result
          })
      const [nativeUsage, resolvedPricing, settings, roots, scanned, sidebar] =
        await Promise.all([
          native,
          pricing,
          config,
          projects,
          external,
          options.sidebar.read(),
        ])
      const disabled = params.nativeOnly
        ? []
        : (settings.usage?.disabledSources ?? [])
      const nativeEnabled = !disabled.includes("yakitori")
      const sources: UsageSourceStatus[] = [
        {
          id: "yakitori",
          kind: "native",
          label: "Yakitori",
          status: "ready",
          enabled: nativeEnabled,
          sessions: nativeUsage.sessions.length,
          dataPaths: [],
        },
        ...(scanned?.sources ?? []),
      ]
      const at = now()
      const timeZone =
        params.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
      const sessions = [
        ...(nativeEnabled ? nativeUsage.sessions : []),
        ...(scanned ? sessionHours.read(scanned.sessions, timeZone, at) : []),
      ]
      if (scanned) {
        const localSessionIds = new Set(
          scanned.sessions.map((session) => session.sessionId),
        )
        const acpCounts = new Map<`acp:${string}`, number>()
        for (const session of readAcpUsageSessions(database)) {
          if (localSessionIds.has(session.engineSessionId)) continue
          const source = session.source
          acpCounts.set(source, (acpCounts.get(source) ?? 0) + 1)
          if (!disabled.includes(source)) sessions.push(session)
        }
        for (const [id, count] of acpCounts) {
          const engine = id.slice(4)
          sources.push({
            id,
            kind: "acp",
            label: settings.engines?.[engine]?.label ?? engine,
            status: "ready",
            enabled: !disabled.includes(id),
            sessions: count,
            dataPaths: [],
          })
        }
      }
      const summary = aggregateUsage({
        ...nativeUsage,
        sessions,
        sources,
        params: { ...params, timeZone },
        prices: resolvedPricing,
        project: projectResolver(roots),
        now: at,
      })
      return {
        ...summary,
        topSessions: summary.topSessions.map((row) => {
          if (row.source !== "yakitori" && !row.source.startsWith("acp:"))
            return row
          const title = sidebar.entries[row.sessionId]?.title
          return title ? { ...row, title } : row
        }),
      }
    },
  }
}

export type UsageService = ReturnType<typeof createUsageService>
