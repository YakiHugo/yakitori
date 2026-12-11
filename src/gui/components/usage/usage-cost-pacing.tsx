import { TrendingUp } from "lucide-react"
import type { CostWindowSummary } from "../../../protocol/usage.ts"
import { useTranslation } from "../../i18n/use-translation.ts"
import { usageFormat } from "../../usage-format.ts"
import { UsageCard } from "./usage-card.tsx"

export function UsageCostPacing({
  pacing,
}: Readonly<{ pacing: CostWindowSummary | undefined }>) {
  const { t, locale } = useTranslation()
  const format = usageFormat(locale)
  function trend(
    current: "thisWeek" | "thisMonth",
    previous: "previousWeek" | "previousMonth",
  ) {
    if (!pacing) return
    const amount = pacing[`${current}Usd`]
    const baseline = pacing[`${previous}Usd`]
    const incomplete = pacing.unpricedWindows.includes(current)
    if (baseline === 0 || (amount === 0 && incomplete)) return
    const change = (amount - baseline) / baseline
    const text = `${change < 0 ? "↘ " : change > 0 ? "↗ " : ""}${format.percent(Math.abs(change))}`
    return {
      direction: change === 0 ? undefined : change > 0 ? "up" : "down",
      text:
        incomplete || pacing.unpricedWindows.includes(previous)
          ? t("{0} · priced only", text)
          : text,
    }
  }
  return (
    <UsageCard
      title={t("Cost pacing & trends")}
      icon={TrendingUp}
      help={t(
        "Costs follow the selected agents and local calendar. Weeks start on Monday. Trends compare the same elapsed days of the previous week or month. With partial pricing, percentages compare only priced spend in each period. The monthly projection uses average daily spend so far. ≥ marks a projection based on known costs.",
      )}
    >
      <dl className="usage-pacing">
        {(
          [
            ["today", t("Today")],
            ["thisWeek", t("This week")],
            ["thisMonth", t("This month")],
            ["allTime", t("All time")],
          ] as const
        ).map(([key, label]) => (
          <div key={key}>
            <dt>{label}</dt>
            <dd>
              {pacing
                ? format.coveredCost(
                    pacing[`${key}Usd`],
                    pacing.unpricedWindows.includes(key),
                  )
                : "—"}
            </dd>
          </div>
        ))}
      </dl>
      <div className="usage-projection">
        <div>
          <span>{t("Monthly projection")}</span>
          <strong>
            {pacing?.projectedMonthUsd === undefined
              ? "—"
              : format.coveredCost(
                  pacing.projectedMonthUsd,
                  pacing.unpricedWindows.includes("thisMonth"),
                )}
          </strong>
        </div>
        {(
          [
            [t("Week over week"), trend("thisWeek", "previousWeek")],
            [t("Month over month"), trend("thisMonth", "previousMonth")],
          ] as const
        ).map(([label, change]) => (
          <div key={label}>
            <span>{label}</span>
            <b data-direction={change?.direction}>{change?.text ?? "—"}</b>
          </div>
        ))}
      </div>
    </UsageCard>
  )
}
