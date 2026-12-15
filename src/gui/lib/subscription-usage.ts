import type { ApiRateLimitBucket } from "../../protocol/application.ts"
import type { Translate } from "../i18n/messages.ts"

export type UsageTarget =
  | Readonly<{ kind: "account"; id: string }>
  | Readonly<{ kind: "engine"; id: string; model?: string }>

export function usageTargetKey(target: UsageTarget): string {
  return `${target.kind}:${target.id}`
}

export function selectPrimaryBucket(
  buckets: readonly ApiRateLimitBucket[],
  activeModel?: string,
): ApiRateLimitBucket | undefined {
  if (buckets.length === 0) return undefined
  const candidates = selectCandidateBuckets(buckets, activeModel)
  if (candidates.length === 0) return undefined
  return candidates.reduce<ApiRateLimitBucket | undefined>(
    (tightest, bucket) => {
      if (tightest === undefined) return bucket
      if (bucket.usedPercent > tightest.usedPercent) return bucket
      if (
        bucket.usedPercent === tightest.usedPercent &&
        isWeeklyWindow(bucket) &&
        !isWeeklyWindow(tightest)
      )
        return bucket
      return tightest
    },
    undefined,
  )
}

function selectCandidateBuckets(
  buckets: readonly ApiRateLimitBucket[],
  activeModel: string | undefined,
): readonly ApiRateLimitBucket[] {
  const ungrouped = buckets.filter((bucket) => !bucket.group)
  const grouped = buckets.filter((bucket) => Boolean(bucket.group))
  if (grouped.length === 0) return buckets

  // Mixed shape (e.g. Codex primary allowance + additional scoped limits such as Review):
  // prefer the ungrouped primary allowance so unrelated extra pools don't hijack the ring.
  if (ungrouped.length > 0) {
    if (activeModel) {
      const normalized = activeModel.toLowerCase()
      const matchedExtra = grouped.filter((bucket) =>
        bucket.group ? normalized.includes(bucket.group.toLowerCase()) : false,
      )
      if (matchedExtra.length > 0) return matchedExtra
    }
    return ungrouped
  }

  // All buckets belong to named pools (e.g. Antigravity Gemini vs Claude/GPT).
  // When the active model maps to a known family, never borrow another family's percentage.
  if (!activeModel) return buckets
  const normalized = activeModel.toLowerCase()
  if (/gemini|orchestrator/.test(normalized)) {
    return grouped.filter((bucket) =>
      bucket.group ? /gemini/i.test(bucket.group) : false,
    )
  }
  if (/claude|gpt|sonnet|opus|haiku|codex|openai|anthropic/.test(normalized)) {
    return grouped.filter((bucket) =>
      bucket.group ? /claude|gpt/i.test(bucket.group) : false,
    )
  }
  return buckets
}

function isWeeklyWindow(bucket: ApiRateLimitBucket): boolean {
  const source = bucket.window ?? bucket.name
  return /\bweekly\b|7-day/i.test(source)
}

export function rawBucketWindow(bucket: ApiRateLimitBucket): string {
  if (bucket.window?.trim()) return bucket.window.trim()
  const segment = bucket.name.includes("·")
    ? (bucket.name.split("·").at(-1) ?? bucket.name)
    : bucket.name
  const cleaned = segment
    .replace(/\s*limit\s*remaining$/i, "")
    .replace(/\s*limit$/i, "")
    .trim()
  return cleaned || bucket.name
}

export function formatBucketWindow(
  bucket: ApiRateLimitBucket,
  t: Translate,
): string {
  const raw = rawBucketWindow(bucket)
  const normalized = raw.toLowerCase()
  if (normalized === "weekly") return t("Weekly")
  if (normalized === "daily") return t("Daily")
  if (normalized === "monthly") return t("Monthly")
  if (normalized === "5-hour" || normalized === "5h") return t("5-hour")
  if (normalized === "1-hour" || normalized === "1h") return t("1-hour")
  const hours = /^(\d+)-hour$/i.exec(raw)
  if (hours?.[1]) return t("{0}-hour", hours[1])
  const days = /^(\d+)-day$/i.exec(raw)
  if (days?.[1]) return t("{0}-day", days[1])
  const minutes = /^(\d+)-minute$/i.exec(raw)
  if (minutes?.[1]) return t("{0}-minute", minutes[1])
  return raw
}

export type BucketGroup = Readonly<{
  group?: string
  buckets: readonly ApiRateLimitBucket[]
}>

export function groupBuckets(
  buckets: readonly ApiRateLimitBucket[],
): readonly BucketGroup[] {
  if (!buckets.some((bucket) => bucket.group)) {
    return buckets.length > 0 ? [{ buckets }] : []
  }
  const groups: { group?: string; buckets: ApiRateLimitBucket[] }[] = []
  const byName = new Map<
    string,
    { group?: string; buckets: ApiRateLimitBucket[] }
  >()
  for (const bucket of buckets) {
    const key = bucket.group ?? ""
    let entry = byName.get(key)
    if (!entry) {
      entry = bucket.group
        ? { group: bucket.group, buckets: [] }
        : { buckets: [] }
      byName.set(key, entry)
      groups.push(entry)
    }
    entry.buckets.push(bucket)
  }
  return groups
}

// Launching heavyweight external engine CLIs (e.g. `agy`, which unpacks ~1 GB
// per spawn) uses a 5-minute automatic refresh floor; explicit resets still refresh.
export const ENGINE_USAGE_REFRESH_MS = 5 * 60_000
// Grace window after `resetsAt` to absorb local clock skew and upstream rollover delay.
export const BUCKET_RESET_GRACE_MS = 3_000
// Stay well below Chromium's 32-bit signed setTimeout ceiling (~24.85 days) so monthly resets don't overflow.
export const MAX_RESET_TIMER_DELAY_MS = 24 * 60 * 60 * 1_000

export function hasExpiredBucketReset(
  buckets: readonly ApiRateLimitBucket[],
  updatedAt: number | undefined,
  now: number,
): boolean {
  return buckets.some((bucket) => {
    const resetMs = bucket.resetsAt
    return (
      resetMs !== undefined &&
      Number.isFinite(resetMs) &&
      resetMs <= now &&
      (updatedAt === undefined || updatedAt < resetMs)
    )
  })
}

export function nextBucketResetAt(
  buckets: readonly ApiRateLimitBucket[],
  updatedAt: number | undefined,
  options?: Readonly<{
    activeModel?: string | undefined
    includeAllBuckets?: boolean
  }>,
): number | undefined {
  const candidates = options?.includeAllBuckets
    ? buckets
    : selectCandidateBuckets(buckets, options?.activeModel)
  let earliest: number | undefined
  for (const bucket of candidates) {
    if (bucket.usedPercent <= 0) continue
    const resetMs = bucket.resetsAt
    if (resetMs === undefined || !Number.isFinite(resetMs)) continue
    if (updatedAt !== undefined && updatedAt >= resetMs) continue
    if (earliest === undefined || resetMs < earliest) earliest = resetMs
  }
  return earliest
}

export function nextResetTimerDelay(resetAt: number, now: number): number {
  const target = resetAt + BUCKET_RESET_GRACE_MS
  return Math.min(Math.max(0, target - now), MAX_RESET_TIMER_DELAY_MS)
}
