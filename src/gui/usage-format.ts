import { hasIncompleteCost, type UsageMetrics } from "../protocol/usage.ts"
import type { Locale } from "./i18n/locale.ts"

function createFormat(locale: Locale) {
  const compact = new Intl.NumberFormat(locale, {
    notation: "compact",
    maximumFractionDigits: 1,
  })
  const exact = new Intl.NumberFormat(locale)
  const dollars = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
  })
  const smallDollars = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 8,
  })
  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  })
  const month = new Intl.DateTimeFormat(locale, {
    month: "short",
    timeZone: "UTC",
  })
  const day = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  })
  const relative = new Intl.RelativeTimeFormat(locale, {
    numeric: "auto",
    style: "short",
  })
  function money(usd: number) {
    if (usd > 0 && usd < 0.01)
      return usd < 0.00000001
        ? `<${smallDollars.format(0.00000001)}`
        : smallDollars.format(usd)
    return dollars.format(usd)
  }
  function coveredCost(usd: number, incomplete: boolean) {
    if (incomplete) return usd > 0 ? `≥ ${money(usd)}` : "—"
    return money(usd)
  }
  return {
    compact: compact.format,
    exact: exact.format,
    percent: percent.format,
    money,
    coveredCost,
    cost: (row: UsageMetrics) =>
      coveredCost(row.estimatedCostUsd, hasIncompleteCost(row)),
    shortDay: (date: string) => day.format(new Date(`${date}T00:00:00Z`)),
    month: (date: string) => month.format(new Date(`${date}T00:00:00Z`)),
    lastActive(iso: string, now: string, timeZone: string) {
      const hours = Math.max(
        0,
        Math.floor((Date.parse(now) - Date.parse(iso)) / 3_600_000),
      )
      if (hours < 24) return relative.format(-hours, "hour")
      if (hours < 24 * 7) return relative.format(-Math.floor(hours / 24), "day")
      return new Intl.DateTimeFormat(locale, {
        month: "short",
        day: "numeric",
        timeZone,
      }).format(new Date(iso))
    },
  }
}

const formats = new Map<Locale, ReturnType<typeof createFormat>>()
export function usageFormat(locale: Locale) {
  const existing = formats.get(locale)
  if (existing) return existing
  const format = createFormat(locale)
  formats.set(locale, format)
  return format
}
