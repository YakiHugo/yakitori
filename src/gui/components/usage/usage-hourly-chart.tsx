import { Clock3 } from "lucide-react"
import { useState } from "react"
import { useTranslation } from "../../i18n/use-translation.ts"
import { usageFormat } from "../../usage-format.ts"
import { totalTokens, type UsageCounts } from "../../usage-view.ts"
import { UsageCard } from "./usage-card.tsx"
import { navigateChart } from "./usage-chart-navigation.ts"

export function UsageHourlyChart({
  hours,
}: Readonly<{ hours: readonly UsageCounts[] }>) {
  const { t, locale } = useTranslation()
  const format = usageFormat(locale)
  const unit =
    hours.some((row) => row.messages > 0) || !hours.some((row) => row.turns > 0)
      ? "messages"
      : "turns"
  const peak = Math.max(0, ...hours.map((row) => row[unit]))
  const [hour, setHour] = useState<number>()
  const inspected = hours[hour ?? -1]
  const label = (index: number, row: UsageCounts) =>
    t(
      "{0} · {1} messages · {2} turns · {3} tokens · Est. {4}",
      `${String(index).padStart(2, "0")}:00`,
      format.exact(row.messages),
      format.exact(row.turns),
      format.exact(totalTokens(row)),
      format.cost(row),
    )
  return (
    <UsageCard
      size="side"
      title={t("When you work")}
      icon={Clock3}
      badge={t("24 hours")}
      help={
        unit === "messages"
          ? t(
              "Messages by local hour in the selected period. Focus or hover over an hour for its turns, tokens and estimated cost.",
            )
          : t(
              "No messages were recorded in this period. Bars show turns by local hour. Focus or hover over an hour for tokens and estimated cost.",
            )
      }
    >
      <div className="usage-plot-label">
        <span>{unit === "messages" ? t("Messages") : t("Turns")}</span>
        <span>{t("Peak {0}", format.compact(peak))}</span>
      </div>
      <fieldset className="usage-hour-bars" aria-label={t("Local hours")}>
        {hours.map((row, index) => (
          <button
            key={String(index)}
            type="button"
            data-band={Math.floor(index / 6)}
            aria-label={label(index, row)}
            title={label(index, row)}
            tabIndex={index === (hour ?? 0) ? 0 : -1}
            onClick={() => setHour(index)}
            onFocus={() => setHour(index)}
            onMouseEnter={() => setHour(index)}
            onKeyDown={(event) => navigateChart(event, index)}
          >
            <span
              style={{ height: `${peak ? (row[unit] / peak) * 100 : 0}%` }}
            />
          </button>
        ))}
      </fieldset>
      <div className="usage-hour-axis" aria-hidden="true">
        {[t("12a"), t("6a"), t("12p"), t("6p")].map((value) => (
          <span key={value}>{value}</span>
        ))}
      </div>
      {inspected && hour !== undefined && (
        <p className="usage-hour-readout">{label(hour, inspected)}</p>
      )}
    </UsageCard>
  )
}
