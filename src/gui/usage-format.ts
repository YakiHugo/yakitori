import { hasIncompleteCost, type UsageMetrics } from "../protocol/usage.ts"
import type { Locale } from "./i18n/locale.ts"
import { translators } from "./i18n/messages.ts"

const compactTokens = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 0,
})

// Model windows come in decimal (272000) and binary (262144 = 256K) sizes.
// Format binary-round values on a 1024 base so a 256K window reads "256k",
// not the decimal-compact "262k".
export function formatContextTokens(tokens: number): string {
  if (tokens >= 1024 * 1024 && tokens % (1024 * 1024) === 0) {
    return `${tokens / (1024 * 1024)}m`
  }
  if (tokens >= 1024 && tokens % 1024 === 0) {
    return `${tokens / 1024}k`
  }
  return compactTokens.format(tokens).toLowerCase()
}

const counts = {
  sessions: ["{0} session", "{0} sessions"],
  projects: ["{0} project", "{0} projects"],
  activeDays: ["{0} active day", "{0} active days"],
  recordedDays: ["{0} recorded day", "{0} recorded days"],
  days: ["{0} day", "{0} days"],
  messages: ["{0} message", "{0} messages"],
  tokens: ["{0} token", "{0} tokens"],
  turns: ["{0} turn", "{0} turns"],
} as const

function createFormat(locale: Locale) {
  const t = translators[locale]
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
  const date = new Intl.DateTimeFormat(locale, {
    year: "numeric",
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
  function estimate(row: UsageMetrics) {
    const incomplete = hasIncompleteCost(row)
    return incomplete && row.estimatedCostUsd === 0
      ? t("Cost unknown")
      : t("Est. {0}", coveredCost(row.estimatedCostUsd, incomplete))
  }
  return {
    estimate,
    count(
      unit: keyof typeof counts,
      value: number,
      style: "compact" | "exact" = "exact",
    ) {
      return t(
        counts[unit][value === 1 ? 0 : 1],
        (style === "compact" ? compact : exact).format(value),
      )
    },
    compact: compact.format,
    date: (key: string) => date.format(new Date(`${key}T00:00:00Z`)),
    exact: exact.format,
    percent: percent.format,
    money,
    coveredCost,
    cost: (row: UsageMetrics) =>
      coveredCost(row.estimatedCostUsd, hasIncompleteCost(row)),
    shortDay: (date: string) => day.format(new Date(`${date}T00:00:00Z`)),
    month: (date: string) => month.format(new Date(`${date}T00:00:00Z`)),
    lastActive(iso: string, now: string, timeZone: string) {
      const minutes = Math.floor((Date.parse(now) - Date.parse(iso)) / 60_000)
      if (minutes < 1) return t("Just now")
      if (minutes < 60) return relative.format(-minutes, "minute")
      const hours = Math.floor(minutes / 60)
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
