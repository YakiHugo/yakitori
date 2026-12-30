import { useId, useMemo, useState } from "react"
import { hasIncompleteCost, type UsageSourceId } from "../../../protocol/usage.ts"
import { useTranslation } from "../../i18n/use-translation.ts"
import { usageFormat } from "../../usage-format.ts"
import {
  metricValue,
  totalTokens,
  type UsageDay,
  type UsageMetric,
  type UsageView,
} from "../../usage-view.ts"
import { navigateChart } from "./usage-chart-navigation.ts"

const VIEW_WIDTH = 660
const VIEW_HEIGHT = 184
const PLOT_TOP = 10
const TICK_COUNT = 3

type Point = Readonly<{ x: number; y: number }>
type CurveSegment = Readonly<{ from: Point; c1: Point; c2: Point; to: Point }>

function monotoneTangents(points: readonly Point[]): readonly number[] {
  const n = points.length
  if (n < 2) return [0]
  const slopes: number[] = []
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = points[i]
    const p1 = points[i + 1]
    if (!p0 || !p1) continue
    const dx = p1.x - p0.x
    slopes.push(dx === 0 ? 0 : (p1.y - p0.y) / dx)
  }
  const tangents = Array.from({ length: n }, () => 0)
  tangents[0] = slopes[0] ?? 0
  tangents[n - 1] = slopes[n - 2] ?? 0
  for (let i = 1; i < n - 1; i += 1) {
    const prev = slopes[i - 1] ?? 0
    const next = slopes[i] ?? 0
    tangents[i] = prev * next <= 0 ? 0 : (prev + next) / 2
  }
  for (let i = 0; i < n - 1; i += 1) {
    const slope = slopes[i] ?? 0
    if (slope === 0) {
      tangents[i] = 0
      tangents[i + 1] = 0
      continue
    }
    const a = (tangents[i] ?? 0) / slope
    const b = (tangents[i + 1] ?? 0) / slope
    const mag = a * a + b * b
    if (mag > 9) {
      const scale = 3 / Math.sqrt(mag)
      tangents[i] = scale * a * slope
      tangents[i + 1] = scale * b * slope
    }
  }
  return tangents
}

function buildCurve(points: readonly Point[]): { line: string; area: string } {
  if (points.length < 2) return { line: "", area: "" }
  const tangents = monotoneTangents(points)
  const segments: CurveSegment[] = []
  for (let i = 0; i < points.length - 1; i += 1) {
    const from = points[i]
    const to = points[i + 1]
    if (!from || !to) continue
    const dx = to.x - from.x
    segments.push({
      from,
      c1: { x: from.x + dx / 3, y: from.y + ((tangents[i] ?? 0) * dx) / 3 },
      c2: { x: to.x - dx / 3, y: to.y - ((tangents[i + 1] ?? 0) * dx) / 3 },
      to,
    })
  }
  const first = segments[0]
  if (!first) return { line: "", area: "" }
  let line = `M${first.from.x.toFixed(2)},${first.from.y.toFixed(2)}`
  for (const seg of segments) {
    line += ` C${seg.c1.x.toFixed(2)},${seg.c1.y.toFixed(2)} ${seg.c2.x.toFixed(2)},${seg.c2.y.toFixed(2)} ${seg.to.x.toFixed(2)},${seg.to.y.toFixed(2)}`
  }
  const last = segments.at(-1)?.to ?? first.to
  const area = `${line} L${last.x.toFixed(2)},${VIEW_HEIGHT} L${first.from.x.toFixed(2)},${VIEW_HEIGHT} Z`
  return { line, area }
}

function niceScale(
  peak: number,
  count: number,
  minStep: number,
): { max: number; ticks: readonly number[] } {
  if (peak <= 0) return { max: 0, ticks: [0] }
  const rawStep = peak / count
  const magnitude = 10 ** Math.floor(Math.log10(rawStep))
  const normalized = rawStep / magnitude
  const step = Math.max(
    (normalized > 5 ? 10 : normalized > 2 ? 5 : normalized > 1 ? 2 : 1) *
      magnitude,
    minStep,
  )
  const max = Math.ceil(peak / step) * step
  const ticks: number[] = []
  for (let value = 0; value <= max + step * 1e-6; value += step) {
    ticks.push(Number(value.toPrecision(10)))
  }
  return { max, ticks }
}

function valueToY(value: number, max: number): number {
  return max <= 0
    ? VIEW_HEIGHT
    : VIEW_HEIGHT - (value / max) * (VIEW_HEIGHT - PLOT_TOP)
}

export function UsageAreaChart({
  view,
  metric,
  selectedDate,
  onSelect,
}: Readonly<{
  view: UsageView
  metric: UsageMetric
  selectedDate?: string | undefined
  onSelect: (date: string) => void
}>) {
  const { locale, t } = useTranslation()
  const f = usageFormat(locale)
  const headingId = useId()
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null)

  const days = view.chartDays
  const sources = useMemo(() => {
    const active = [...view.agents].sort(
      (a, b) => metricValue(b, metric) - metricValue(a, metric),
    )
    if (active.length > 0) return active
    return [] as typeof view.agents
  }, [view.agents, metric])

  const series = useMemo(() => {
    const stepX = days.length > 1 ? VIEW_WIDTH / (days.length - 1) : VIEW_WIDTH / 2
    const rows = sources.map((agent) => {
      const values = days.map((day) => {
        const entry = view.dailyByDateAndSource.get(day.date)?.get(agent.source)
        return entry ? metricValue(entry, metric) : 0
      })
      const peak = values.reduce((max, v) => Math.max(max, v), 0)
      return {
        source: agent.source,
        label: agent.label,
        color: agent.color,
        values,
        peak,
      }
    })
    const seriesPeak = rows.reduce((max, row) => Math.max(max, row.peak), 0)
    const totalPeak = days.reduce(
      (max, day) => Math.max(max, metricValue(day, metric)),
      0,
    )
    const scale = niceScale(
      rows.length > 0 ? seriesPeak : totalPeak,
      TICK_COUNT,
      metric === "tokens" ? 1 : 0.01,
    )
    const paths = rows
      .filter((row) => row.peak > 0)
      .map((row) => {
        const points = row.values.map((val, index) => ({
          x: days.length > 1 ? index * stepX : VIEW_WIDTH / 2,
          y: valueToY(val, scale.max),
        }))
        return { ...row, points, ...buildCurve(points) }
      })
    return { stepX, scale, paths }
  }, [days, sources, view.dailyByDateAndSource, metric])

  const activeIndex = hoverIndex ?? focusedIndex
  const hoveredDay = activeIndex !== null ? days[activeIndex] : undefined
  const selectedIndex = selectedDate
    ? days.findIndex((day) => day.date === selectedDate)
    : -1
  const partial = metric === "cost" && days.some(hasIncompleteCost)

  const formatTick = (value: number) =>
    metric === "tokens"
      ? value === 0
        ? "0"
        : f.compact(value)
      : f.axisMoney(value)

  const formatMetric = (value: number) =>
    metric === "tokens" ? f.compact(value) : f.money(value)

  const dayDescription = (day: UsageDay) =>
    [
      f.date(day.date),
      f.count("tokens", totalTokens(day), "compact"),
      f.count("turns", day.turns),
      f.estimate(day),
    ].join(" · ")

  const first = days[0]?.date
  const mid = days.length >= 3 ? days[Math.floor(days.length / 2)]?.date : undefined
  const last = days.length > 1 ? days.at(-1)?.date : undefined
  const tabStopIndex =
    focusedIndex ?? (selectedIndex >= 0 ? selectedIndex : days.length - 1)

  const markerX = (index: number) =>
    days.length > 1 ? index * series.stepX : VIEW_WIDTH / 2

  const tooltipLeftPercent =
    activeIndex === null || days.length <= 1
      ? 50
      : (activeIndex / (days.length - 1)) * 100

  const tooltipRows: {
    id: UsageSourceId
    label: string
    color: string
    value: string
  }[] =
    hoveredDay && activeIndex !== null
      ? series.paths.map((row) => {
          const entry = view.dailyByDateAndSource
            .get(hoveredDay.date)
            ?.get(row.source)
          const raw = entry ? metricValue(entry, metric) : 0
          return {
            id: row.source,
            label: row.label,
            color: row.color,
            value:
              metric === "cost" && entry && hasIncompleteCost(entry) && raw === 0
                ? "—"
                : formatMetric(raw),
          }
        })
      : []

  return (
    <section className="usage-area-panel" aria-labelledby={headingId}>
      <header className="usage-area-head">
        <h3 id={headingId}>
          {metric === "cost" ? t("Daily cost trend") : t("Daily token trend")}
        </h3>
        <span className="usage-area-hint">
          {partial ? t("Incomplete pricing") : t("Click a day to filter")}
        </span>
      </header>
      {days.length === 0 ? (
        <p className="usage-muted">{t("No recorded usage in this period.")}</p>
      ) : (
        <div className="usage-area-wrap">
          <div className="usage-area-body">
            <div className="usage-y-axis" aria-hidden="true">
              {series.scale.ticks.map((tick) => (
                <span
                  key={tick}
                  style={{
                    top: `${(valueToY(tick, series.scale.max) / VIEW_HEIGHT) * 100}%`,
                  }}
                >
                  {formatTick(tick)}
                </span>
              ))}
            </div>
            <div className="usage-area-plot">
              <svg
                viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                {series.scale.ticks.map((tick) => {
                  const y = valueToY(tick, series.scale.max)
                  return (
                    <line
                      key={tick}
                      x1={0}
                      x2={VIEW_WIDTH}
                      y1={y}
                      y2={y}
                      className="usage-grid-line"
                      vectorEffect="non-scaling-stroke"
                    />
                  )
                })}
                {series.paths.map((row) =>
                  row.area ? (
                    <path
                      key={`area-${row.source}`}
                      d={row.area}
                      fill={row.color}
                      fillOpacity={0.11}
                    />
                  ) : null,
                )}
                {series.paths.map((row) =>
                  row.line ? (
                    <path
                      key={`line-${row.source}`}
                      d={row.line}
                      fill="none"
                      stroke={row.color}
                      strokeWidth={2}
                      vectorEffect="non-scaling-stroke"
                    />
                  ) : null,
                )}
                {selectedIndex >= 0 && (
                  <line
                    x1={markerX(selectedIndex)}
                    x2={markerX(selectedIndex)}
                    y1={PLOT_TOP}
                    y2={VIEW_HEIGHT}
                    className="usage-selected-line"
                    vectorEffect="non-scaling-stroke"
                  />
                )}
                {activeIndex !== null && (
                  <line
                    x1={markerX(activeIndex)}
                    x2={markerX(activeIndex)}
                    y1={PLOT_TOP}
                    y2={VIEW_HEIGHT}
                    className="usage-hover-line"
                    vectorEffect="non-scaling-stroke"
                  />
                )}
              </svg>
              {activeIndex !== null &&
                series.paths.map((row) => {
                  const point = row.points[activeIndex]
                  if (!point) return null
                  return (
                    <span
                      key={`dot-${row.source}`}
                      className="usage-hover-dot"
                      aria-hidden="true"
                      style={{
                        left: `${(point.x / VIEW_WIDTH) * 100}%`,
                        top: `${(point.y / VIEW_HEIGHT) * 100}%`,
                        borderColor: row.color,
                      }}
                    />
                  )
                })}
              <fieldset
                className="usage-area-targets"
                aria-label={t("Daily trend")}
                onMouseLeave={() => setHoverIndex(null)}
              >
                {days.map((day, index) => (
                  <button
                    key={day.date}
                    type="button"
                    tabIndex={index === tabStopIndex ? 0 : -1}
                    aria-label={dayDescription(day)}
                    aria-pressed={selectedDate === day.date}
                    onMouseEnter={() => setHoverIndex(index)}
                    onFocus={() => setFocusedIndex(index)}
                    onBlur={() => setFocusedIndex(null)}
                    onKeyDown={(event) => navigateChart(event, index)}
                    onClick={() => onSelect(day.date)}
                  />
                ))}
              </fieldset>
              {hoveredDay && (
                <div
                  className="usage-area-tooltip"
                  data-align={tooltipLeftPercent > 62 ? "left" : "right"}
                  style={{ left: `${tooltipLeftPercent}%` }}
                >
                  <div className="usage-area-tooltip-date">
                    {f.date(hoveredDay.date)}
                  </div>
                  {tooltipRows.length > 1 &&
                    tooltipRows.map((row) => (
                      <div key={row.id} className="usage-area-tooltip-row">
                        <span className="usage-area-tooltip-name">
                          <i
                            className="usage-dot"
                            style={{ background: row.color }}
                          />
                          {row.label}
                        </span>
                        <span>{row.value}</span>
                      </div>
                    ))}
                  <div className="usage-area-tooltip-total">
                    <span>{t("Total")}</span>
                    <span>
                      {metric === "cost"
                        ? f.cost(hoveredDay)
                        : f.compact(totalTokens(hoveredDay))}
                    </span>
                  </div>
                  <div className="usage-area-tooltip-sub">
                    {metric === "cost"
                      ? `${f.count("tokens", totalTokens(hoveredDay), "compact")} · ${f.count("turns", hoveredDay.turns)}`
                      : `${f.estimate(hoveredDay)} · ${f.count("turns", hoveredDay.turns)}`}
                  </div>
                </div>
              )}
            </div>
          </div>
          <div className="usage-x-axis" aria-hidden="true">
            <span>{first ? f.shortDay(first) : ""}</span>
            {mid && <span>{f.shortDay(mid)}</span>}
            {last && <span>{f.shortDay(last)}</span>}
          </div>
        </div>
      )}
    </section>
  )
}
