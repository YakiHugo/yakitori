import { CalendarDays, ChartNoAxesColumnIncreasing } from "lucide-react"
import { useLayoutEffect, useRef, useState } from "react"
import { hasIncompleteCost } from "../../../protocol/usage.ts"
import { useTranslation } from "../../i18n/use-translation.ts"
import { usageFormat } from "../../usage-format.ts"
import {
  metricValue,
  totalTokens,
  type UsageDay,
  type UsageMetric,
} from "../../usage-view.ts"
import { UsageCard } from "./usage-card.tsx"
import { navigateChart } from "./usage-chart-navigation.ts"

export function UsageDayChart({
  days,
  metric,
  selectedDate,
  onSelect,
  calendar = false,
  allTime = false,
}: Readonly<{
  days: readonly UsageDay[]
  metric: UsageMetric
  selectedDate?: string | undefined
  onSelect: (date: string) => void
  calendar?: boolean
  allTime?: boolean
}>) {
  const { locale, t } = useTranslation()
  const format = usageFormat(locale)
  const [focused, setFocused] = useState<string>()
  const [hovered, setHovered] = useState<string>()
  const scroller = useRef<HTMLDivElement>(null)
  const selectedBar = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const container = scroller.current
    const bar = selectedBar.current
    if (!selectedDate || !container || !bar) return
    const viewport = container.getBoundingClientRect()
    const target = bar.getBoundingClientRect()
    if (target.left < viewport.left || target.right > viewport.right) {
      // Reveal the bar horizontally while focus stays on the initiating chart.
      container.scrollLeft +=
        target.left - viewport.left - (viewport.width - target.width) / 2
    }
  }, [selectedDate])
  const first = days[0]?.date
  const last = days.at(-1)?.date
  const firstWeekday = first ? new Date(`${first}T00:00:00Z`).getUTCDay() : 0
  const columns = Math.ceil((firstWeekday + days.length) / 7)
  const peak = days.reduce(
    (max, day) => Math.max(max, metricValue(day, metric)),
    0,
  )
  const partial = metric === "cost" && days.some(hasIncompleteCost)
  const peakLabel =
    metric === "cost" ? format.coveredCost(peak, partial) : format.compact(peak)
  const tabStop =
    [focused, selectedDate].find(
      (date) => date && days.some((day) => day.date === date),
    ) ?? last
  const title = calendar ? t("Activity heatmap") : t("Daily activity & cost")
  const label = (day: UsageDay) =>
    [
      format.date(day.date),
      format.count("tokens", totalTokens(day)),
      format.count("turns", day.turns),
      format.estimate(day),
    ].join(" · ")
  const inspected = days.find((day) => day.date === hovered)
  const valueLabel = metric === "cost" ? t("Cost") : t("Tokens")
  // A partial first month needs three week columns to fit its label.
  const months = calendar
    ? days.flatMap((day, i) => {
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
    : []
  return (
    <UsageCard
      title={title}
      icon={calendar ? CalendarDays : ChartNoAxesColumnIncreasing}
      size={calendar ? "full" : "wide"}
      badge={
        calendar
          ? t("366 days")
          : allTime
            ? format.count("recordedDays", days.length)
            : format.count("days", days.length)
      }
      help={t(
        "Select a day to inspect its usage across the dashboard. Calendar cells use local dates. Hatched marks have incomplete pricing.",
      )}
    >
      {!first || !last ? (
        <p className="usage-muted">{t("No recorded usage in this period.")}</p>
      ) : (
        <>
          {!calendar && (
            <div className="usage-plot-label">
              <span>{valueLabel}</span>
              <span>{t("Peak {0}", peakLabel)}</span>
            </div>
          )}
          <div
            ref={calendar ? undefined : scroller}
            className={calendar ? "usage-calendar-scroll" : "usage-bars-scroll"}
          >
            <div
              className={calendar ? "usage-calendar-year" : "usage-trend-area"}
              style={
                calendar
                  ? {
                      gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                    }
                  : { minWidth: `${days.length * 4}px` }
              }
            >
              <fieldset
                aria-label={calendar ? t("Calendar days") : t("Daily bars")}
                className={calendar ? "usage-calendar" : "usage-trend"}
              >
                {days.map((day, index) => {
                  const value = metricValue(day, metric)
                  const fraction = peak === 0 ? 0 : value / peak
                  const description = label(day)
                  return (
                    <button
                      key={day.date}
                      ref={
                        !calendar && selectedDate === day.date
                          ? selectedBar
                          : undefined
                      }
                      type="button"
                      tabIndex={day.date === tabStop ? 0 : -1}
                      data-level={Math.ceil(4 * fraction)}
                      data-partial={
                        (metric === "cost" && hasIncompleteCost(day)) ||
                        undefined
                      }
                      style={
                        calendar
                          ? {
                              gridRow: ((firstWeekday + index) % 7) + 1,
                              gridColumn:
                                Math.floor((firstWeekday + index) / 7) + 1,
                            }
                          : undefined
                      }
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
                      onKeyDown={(event) =>
                        navigateChart(event, index, calendar)
                      }
                      onClick={() => onSelect(day.date)}
                    >
                      {!calendar && (
                        <span style={{ height: `${fraction * 100}%` }} />
                      )}
                    </button>
                  )
                })}
              </fieldset>
              {calendar && (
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
              )}
            </div>
          </div>
          <div className="usage-plot-caption">
            {inspected ? (
              <span>{label(inspected)}</span>
            ) : calendar ? (
              <>
                <span>{t("Local calendar · {0}", valueLabel)}</span>
                <span className="usage-scale-key">
                  {t("Less")}
                  {[0, 1, 2, 3, 4].map((level) => (
                    <i key={level} data-level={level} />
                  ))}
                  {t("More")}
                </span>
              </>
            ) : (
              <>
                <span>{format.shortDay(first)}</span>
                <span>{format.shortDay(last)}</span>
              </>
            )}
          </div>
          {partial && (
            <div className="usage-scale-key usage-muted">
              <i data-partial aria-hidden="true" />
              {t("Hatching indicates incomplete pricing.")}
            </div>
          )}
        </>
      )}
    </UsageCard>
  )
}
