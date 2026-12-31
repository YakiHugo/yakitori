import {
  hasIncompleteCost,
  type UsageMetrics,
  type UsageRange,
} from "../protocol/usage.ts"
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

const COMPACT_SUFFIXES = ["K", "M", "B", "T"] as const

// LLM usage across all locales uses international K / M / B / T prefixes so
// token totals align directly with context windows and $/1M API pricing.
export function formatCompactCount(value: number): string {
  if (!Number.isFinite(value)) return "—"
  const roundedInt = Math.round(value)
  if (Math.abs(roundedInt) < 1_000) return String(roundedInt)
  let unit = 0
  while (
    Math.abs(value) / 1e3 ** (unit + 1) >= 999.5 &&
    unit < COMPACT_SUFFIXES.length - 1
  ) {
    unit += 1
  }
  const scaled = Math.abs(value) / 1e3 ** (unit + 1)
  const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2
  const factor = 10 ** (3 * (unit + 1) - digits)
  const rounded = (Math.sign(value) * Math.round(Math.abs(value) / factor)) / 10 ** digits
  const text =
    digits === 0
      ? rounded.toFixed(0)
      : rounded.toFixed(digits).replace(/\.0+$|(\.\d*[1-9])0+$/, "$1")
  return `${text}${COMPACT_SUFFIXES[unit]}`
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
  const exact = new Intl.NumberFormat(locale)
  const dollars = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    currencyDisplay: "narrowSymbol",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
  const wholeDollars = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    currencyDisplay: "narrowSymbol",
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  })
  const smallDollars = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    currencyDisplay: "narrowSymbol",
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  })
  const percentFmt = new Intl.NumberFormat(locale, {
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
    if (usd === 0) return wholeDollars.format(0)
    if (usd > 0 && usd < 0.01) return `<${dollars.format(0.01)}`
    return dollars.format(usd)
  }
  function exactMoney(usd: number) {
    if (usd === 0) return wholeDollars.format(0)
    if (usd > 0 && usd < 0.0001) return `<${smallDollars.format(0.0001)}`
    if (usd > 0 && usd < 0.01) return smallDollars.format(usd)
    return dollars.format(usd)
  }
  function axisMoney(usd: number) {
    if (usd === 0) return wholeDollars.format(0)
    return Number.isInteger(usd) ? wholeDollars.format(usd) : dollars.format(usd)
  }
  function coveredCost(usd: number, incomplete: boolean) {
    if (incomplete) return usd > 0 ? `${money(usd)}+` : "—"
    return money(usd)
  }
  function percent(share: number) {
    const pct = share * 100
    if (pct > 0 && pct < 0.1) return `<${percentFmt.format(0.001)}`
    if (pct < 100 && pct > 99.9) return `>${percentFmt.format(0.999)}`
    return percentFmt.format(share)
  }
  function trendPercent(change: number) {
    const abs = Math.abs(change)
    if (abs > 9.99) return `>${percentFmt.format(9.99)}`
    return percentFmt.format(abs)
  }
  function estimate(row: UsageMetrics) {
    const incomplete = hasIncompleteCost(row)
    return incomplete && row.estimatedCostUsd === 0
      ? t("Cost unknown")
      : t("Est. {0}", coveredCost(row.estimatedCostUsd, incomplete))
  }
  function rangeLabel(range: UsageRange) {
    if (range === "all") return t("All time")
    if (range === 366) return t("Last 1 year")
    return t("Last {0} days", range)
  }
  return {
    estimate,
    rangeLabel,
    count(
      unit: keyof typeof counts,
      value: number,
      style: "compact" | "exact" = "exact",
    ) {
      return t(
        counts[unit][value === 1 ? 0 : 1],
        style === "compact" ? formatCompactCount(value) : exact.format(value),
      )
    },
    compact: formatCompactCount,
    date: (key: string) => date.format(new Date(`${key}T00:00:00Z`)),
    exact: exact.format,
    percent,
    trendPercent,
    money,
    exactMoney,
    axisMoney,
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
