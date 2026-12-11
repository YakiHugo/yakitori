import {
  type CostWindow,
  type CostWindowSummary,
  type SourceUsage,
  hasIncompleteCost,
} from "../../protocol/usage.ts"

// Only the formatted civil date is advanced with UTC arithmetic. Advancing an
// instant by 24 hours would skip or repeat local hours across DST transitions.
export function shiftDate(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`)
  value.setUTCDate(value.getUTCDate() + days)
  return value.toISOString().slice(0, 10)
}

export function localCalendar(timeZone: string) {
  const formatter = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    calendar: "iso8601",
    numberingSystem: "latn",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  })
  return (at: number) => {
    const parts = formatter.formatToParts(at)
    const part = (key: Intl.DateTimeFormatPartTypes) =>
      parts.find((entry) => entry.type === key)?.value
    return {
      date: `${part("year")}-${part("month")}-${part("day")}`,
      hour: Number(part("hour")),
    }
  }
}

export function costWindows(
  today: string,
  days: readonly (SourceUsage & { date: string })[],
): CostWindowSummary {
  const local = new Date(`${today}T00:00:00Z`)
  const dayOfMonth = local.getUTCDate()
  const monthStart = shiftDate(today, 1 - dayOfMonth)
  const weekStart = shiftDate(today, -(local.getUTCDay() + 6) % 7)
  const previousMonthEnd = shiftDate(monthStart, -1)
  const previousMonthStart = `${previousMonthEnd.slice(0, 7)}-01`
  const previousMonthLimit = shiftDate(previousMonthStart, dayOfMonth - 1)
  const windows: Record<CostWindow, readonly [string, string]> = {
    today: [today, today],
    thisWeek: [weekStart, today],
    previousWeek: [shiftDate(weekStart, -7), shiftDate(today, -7)],
    thisMonth: [monthStart, today],
    previousMonth: [
      previousMonthStart,
      previousMonthLimit < previousMonthEnd
        ? previousMonthLimit
        : previousMonthEnd,
    ],
    allTime: ["", today],
  }
  const keys = Object.keys(windows) as CostWindow[]
  const costs = {
    today: 0,
    thisWeek: 0,
    previousWeek: 0,
    thisMonth: 0,
    previousMonth: 0,
    allTime: 0,
  }
  const unpriced = new Set<CostWindow>()
  const active = new Set<string>()
  for (const day of days) {
    active.add(day.date)
    for (const key of keys) {
      const [start, end] = windows[key]
      if (day.date < start || day.date > end) continue
      costs[key] += day.estimatedCostUsd
      if (hasIncompleteCost(day)) unpriced.add(key)
    }
  }
  const daysInMonth = new Date(
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 0),
  ).getUTCDate()
  return {
    todayUsd: costs.today,
    thisWeekUsd: costs.thisWeek,
    previousWeekUsd: costs.previousWeek,
    thisMonthUsd: costs.thisMonth,
    previousMonthUsd: costs.previousMonth,
    allTimeUsd: costs.allTime,
    ...(costs.thisMonth > 0 || (dayOfMonth > 1 && !unpriced.has("thisMonth"))
      ? { projectedMonthUsd: (costs.thisMonth * daysInMonth) / dayOfMonth }
      : {}),
    unpricedWindows: [...unpriced],
    activeDaysAllTime: active.size,
    dayOfMonth,
    daysInMonth,
  }
}
