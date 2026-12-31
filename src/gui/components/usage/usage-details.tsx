import { useId, useState } from "react"
import {
  hasIncompleteCost,
  type UsageMetrics,
  type UsageSourceId,
} from "../../../protocol/usage.ts"
import { useTranslation } from "../../i18n/use-translation.ts"
import { usageFormat } from "../../usage-format.ts"
import {
  cacheHitRate,
  metricValue,
  totalTokens,
  type UsageMetric,
  type UsageSource,
  type UsageView,
} from "../../usage-view.ts"

const labels = {
  models: "Models",
  projects: "Projects",
  agents: "Agents",
  days: "Days",
  sessions: "Top sessions",
} as const
export type UsageDetail = keyof typeof labels

const MODEL_PALETTE = [
  "var(--usage-series-2)",
  "var(--usage-series-1)",
  "var(--usage-series-4)",
  "var(--usage-series-3)",
  "var(--usage-series-5)",
] as const

export function UsageDetails({
  view,
  metric,
  timeZone,
  generatedAt,
  tab,
  onTab,
  onDay,
  onSource,
}: Readonly<{
  view: UsageView
  metric: UsageMetric
  timeZone: string
  generatedAt: string
  tab: UsageDetail
  onTab: (value: UsageDetail) => void
  onDay: (value: string) => void
  onSource: (source: UsageSource) => void
}>) {
  const { locale, t } = useTranslation()
  const f = usageFormat(locale)
  const headingId = useId()
  const [fullColumns, setFullColumns] = useState(false)

  type Row = {
    key: string
    label: string
    subtitle?: string | undefined
    color?: string | undefined
    data: UsageMetrics
    sessions?: number | undefined
    sourceId?: UsageSourceId | undefined
    dayKey?: string | undefined
  }

  let rows: Row[]
  if (tab === "models") {
    rows = [...view.models]
      .sort((a, b) => metricValue(b, metric) - metricValue(a, metric))
      .map((data, index) => ({
        data,
        key: data.key,
        label: data.model,
        subtitle: [
          data.provider,
          f.count("sessions", data.sessions, "compact"),
        ]
          .filter(Boolean)
          .join(" · "),
        color: MODEL_PALETTE[index % MODEL_PALETTE.length],
        sessions: data.sessions,
      }))
  } else if (tab === "projects") {
    rows = [...view.projects]
      .sort(
        (a, b) =>
          metricValue(b, metric) - metricValue(a, metric) ||
          b.sessions - a.sessions,
      )
      .map((data, index) => ({
        data,
        key: data.key,
        label: data.name,
        subtitle: [
          f.count("sessions", data.sessions, "compact"),
          f.lastActive(data.lastActiveAt, generatedAt, timeZone),
        ].join(" · "),
        color: MODEL_PALETTE[index % MODEL_PALETTE.length],
        sessions: data.sessions,
      }))
  } else if (tab === "agents") {
    rows = [...view.agents]
      .sort((a, b) => metricValue(b, metric) - metricValue(a, metric))
      .map((data) => ({
        data,
        key: data.source,
        label: data.label,
        subtitle: f.count("sessions", data.sessions, "compact"),
        color: data.color,
        sessions: data.sessions,
        sourceId: data.source,
      }))
  } else if (tab === "days") {
    rows = view.days
      .toReversed()
      .filter((day) => totalTokens(day) > 0 || day.turns > 0 || day.sessions > 0)
      .map((data) => ({
        data,
        key: data.date,
        label: f.date(data.date),
        subtitle: f.count("sessions", data.sessions, "compact"),
        sessions: data.sessions,
        dayKey: data.date,
      }))
  } else {
    rows = [...view.sessions]
      .sort(
        (a, b) =>
          metricValue(b, metric) - metricValue(a, metric) ||
          b.totalTokens - a.totalTokens,
      )
      .map((data) => ({
        data,
        key: JSON.stringify([data.source, data.sessionId]),
        label: data.title || data.sessionId,
        subtitle: [
          view.included.get(data.source) ?? data.source,
          data.projectName,
        ]
          .filter(Boolean)
          .join(" · "),
      }))
  }

  const totalMetric = metricValue(view.totals, metric)
  const peakMetric = rows.reduce(
    (max, item) => Math.max(max, metricValue(item.data, metric)),
    0,
  )

  return (
    <section className="usage-section-block" aria-labelledby={headingId}>
      <header className="usage-section-head">
        <div className="usage-section-head-left">
          <h3 id={headingId}>{t("Breakdown")}</h3>
        </div>
        <div className="usage-details-tools">
          <fieldset
            className="usage-segment"
            aria-label={t("Breakdown dimension")}
          >
            {(Object.keys(labels) as UsageDetail[]).map((key) => (
              <button
                type="button"
                key={key}
                aria-pressed={tab === key}
                onClick={() => onTab(key)}
              >
                {t(labels[key])}
              </button>
            ))}
          </fieldset>
          <button
            type="button"
            className="usage-action"
            aria-pressed={fullColumns}
            onClick={() => setFullColumns((prev) => !prev)}
          >
            {fullColumns ? t("Compact columns") : t("Full columns")}
          </button>
        </div>
      </header>

      {rows.length === 0 ? (
        <p className="usage-muted">{t("No recorded usage in this period.")}</p>
      ) : (
        <div className="usage-table-scroll">
          <table
            className={fullColumns ? "usage-table usage-table-full" : "usage-table"}
            aria-label={t(labels[tab])}
          >
            <thead>
              {fullColumns ? (
                <tr>
                  <th scope="col">{t(labels[tab])}</th>
                  {tab !== "sessions" && <th scope="col">{t("Sessions")}</th>}
                  <th scope="col">{t("Messages")}</th>
                  <th scope="col">{t("Turns")}</th>
                  <th scope="col">{t("Uncached input")}</th>
                  <th scope="col">{t("Cache read")}</th>
                  <th scope="col">{t("Cache write")}</th>
                  <th scope="col">{t("Output")}</th>
                  <th scope="col">{t("Total tokens")}</th>
                  <th scope="col">{t("Est. cost")}</th>
                </tr>
              ) : (
                <tr>
                  <th scope="col" className="usage-col-rank">
                    #
                  </th>
                  <th scope="col">{t(labels[tab])}</th>
                  <th scope="col">{t("Est. cost")}</th>
                  <th scope="col">{t("Share")}</th>
                  <th scope="col">{t("Tokens")}</th>
                  <th scope="col">{t("Cache hit")}</th>
                </tr>
              )}
            </thead>
            <tbody>
              {rows.map(
                (
                  { key, label, subtitle, color, data, sessions, sourceId, dayKey },
                  index,
                ) => {
                  const uncached = Math.max(
                    0,
                    data.inputTokens -
                      data.cacheReadInputTokens -
                      data.cacheWriteInputTokens,
                  )
                  const total = totalTokens(data)
                  const val = metricValue(data, metric)
                  const unpricedCost =
                    hasIncompleteCost(data) && data.estimatedCostUsd === 0
                  const share =
                    metric === "cost" && unpricedCost
                      ? "—"
                      : totalMetric > 0
                        ? f.percent(val / totalMetric)
                        : "—"
                  const hit = cacheHitRate(data)
                  const barPct =
                    peakMetric > 0 && val > 0 ? (val / peakMetric) * 100 : 0

                  const rowLabel = dayKey ? (
                    <button
                      type="button"
                      className="usage-row-link"
                      onClick={() => onDay(dayKey)}
                    >
                      {label}
                    </button>
                  ) : sourceId ? (
                    <button
                      type="button"
                      className="usage-row-link"
                      onClick={() => onSource(sourceId)}
                    >
                      {label}
                    </button>
                  ) : (
                    <span>{label}</span>
                  )

                  if (fullColumns) {
                    return (
                      <tr key={key}>
                        <th scope="row">
                          <div className="usage-row-main">
                            {color && (
                              <i
                                className="usage-dot"
                                style={{ background: color }}
                                aria-hidden="true"
                              />
                            )}
                            {rowLabel}
                            {subtitle && (
                              <small title={subtitle}>{subtitle}</small>
                            )}
                          </div>
                        </th>
                        {sessions !== undefined && <td>{f.exact(sessions)}</td>}
                        <td>{f.exact(data.messages)}</td>
                        <td>{f.exact(data.turns)}</td>
                        <td>{f.exact(uncached)}</td>
                        <td>{f.exact(data.cacheReadInputTokens)}</td>
                        <td>{f.exact(data.cacheWriteInputTokens)}</td>
                        <td>{f.exact(data.outputTokens)}</td>
                        <td>{f.exact(total)}</td>
                        <td title={f.exactMoney(data.estimatedCostUsd)}>
                          {unpricedCost ? t("Unpriced") : f.cost(data)}
                        </td>
                      </tr>
                    )
                  }

                  return (
                    <tr key={key}>
                      <td className="usage-col-rank">{index + 1}</td>
                      <th scope="row">
                        <div className="usage-row-main">
                          {color && (
                            <i
                              className="usage-dot"
                              style={{ background: color }}
                              aria-hidden="true"
                            />
                          )}
                          {rowLabel}
                          {subtitle && (
                            <small title={subtitle}>{subtitle}</small>
                          )}
                        </div>
                        <div className="usage-inline-bar" aria-hidden="true">
                          <i
                            style={{
                              width: `${barPct}%`,
                              background: color ?? "var(--usage-series-1)",
                            }}
                          />
                        </div>
                      </th>
                      <td
                        className={unpricedCost ? "usage-muted" : "usage-cell-strong"}
                        title={
                          unpricedCost
                            ? t("Cost unknown")
                            : f.exactMoney(data.estimatedCostUsd)
                        }
                      >
                        {unpricedCost ? t("Unpriced") : f.cost(data)}
                      </td>
                      <td className="usage-muted">{share}</td>
                      <td className="usage-muted" title={f.exact(total)}>
                        {f.compact(total)}
                      </td>
                      <td className="usage-muted">
                        {hit === undefined ? "—" : f.percent(hit)}
                      </td>
                    </tr>
                  )
                },
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
