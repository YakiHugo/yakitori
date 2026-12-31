import { useId, useState } from "react"
import { hasIncompleteCost } from "../../../protocol/usage.ts"
import { useTranslation } from "../../i18n/use-translation.ts"
import { usageFormat } from "../../usage-format.ts"
import {
  metricValue,
  totalTokens,
  type UsageDay,
  type UsageMetric,
} from "../../usage-view.ts"
import { navigateChart } from "./usage-chart-navigation.ts"

export function UsageDayChart({
  days,
  metric,
  selectedDate,
  onSelect,
}: Readonly<{
  days: readonly UsageDay[]
  metric: UsageMetric
  selectedDate?: string | undefined
  onSelect: (date: string) => void
}>) {
  const { locale, t } = useTranslation()
  const format = usageFormat(locale)
  const headingId = useId()
  const [focused, setFocused] = useState<string>()
  const [hovered, setHovered] = useState<string>()

  const first = days[0]?.date
  const last = days.at(-1)?.date
  const firstWeekday = first ? new Date(`${first}T00:00:00Z`).getUTCDay() : 0
  const columns = Math.ceil((firstWeekday + days.length) / 7)
  const peak = days.reduce(
    (max, day) => Math.max(max, metricValue(day, metric)),
    0,
  )
  const partial = metric === "cost" && days.some(hasIncompleteCost)
  const tabStop =
    [focused, selectedDate].find(
      (date) => date && days.some((day) => day.date === date),
    ) ?? last

  const label = (day: UsageDay) =>
    [
      format.date(day.date),
      format.count("tokens", totalTokens(day), "compact"),
      format.count("turns", day.turns),
      format.estimate(day),
    ].join(" · ")

  const inspected = days.find((day) => day.date === hovered)
  const valueLabel = metric === "cost" ? t("Cost") : t("Tokens")

  // A partial first month needs three week columns to fit its label.
  const months = days.flatMap((day, i) => {
    if (!day.date.endsWith("-01") && i !== 0) return []
    const column = Math.floor((firstWeekday + i) / 7) + 1
    if (
      i === 0 &&
      days
        .slice(1, 21 - firstWeekday)
        .some((next) => next.date.endsWith("-01"))
    )
      return []
    return [{ date: day.date, column }]
  })

  return (
    <section className="usage-pattern-box" aria-labelledby={headingId}>
      <header className="usage-pattern-head">
        <h3 id={headingId}>{t("Annual activity")}</h3>
        <span>
          {t("Last 1 year")} · {valueLabel}
        </span>
      </header>
      {!first || !last ? (
        <p className="usage-muted">{t("No recorded usage in this period.")}</p>
      ) : (
        <>
          <div className="usage-calendar-scroll">
            <div
              className="usage-calendar-year"
              style={{
                gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
              }}
            >
              <fieldset
                aria-label={t("Calendar days")}
                className="usage-calendar"
              >
                {days.map((day, index) => {
                  const value = metricValue(day, metric)
                  const fraction = peak === 0 ? 0 : value / peak
                  const description = label(day)
                  return (
                    <button
                      key={day.date}
                      type="button"
                      tabIndex={day.date === tabStop ? 0 : -1}
                      data-level={Math.ceil(4 * fraction)}
                      data-partial={
                        (metric === "cost" && hasIncompleteCost(day)) ||
                        undefined
                      }
                      style={{
                        gridRow: ((firstWeekday + index) % 7) + 1,
                        gridColumn:
                          Math.floor((firstWeekday + index) / 7) + 1,
                      }}
                      aria-label={description}
                      title={description}
                      aria-pressed={selectedDate === day.date}
                      onFocus={() => {
                        setFocused(day.date)
                        setHovered(day.date)
                      }}
                      onBlur={() => setHovered(undefined)}
                      onMouseEnter={() => setHovered(day.date)}
                      onMouseLeave={() => setHovered(undefined)}
                      onKeyDown={(event) => navigateChart(event, index, true)}
                      onClick={() => onSelect(day.date)}
                    />
                  )
                })}
              </fieldset>
              <div className="usage-calendar-months" aria-hidden="true">
                {months.map(({ date, column }) => (
                  <span
                    key={date}
                    style={{
                      gridColumn: `${column} / span ${Math.min(3, columns - column + 1)}`,
                    }}
                  >
                    {format.month(date)}
                  </span>
                ))}
              </div>
            </div>
          </div>
          <div className="usage-plot-caption">
            {inspected ? (
              <span>{label(inspected)}</span>
            ) : (
              <>
                <span className="usage-muted">
                  {partial ? t("Hatched marks have incomplete pricing.") : t("Click a day to filter")}
                </span>
                <span className="usage-scale-key">
                  {t("Less")}
                  {[0, 1, 2, 3, 4].map((level) => (
                    <i key={level} data-level={level} />
                  ))}
                  {t("More")}
                </span>
              </>
            )}
          </div>
        </>
      )}
    </section>
  )
}
