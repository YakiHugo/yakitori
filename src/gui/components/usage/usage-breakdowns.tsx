import { Blocks, Cpu, Folder, Layers3 } from "lucide-react"
import { hasIncompleteCost } from "../../../protocol/usage.ts"
import { useTranslation } from "../../i18n/use-translation.ts"
import { usageFormat } from "../../usage-format.ts"
import {
  metricValue,
  totalTokens,
  type UsageMetric,
  type UsageSource,
  type UsageView,
} from "../../usage-view.ts"
import { UsageCard } from "./usage-card.tsx"

export function UsageBreakdownBars({
  view,
  metric,
  kind,
  onSource,
}: Readonly<{
  view: UsageView
  metric: UsageMetric
  kind: "models" | "agents"
  onSource: (source: UsageSource) => void
}>) {
  const { t, locale } = useTranslation()
  const format = usageFormat(locale)
  const models = kind === "models"
  const rows = (
    models
      ? view.models.map((row) => ({
          row,
          key: row.key,
          label: row.model,
          subtitle: row.provider,
          source: undefined,
        }))
      : view.agents.map((row) => ({
          row,
          key: row.source,
          label: row.label,
          subtitle: t("{0} sessions", format.exact(row.sessions)),
          source: row.source,
        }))
  ).sort((a, b) => metricValue(b.row, metric) - metricValue(a.row, metric))
  const total = metricValue(view.totals, metric)
  const peak = rows[0] ? metricValue(rows[0].row, metric) : 0
  return (
    <UsageCard
      title={models ? t("Model usage") : t("By agent")}
      size={models ? "wide" : "side"}
      icon={models ? Cpu : Blocks}
      badge={format.exact(rows.length)}
      help={
        models
          ? t(
              "Bars are scaled to the leading model. Percentages use the period total or, for cost, the known estimate. See all models in Detailed breakdown.",
            )
          : t(
              "Select an agent to filter the dashboard. Bars are scaled to the leading agent. Percentages use the period total or, for cost, the known estimate.",
            )
      }
    >
      {rows.length === 0 ? (
        <p className="usage-muted">{t("No recorded usage in this period.")}</p>
      ) : (
        <ul className="usage-ranked">
          {rows
            .slice(0, models ? 6 : rows.length)
            .map(({ row, key, label, subtitle, source }) => {
              const value = metricValue(row, metric)
              const share =
                metric === "cost" &&
                hasIncompleteCost(row) &&
                row.estimatedCostUsd === 0
                  ? "—"
                  : format.percent(total ? value / total : 0)
              const content = (
                <>
                  <span className="usage-ranked-label">
                    <strong>{label}</strong>
                    <small>{subtitle}</small>
                  </span>
                  <span className="usage-ranked-value">
                    <strong>
                      {metric === "tokens"
                        ? format.compact(totalTokens(row))
                        : format.cost(row)}
                    </strong>
                    <small>
                      {metric === "tokens"
                        ? format.cost(row)
                        : t(
                            "{0} tokens",
                            format.compact(totalTokens(row)),
                          )}{" "}
                      · {share}
                    </small>
                  </span>
                  <span className="usage-track" aria-hidden="true">
                    <i
                      style={{ width: `${peak ? (value / peak) * 100 : 0}%` }}
                    />
                  </span>
                </>
              )
              const title = `${label} · ${t("{0} tokens", format.exact(totalTokens(row)))} · ${t("Est. {0}", format.cost(row))}`
              return (
                <li key={key}>
                  {source ? (
                    <button
                      type="button"
                      aria-label={title}
                      title={title}
                      className="usage-ranked-row"
                      onClick={() => onSource(source)}
                    >
                      {content}
                    </button>
                  ) : (
                    <div title={title} className="usage-ranked-row">
                      {content}
                      <span className="sr-only">{title}</span>
                    </div>
                  )}
                </li>
              )
            })}
        </ul>
      )}
    </UsageCard>
  )
}

export function UsageTokenBreakdown({ view }: Readonly<{ view: UsageView }>) {
  const { t, locale } = useTranslation()
  const f = usageFormat(locale)
  const row = view.totals
  return (
    <UsageCard
      title={t("Token breakdown")}
      icon={Layers3}
      size="side"
      help={t(
        "Cache reads and writes are included in input. Estimated cache savings compare the recorded cache cost with regular input pricing.",
      )}
    >
      <dl className="usage-token-list">
        {(
          [
            [
              t("Uncached input"),
              Math.max(
                0,
                row.inputTokens -
                  row.cacheReadInputTokens -
                  row.cacheWriteInputTokens,
              ),
            ],
            [t("Cache read"), row.cacheReadInputTokens],
            [t("Cache write"), row.cacheWriteInputTokens],
            [t("Output"), row.outputTokens],
          ] as const
        ).map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{f.exact(value)}</dd>
          </div>
        ))}
        <div>
          <dt>{t("Est. cache savings")}</dt>
          <dd>
            {row.estimatedCacheSavingsUsd === undefined
              ? "—"
              : f.money(row.estimatedCacheSavingsUsd)}
          </dd>
        </div>
      </dl>
    </UsageCard>
  )
}

export function UsageProjects({
  view,
  generatedAt,
  timeZone,
  selected,
  onSelect,
}: Readonly<{
  view: UsageView
  generatedAt: string
  timeZone: string
  selected: string | undefined
  onSelect: (key: string) => void
}>) {
  const { t, locale } = useTranslation()
  const format = usageFormat(locale)
  return (
    <UsageCard
      title={t("By project")}
      size="side"
      icon={Folder}
      badge={format.exact(view.projects.length)}
      help={t(
        "Projects are ranked by distinct sessions in this period. Select a project to highlight it in the detailed table.",
      )}
    >
      {view.projects.length === 0 ? (
        <p className="usage-muted">{t("No recorded projects.")}</p>
      ) : (
        <ul className="usage-projects">
          {view.projects.slice(0, 6).map((row) => (
            <li key={row.key}>
              <button
                type="button"
                aria-current={row.key === selected || undefined}
                onClick={() => onSelect(row.key)}
                title={[
                  row.path ?? row.name,
                  t("{0} tokens", format.exact(totalTokens(row))),
                  t("Est. {0}", format.cost(row)),
                ].join(" · ")}
              >
                <span>{row.name}</span>
                <b>{t("{0} sessions", format.compact(row.sessions))}</b>
                <time dateTime={row.lastActiveAt}>
                  {format.lastActive(row.lastActiveAt, generatedAt, timeZone)}
                </time>
              </button>
            </li>
          ))}
        </ul>
      )}
    </UsageCard>
  )
}
