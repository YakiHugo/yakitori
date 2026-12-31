import { X } from "lucide-react"
import { useMemo, useState } from "react"
import { hasIncompleteCost } from "../../protocol/usage.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { useProvidersStore } from "../store/renderer-stores.ts"
import { usageFormat } from "../usage-format.ts"
import {
  metricValue,
  totalTokens,
  usageView,
  type UsageMetric,
  type UsageSource,
} from "../usage-view.ts"
import { TooltipProvider } from "./ui/tooltip.tsx"
import { UsageAreaChart } from "./usage/usage-area-chart.tsx"
import { UsageCostPacing } from "./usage/usage-cost-pacing.tsx"
import { UsageDayChart } from "./usage/usage-day-chart.tsx"
import { UsageDetails, type UsageDetail } from "./usage/usage-details.tsx"
import { UsageHourlyChart } from "./usage/usage-hourly-chart.tsx"
import { UsagePricing } from "./usage/usage-pricing.tsx"
import { UsageSources } from "./usage/usage-sources.tsx"
import { UsageTokenOverview } from "./usage/usage-token-overview.tsx"
import "./usage/usage-dashboard.css"

const dayRanges = [7, 30, 90, 366] as const

export function UsageSection() {
  const { locale, t } = useTranslation()
  const f = usageFormat(locale)
  const usage = useProvidersStore((state) => state.usage)
  const window = useProvidersStore((state) => state.usageWindow)
  const loadUsage = useProvidersStore((state) => state.loadUsage)
  const [source, setSource] = useState<UsageSource>("all")
  const [metric, setMetric] = useState<UsageMetric>("cost")
  const [tab, setTab] = useState<UsageDetail>("models")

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

  const period = displayed.date
    ? f.date(displayed.date)
    : f.rangeLabel(displayed.range)

  const empty = view?.agents.length === 0
  // Keep day navigation mounted when a user inspects a blank date in a populated range.
  const showCharts =
    !empty ||
    (displayed.date && view?.chartDays.some((day) => day.sessions > 0))
  const unavailable =
    activeSource === "all" || activeSource === "yakitori"
      ? (summary?.unavailableThreads ?? 0)
      : 0

  const heroTotal = view ? totalTokens(view.totals) : 0
  const heroIncomplete = view ? hasIncompleteCost(view.totals) : false
  const heroSavings = view?.totals.estimatedCacheSavingsUsd
  const heroTotalMetric = view ? metricValue(view.totals, metric) : 0
  const rankedAgents = view
    ? [...view.agents].sort(
        (a, b) => metricValue(b, metric) - metricValue(a, metric),
      )
    : []

  return (
    <TooltipProvider delayDuration={150}>
      <div
        className="usage-dashboard"
        aria-busy={usage.loading}
        data-metric={metric}
      >
        <header className="usage-topbar">
          <div className="usage-topbar-left">
            <h2 className="settings-title">{t("Usage")}</h2>
            {summary && <span className="usage-period-label">{period}</span>}
            {window.date && (
              <button
                type="button"
                className="usage-clear"
                aria-label={t("Clear day filter")}
                onClick={() => void loadUsage({ range: window.range })}
              >
                {f.date(window.date)}
                <X size={12} />
              </button>
            )}
            {activeSource !== "all" && (
              <button
                type="button"
                className="usage-clear"
                aria-label={t("Clear agent filter")}
                onClick={() => setSource("all")}
              >
                {sources.find((s) => s.id === activeSource)?.label ??
                  activeSource}
                <X size={12} />
              </button>
            )}
          </div>

          <div className="usage-topbar-controls">
            <fieldset className="usage-segment" aria-label={t("Usage period")}>
              {([...dayRanges, "all"] as const).map((range) => (
                <button
                  key={range}
                  type="button"
                  aria-pressed={window.range === range && !window.date}
                  aria-label={f.rangeLabel(range)}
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

            {showCharts && (
              <fieldset
                className="usage-segment"
                aria-label={t("Chart metric")}
              >
                {(["cost", "tokens"] as const).map((value) => (
                  <button
                    type="button"
                    key={value}
                    aria-pressed={metric === value}
                    onClick={() => setMetric(value)}
                  >
                    {value === "cost" ? t("Cost") : t("Tokens")}
                  </button>
                ))}
              </fieldset>
            )}

            {summary && (
              <UsageSources
                empty={Boolean(empty)}
                sources={summary.sources}
                busy={usage.loading}
              />
            )}
          </div>
        </header>

        {usage.loading && (
          <p role="status" className="usage-muted usage-status">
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
                  unavailable === 1
                    ? "Usage is incomplete: 1 conversation history could not be read. You can retry loading it."
                    : "Usage is incomplete: {0} conversation histories could not be read. You can retry loading them.",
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

        {empty && !usage.loading && !usage.error && unavailable === 0 && (
          <p className="usage-empty-state" role="status">
            {t("No usage recorded for this selection.")}
          </p>
        )}

        {summary && view && showCharts && (
          <>
            {/* Tier 1: Hero summary + Layered smooth area/line trend chart */}
            <section className="usage-hero" aria-label={t("Period totals")}>
              <div className="usage-hero-summary">
                {!empty ? (
                  <>
                    <div className="usage-hero-headline">
                      <span className="sr-only">
                        {metric === "cost"
                          ? t("Estimated cost")
                          : t("Processed tokens")}
                      </span>
                      <strong
                        className="usage-hero-figure"
                        title={
                          metric === "cost"
                            ? f.exactMoney(view.totals.estimatedCostUsd)
                            : f.exact(heroTotal)
                        }
                      >
                        {metric === "cost"
                          ? f.cost(view.totals)
                          : f.compact(heroTotal)}
                      </strong>
                      {metric === "cost" && heroIncomplete && (
                        <span className="usage-pill-warning">
                          {t("Partial pricing")}
                        </span>
                      )}
                    </div>
                    <p className="usage-hero-meta">
                      {f.count("sessions", view.totals.sessions)}
                      {" · "}
                      {f.count("activeDays", view.activeDays)}
                      {metric === "cost" &&
                      heroSavings !== undefined &&
                      heroSavings > 0 ? (
                        <>
                          {" · "}
                          <span className="usage-savings-inline">
                            {t("Est. {0} saved", f.money(heroSavings))}
                          </span>
                        </>
                      ) : metric === "tokens" ? (
                        <> · {f.estimate(view.totals)}</>
                      ) : null}
                    </p>

                    <fieldset
                      className="usage-agent-list"
                      aria-label={t("Agent filter")}
                    >
                      {rankedAgents.map((agent) => {
                        const val = metricValue(agent, metric)
                        const unpricedCost =
                          hasIncompleteCost(agent) &&
                          agent.estimatedCostUsd === 0
                        const share =
                          metric === "cost" && unpricedCost
                            ? undefined
                            : heroTotalMetric > 0
                              ? f.percent(val / heroTotalMetric)
                              : undefined
                        const selected = activeSource === agent.source
                        return (
                          <button
                            key={agent.source}
                            type="button"
                            className="usage-agent-item"
                            aria-pressed={selected}
                            onClick={() =>
                              setSource(selected ? "all" : agent.source)
                            }
                          >
                            <span className="usage-agent-row">
                              <span className="usage-agent-name">
                                <i
                                  className="usage-dot"
                                  style={{ background: agent.color }}
                                  aria-hidden="true"
                                />
                                <span>{agent.label}</span>
                                <small>
                                  {f.count(
                                    "sessions",
                                    agent.sessions,
                                    "compact",
                                  )}
                                </small>
                              </span>
                              <span
                                className={
                                  metric === "cost" && unpricedCost
                                    ? "usage-agent-val usage-muted"
                                    : "usage-agent-val"
                                }
                              >
                                {metric === "cost"
                                  ? unpricedCost
                                    ? t("Unpriced")
                                    : f.cost(agent)
                                  : f.compact(totalTokens(agent))}
                              </span>
                            </span>
                            <span className="usage-agent-sub">
                              {share ? `${share} · ` : ""}
                              {metric === "cost"
                                ? f.count(
                                    "tokens",
                                    totalTokens(agent),
                                    "compact",
                                  )
                                : unpricedCost
                                  ? t("Unpriced")
                                  : f.cost(agent)}
                            </span>
                          </button>
                        )
                      })}
                    </fieldset>
                  </>
                ) : (
                  <p className="usage-muted">
                    {t("No usage recorded for this selection.")}
                  </p>
                )}
              </div>

              <UsageAreaChart
                view={view}
                metric={metric}
                selectedDate={displayed.date}
                onSelect={selectDay}
              />
            </section>

            {/* Tier 2: Calendar cost pacing & forecast (ABOVE Breakdown) */}
            <UsageCostPacing pacing={view.pacing} />

            {/* Tier 3: Token overview & composition (always visible) */}
            {!empty && <UsageTokenOverview view={view} />}

            {/* Tier 4: Activity patterns — Annual heatmap + 24h Working hours */}
            <section className="usage-section-block">
              <header className="usage-section-head">
                <div className="usage-section-head-left">
                  <h3>{t("Activity patterns")}</h3>
                </div>
              </header>
              <div className="usage-patterns-grid">
                <UsageDayChart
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
                {!empty && (
                  <UsageHourlyChart
                    hours={view.hours}
                    metric={metric}
                    periodLabel={period}
                  />
                )}
              </div>
            </section>

            {/* Tier 5: Breakdown table (anchored at bottom, all 5 tabs + Full columns) */}
            {!empty && (
              <>
                <UsageDetails
                  view={view}
                  metric={metric}
                  timeZone={summary.timeZone}
                  generatedAt={summary.generatedAt}
                  tab={tab}
                  onTab={setTab}
                  onDay={selectDay}
                  onSource={(next) =>
                    setSource((prev) => (prev === next ? "all" : next))
                  }
                />
                <UsagePricing
                  pricing={summary.pricing}
                  view={view}
                  timeZone={summary.timeZone}
                />
              </>
            )}
          </>
        )}
      </div>
    </TooltipProvider>
  )
}
