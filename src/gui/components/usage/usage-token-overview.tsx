import { useId } from "react"
import { useTranslation } from "../../i18n/use-translation.ts"
import { usageFormat } from "../../usage-format.ts"
import { cacheHitRate, totalTokens, type UsageView } from "../../usage-view.ts"

export function UsageTokenOverview({ view }: Readonly<{ view: UsageView }>) {
  const { t, locale } = useTranslation()
  const f = usageFormat(locale)
  const headingId = useId()
  const row = view.totals
  const total = totalTokens(row)
  const uncachedInput = Math.max(
    0,
    row.inputTokens - row.cacheReadInputTokens - row.cacheWriteInputTokens,
  )
  const hitRate = cacheHitRate(row)
  const savings = row.estimatedCacheSavingsUsd

  const segments = [
    {
      key: "cache-read",
      label: t("Cache read"),
      value: row.cacheReadInputTokens,
      tone: "var(--usage-bar-1)",
    },
    {
      key: "cache-write",
      label: t("Cache write"),
      value: row.cacheWriteInputTokens,
      tone: "var(--usage-bar-2)",
    },
    {
      key: "uncached",
      label: t("Uncached input"),
      value: uncachedInput,
      tone: "var(--usage-bar-3)",
    },
    {
      key: "output",
      label: t("Output"),
      value: row.outputTokens,
      tone: "var(--usage-bar-4)",
    },
  ] as const

  const visibleSegments = segments.filter((s) => s.value > 0)

  return (
    <section className="usage-section-block" aria-labelledby={headingId}>
      <header className="usage-section-head">
        <div className="usage-section-head-left">
          <h3 id={headingId}>{t("Token overview & breakdown")}</h3>
        </div>
        <div className="usage-section-head-right">
          {hitRate !== undefined && (
            <span className="usage-section-hint">
              {t("Cache hit {0}", f.percent(hitRate))}
              {savings !== undefined && savings > 0
                ? ` · ${t("Est. {0} saved", f.money(savings))}`
                : ""}
            </span>
          )}
        </div>
      </header>

      <dl className="usage-totals-row" aria-label={t("Period totals")}>
        <div>
          <dt>{t("Processed tokens")}</dt>
          <dd title={f.exact(total)}>{f.compact(total)}</dd>
        </div>
        {segments.map((seg) => (
          <div key={seg.key}>
            <dt>{seg.label}</dt>
            <dd title={f.exact(seg.value)}>{f.compact(seg.value)}</dd>
          </div>
        ))}
      </dl>

      {total > 0 && visibleSegments.length > 0 && (
        <>
          <div className="usage-share-track" aria-hidden="true">
            {visibleSegments.map((seg) => (
              <span
                key={seg.key}
                style={{
                  flex: `${(seg.value / total) * 100} 1 0`,
                  background: seg.tone,
                }}
                title={`${seg.label} · ${f.exact(seg.value)} · ${f.percent(seg.value / total)}`}
              />
            ))}
          </div>
          <ul className="usage-share-legend">
            {segments.map((seg) => (
              <li key={seg.key}>
                <i
                  className="usage-swatch"
                  style={{ background: seg.tone }}
                  aria-hidden="true"
                />
                <span className="usage-share-label">{seg.label}</span>
                <strong title={f.exact(seg.value)}>
                  {f.compact(seg.value)}
                </strong>
                <span className="usage-share-pct">
                  {total > 0 ? f.percent(seg.value / total) : "0%"}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  )
}
