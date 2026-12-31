import { useId } from "react"
import type { CostWindowSummary } from "../../../protocol/usage.ts"
import { useTranslation } from "../../i18n/use-translation.ts"
import { usageFormat } from "../../usage-format.ts"

export function UsageCostPacing({
  pacing,
}: Readonly<{ pacing: CostWindowSummary | undefined }>) {
  const { t, locale } = useTranslation()
  const format = usageFormat(locale)
  const headingId = useId()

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
    const text = `${change < 0 ? "↘ " : change > 0 ? "↗ " : ""}${format.trendPercent(change)}`
    return {
      direction: change === 0 ? undefined : change > 0 ? "up" : "down",
      text,
      pricedOnly: incomplete || pacing.unpricedWindows.includes(previous),
    }
  }

  const hasPartial = (pacing?.unpricedWindows.length ?? 0) > 0
  const dailyAvg =
    pacing && pacing.dayOfMonth > 0 && pacing.thisMonthUsd > 0
      ? format.coveredCost(
          pacing.thisMonthUsd / pacing.dayOfMonth,
          pacing.unpricedWindows.includes("thisMonth"),
        )
      : undefined

  const wow = trend("thisWeek", "previousWeek")
  const mom = trend("thisMonth", "previousMonth")

  return (
    <section className="usage-section-block" aria-labelledby={headingId}>
      <header className="usage-section-head">
        <div className="usage-section-head-left">
          <h3 id={headingId}>{t("Cost pacing & forecast")}</h3>
          <span className="usage-section-hint">
            {t("Local calendar · independent of period filter")}
          </span>
        </div>
        <div className="usage-section-head-right">
          {dailyAvg && (
            <span className="usage-section-hint">
              {t("Month daily avg {0}", dailyAvg)}
            </span>
          )}
          {hasPartial && (
            <span
              className="usage-pill-warning"
              title={t(
                "Some usage has no model pricing. Figures reflect known API costs only.",
              )}
            >
              {t("Partial pricing")}
            </span>
          )}
        </div>
      </header>

      <div className="usage-pacing-strip">
        {(
          [
            ["today", t("Today"), "var(--usage-series-1)"],
            ["thisWeek", t("This week"), "var(--usage-series-3)"],
            ["thisMonth", t("This month"), "var(--usage-series-2)"],
            ["allTime", t("All time"), "var(--muted-foreground)"],
          ] as const
        ).map(([key, label, dotColor]) => {
          const usd = pacing?.[`${key}Usd`]
          const incomplete = pacing?.unpricedWindows.includes(key) ?? false
          return (
            <div key={key} className="usage-pacing-tile">
              <strong
                title={usd !== undefined ? format.exactMoney(usd) : undefined}
              >
                {pacing && usd !== undefined
                  ? format.coveredCost(usd, incomplete)
                  : "—"}
              </strong>
              <span className="usage-pacing-label">
                <i
                  className="usage-dot"
                  style={{ background: dotColor }}
                  aria-hidden="true"
                />
                {label}
              </span>
            </div>
          )
        })}

        <div className="usage-pacing-tile usage-pacing-forecast">
          <div className="usage-forecast-top">
            <span className="usage-pacing-label">
              {t("Monthly projection")}
            </span>
            <strong>
              {pacing?.projectedMonthUsd === undefined
                ? "—"
                : format.coveredCost(
                    pacing.projectedMonthUsd,
                    pacing.unpricedWindows.includes("thisMonth"),
                  )}
            </strong>
          </div>
          <div className="usage-forecast-trends">
            <span
              title={
                wow?.pricedOnly
                  ? t("Compared using priced spend only.")
                  : undefined
              }
            >
              {t("WoW")}{" "}
              <b data-direction={wow?.direction}>{wow?.text ?? "—"}</b>
            </span>
            <span
              title={
                mom?.pricedOnly
                  ? t("Compared using priced spend only.")
                  : undefined
              }
            >
              {t("MoM")}{" "}
              <b data-direction={mom?.direction}>{mom?.text ?? "—"}</b>
            </span>
          </div>
        </div>
      </div>
    </section>
  )
}
