import { Clock3, X } from "lucide-react"
import { useMemo, useRef, useState } from "react"
import { flushSync } from "react-dom"
import { hasIncompleteCost } from "../../protocol/usage.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { useProvidersStore } from "../store/renderer-stores.ts"
import { usageFormat } from "../usage-format.ts"
import {
  usageView,
  totalTokens,
  type UsageMetric,
  type UsageSource,
} from "../usage-view.ts"
import { TooltipProvider } from "./ui/tooltip.tsx"
import {
  UsageBreakdownBars,
  UsageProjects,
  UsageTokenBreakdown,
} from "./usage/usage-breakdowns.tsx"
import { UsageCostPacing } from "./usage/usage-cost-pacing.tsx"
import { UsageDayChart } from "./usage/usage-day-chart.tsx"
import { UsageDetails, type UsageDetail } from "./usage/usage-details.tsx"
import { UsageHourlyChart } from "./usage/usage-hourly-chart.tsx"
import { UsageKpiStrip } from "./usage/usage-kpi-strip.tsx"
import { UsagePricing } from "./usage/usage-pricing.tsx"
import { UsageSources } from "./usage/usage-sources.tsx"
import "./usage/usage-dashboard.css"

const dayRanges = [7, 30, 90, 366] as const

export function UsageSection() {
  const { locale, t } = useTranslation()
  const f = usageFormat(locale)
  const usage = useProvidersStore((state) => state.usage)
  const window = useProvidersStore((state) => state.usageWindow)
  const loadUsage = useProvidersStore((state) => state.loadUsage)
  const [source, setSource] = useState<UsageSource>("all")
  const [metric, setMetric] = useState<UsageMetric>("tokens")
  const [project, setProject] = useState<string>()
  const [tab, setTab] = useState<UsageDetail>("models")
  const [detailsOpen, setDetailsOpen] = useState(false)
  const projectHeader = useRef<HTMLTableCellElement>(null)
  const summary = usage.summary
  const sources =
    summary?.sources.filter(
      (row) => row.enabled && (row.status === "ready" || row.sessions > 0),
    ) ?? []
  const activeSource = sources.some((s) => s.id === source) ? source : "all"
  const displayed = usage.window ?? window
  const view = useMemo(
    () => summary && usageView(summary, activeSource, displayed),
    [summary, activeSource, displayed],
  )
  const selectDay = (date: string, range = window.range) =>
    void loadUsage(
      window.date === date ? { range: window.range } : { range, date },
    )
  const period =
    displayed.date ??
    (displayed.range === "all"
      ? t("All time")
      : t("Last {0} days", displayed.range))
  const unavailable =
    activeSource === "all" || activeSource === "yakitori"
      ? (summary?.unavailableThreads ?? 0)
      : 0
  return (
    <TooltipProvider delayDuration={150}>
      <div
        className="usage-dashboard"
        aria-busy={usage.loading}
        data-metric={metric}
      >
        <header className="usage-header">
          <div className="usage-header-line">
            <h2>{t("Usage")}</h2>
            {summary && (
              <fieldset
                className="usage-source-pills"
                aria-label={t("Agent filter")}
              >
                <button
                  type="button"
                  aria-pressed={activeSource === "all"}
                  onClick={() => setSource("all")}
                >
                  {t("All agents")}
                </button>
                {sources.map((s) => (
                  <button
                    type="button"
                    key={s.id}
                    aria-pressed={activeSource === s.id}
                    onClick={() => setSource(s.id)}
                  >
                    {s.label}
                  </button>
                ))}
              </fieldset>
            )}
          </div>
          {view && (
            <>
              <p className="usage-summary">
                {t(
                  "{0} sessions · {1} messages · {2} tokens · Est. {3} ({4} / active day)",
                  f.exact(view.totals.sessions),
                  f.exact(view.totals.messages),
                  f.compact(totalTokens(view.totals)),
                  f.cost(view.totals),
                  view.activeDays
                    ? f.coveredCost(
                        view.totals.estimatedCostUsd / view.activeDays,
                        hasIncompleteCost(view.totals),
                      )
                    : "—",
                )}
              </p>
              <p className="usage-summary-meta">
                {period}
                {view.models[0] && (
                  <> · {t("Primary model: {0}", view.models[0].model)}</>
                )}{" "}
                · {t("{0} projects", f.exact(view.projects.length))}
              </p>
            </>
          )}
          <div className="usage-toolbar">
            <fieldset className="usage-segment" aria-label={t("Usage period")}>
              {([...dayRanges, "all"] as const).map((range) => (
                <button
                  key={range}
                  type="button"
                  aria-pressed={window.range === range && !window.date}
                  aria-label={
                    range === "all" ? t("All time") : t("Last {0} days", range)
                  }
                  onClick={() => void loadUsage({ range })}
                >
                  {range === "all"
                    ? t("All")
                    : range === 366
                      ? t("1Y")
                      : t("{0}D", range)}
                </button>
              ))}
            </fieldset>
            {window.date && (
              <button
                type="button"
                className="usage-clear"
                aria-label={t("Clear day filter")}
                onClick={() => void loadUsage({ range: window.range })}
              >
                {window.date}
                <X size={13} />
              </button>
            )}
            <fieldset
              className="usage-segment usage-metric"
              aria-label={t("Chart metric")}
            >
              {(["tokens", "cost"] as const).map((value) => (
                <button
                  type="button"
                  key={value}
                  aria-pressed={metric === value}
                  onClick={() => setMetric(value)}
                >
                  {value === "tokens" ? t("Tokens") : t("Cost")}
                </button>
              ))}
            </fieldset>
            {summary && (
              <>
                <UsageSources sources={summary.sources} busy={usage.loading} />
                <span className="usage-timezone" title={summary.timeZone}>
                  <Clock3 size={12} aria-hidden="true" />
                  {t("Local · {0}", summary.timeZone)}
                </span>
              </>
            )}
          </div>
        </header>
        {usage.loading && (
          <p role="status" className="usage-muted">
            {t("Loading usage…")}
          </p>
        )}
        {(usage.error || unavailable > 0) && (
          <div className="usage-load-error">
            <p role="alert">
              {usage.error ? (
                <>
                  {usage.error} {summary && t("Showing the previous result.")}
                </>
              ) : (
                t(
                  "Usage is incomplete: {0} conversation histories could not be read. You can retry loading them.",
                  unavailable,
                )
              )}
            </p>
            <button
              type="button"
              className="usage-action"
              disabled={usage.loading}
              onClick={() => void loadUsage(undefined, true)}
            >
              {t("Retry usage")}
            </button>
          </div>
        )}
        {summary && view && (
          <>
            <UsageKpiStrip view={view} />
            <div className="usage-grid">
              <UsageDayChart
                days={view.chartDays}
                metric={metric}
                selectedDate={displayed.date}
                allTime={displayed.range === "all"}
                onSelect={selectDay}
              />
              <UsageHourlyChart hours={view.hours} />
              <UsageCostPacing pacing={view.pacing} />
              {activeSource === "all" ? (
                <UsageBreakdownBars
                  view={view}
                  metric={metric}
                  kind="agents"
                  onSource={setSource}
                />
              ) : (
                <UsageTokenBreakdown view={view} />
              )}
              <UsageBreakdownBars
                view={view}
                metric={metric}
                kind="models"
                onSource={setSource}
              />
              <UsageProjects
                view={view}
                timeZone={summary.timeZone}
                generatedAt={summary.generatedAt}
                selected={project}
                onSelect={(key) => {
                  // Mount the destination before moving focus to its row header.
                  flushSync(() => {
                    setProject(key)
                    setTab("projects")
                    setDetailsOpen(true)
                  })
                  projectHeader.current?.focus()
                }}
              />
              <UsageDayChart
                calendar
                days={view.calendar}
                metric={metric}
                selectedDate={displayed.date}
                onSelect={(date) => {
                  if (view.chartDays.some((day) => day.date === date)) {
                    selectDay(date)
                    return
                  }
                  const daysToInclude =
                    view.calendar.length -
                    view.calendar.findIndex((day) => day.date === date)
                  selectDay(
                    date,
                    dayRanges.find((days) => days >= daysToInclude) ?? 366,
                  )
                }}
              />
            </div>
            <UsageDetails
              view={view}
              tab={tab}
              onTab={setTab}
              open={detailsOpen}
              onOpenChange={setDetailsOpen}
              selectedProject={project}
              projectHeader={projectHeader}
              onDay={selectDay}
            />
            <UsagePricing pricing={summary.pricing} view={view} />
          </>
        )}
      </div>
    </TooltipProvider>
  )
}
