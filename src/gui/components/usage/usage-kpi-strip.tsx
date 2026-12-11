import { hasIncompleteCost } from "../../../protocol/usage.ts"
import { useTranslation } from "../../i18n/use-translation.ts"
import { usageFormat } from "../../usage-format.ts"
import { totalTokens, type UsageView } from "../../usage-view.ts"

export function UsageKpiStrip({ view }: Readonly<{ view: UsageView }>) {
  const { t, locale } = useTranslation()
  const f = usageFormat(locale)
  const row = view.totals
  const tokens = totalTokens(row)
  const average = view.activeDays
    ? f.coveredCost(
        row.estimatedCostUsd / view.activeDays,
        hasIncompleteCost(row),
      )
    : "—"
  const kpis = [
    [t("Estimated cost"), f.cost(row), t("{0} / active day", average)],
    [
      t("Tokens"),
      f.compact(tokens),
      t(
        "{0} in / {1} out",
        f.compact(row.inputTokens),
        f.compact(row.outputTokens),
      ),
    ],
    [
      t("Sessions"),
      f.exact(row.sessions),
      t("{0} projects", f.exact(view.projects.length)),
    ],
    [
      t("Messages"),
      f.exact(row.messages),
      t("{0} active days", f.exact(view.activeDays)),
    ],
    [
      t("Cache hit"),
      row.inputTokens
        ? f.percent(row.cacheReadInputTokens / row.inputTokens)
        : "—",
      t("{0} cached input", f.compact(row.cacheReadInputTokens)),
    ],
  ]
  return (
    <dl className="usage-kpis" aria-label={t("Period totals")}>
      {kpis.map(([label, value, detail]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>
            <strong>{value}</strong>
            <small>{detail}</small>
          </dd>
        </div>
      ))}
    </dl>
  )
}
