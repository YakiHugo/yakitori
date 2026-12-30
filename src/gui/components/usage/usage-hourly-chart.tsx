import { useId, useState } from "react"
import { useTranslation } from "../../i18n/use-translation.ts"
import { usageFormat } from "../../usage-format.ts"
import {
  metricValue,
  totalTokens,
  type UsageCounts,
  type UsageMetric,
} from "../../usage-view.ts"
import { navigateChart } from "./usage-chart-navigation.ts"

export function UsageHourlyChart({
  hours,
  metric,
  periodLabel,
}: Readonly<{
  hours: readonly UsageCounts[]
  metric: UsageMetric
  periodLabel: string
}>) {
  const { t, locale } = useTranslation()
  const format = usageFormat(locale)
  const headingId = useId()
  const [hour, setHour] = useState<number>()

  const costPeak = Math.max(0, ...hours.map((row) => row.estimatedCostUsd))
  const tokenPeak = Math.max(0, ...hours.map((row) => totalTokens(row)))
  const turnPeak = Math.max(0, ...hours.map((row) => row.turns))

  const activeMode: "cost" | "tokens" | "turns" =
    metric === "cost" && costPeak > 0
      ? "cost"
      : tokenPeak > 0
        ? "tokens"
        : "turns"

  const hourValue = (row: UsageCounts) =>
    activeMode === "cost"
      ? metricValue(row, "cost")
      : activeMode === "tokens"
        ? totalTokens(row)
        : row.turns

  const peak =
    activeMode === "cost"
      ? costPeak
      : activeMode === "tokens"
        ? tokenPeak
        : turnPeak

  const peakLabel =
    activeMode === "cost"
      ? format.money(peak)
      : activeMode === "tokens"
        ? format.compact(peak)
        : format.count("turns", peak, "compact")

  const inspected = hours[hour ?? -1]
  const label = (index: number, row: UsageCounts) =>
    [
      `${String(index).padStart(2, "0")}:00`,
      format.count("tokens", totalTokens(row), "compact"),
      format.estimate(row),
      format.count("turns", row.turns),
    ].join(" · ")

  return (
    <section className="usage-pattern-box" aria-labelledby={headingId}>
      <header className="usage-pattern-head">
        <h3 id={headingId}>{t("Working hours (24h)")}</h3>
        <span>
          {periodLabel}
          {peak > 0 ? ` · ${t("Peak {0}", peakLabel)}` : ""}
        </span>
      </header>
      <fieldset className="usage-hour-bars" aria-label={t("Local hours")}>
        {hours.map((row, index) => {
          const val = hourValue(row)
          const offHours = index < 6 || index >= 22
          return (
            <button
              key={String(index)}
              type="button"
              data-off-hours={offHours || undefined}
              aria-label={label(index, row)}
              title={label(index, row)}
              tabIndex={index === (hour ?? 0) ? 0 : -1}
              onClick={() => setHour(index)}
              onFocus={() => setHour(index)}
              onMouseEnter={() => setHour(index)}
              onMouseLeave={() => setHour(undefined)}
              onBlur={() => setHour(undefined)}
              onKeyDown={(event) => navigateChart(event, index)}
            >
              <span
                style={{
                  height: `${peak > 0 && val > 0 ? Math.max(4, (val / peak) * 100) : 0}%`,
                }}
              />
            </button>
          )
        })}
      </fieldset>
      <div className="usage-hour-axis" aria-hidden="true">
        {["00:00", "06:00", "12:00", "18:00"].map((value) => (
          <span key={value}>{value}</span>
        ))}
      </div>
      <p className="usage-hour-readout">
        {inspected && hour !== undefined
          ? label(hour, inspected)
          : t("Hover or focus an hour for details")}
      </p>
    </section>
  )
}
