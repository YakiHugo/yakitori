import { describe, expect, it } from "vitest"
import type { ApiRateLimitBucket } from "../../src/protocol/application.ts"
import {
  BUCKET_RESET_GRACE_MS,
  hasExpiredBucketReset,
  MAX_RESET_TIMER_DELAY_MS,
  nextBucketResetAt,
  nextResetTimerDelay,
  selectPrimaryBucket,
} from "../../src/gui/lib/subscription-usage.ts"

const agyBuckets: readonly ApiRateLimitBucket[] = [
  {
    name: "Gemini Models · Weekly",
    usedPercent: 5,
    window: "Weekly",
    group: "Gemini Models",
  },
  {
    name: "Gemini Models · 5-hour",
    usedPercent: 4,
    window: "5-hour",
    group: "Gemini Models",
  },
  {
    name: "Claude and GPT models · Weekly",
    usedPercent: 18,
    window: "Weekly",
    group: "Claude and GPT models",
  },
  {
    name: "Claude and GPT models · 5-hour",
    usedPercent: 0,
    window: "5-hour",
    group: "Claude and GPT models",
  },
]

describe("subscription-usage helpers", () => {
  it("prefers the bucket group matching the active engine model and does not borrow another family's quota", () => {
    expect(selectPrimaryBucket(agyBuckets, "gemini-4-neon")?.name).toBe(
      "Gemini Models · Weekly",
    )
    expect(selectPrimaryBucket(agyBuckets, "claude-opus-5.5")?.name).toBe(
      "Claude and GPT models · Weekly",
    )
    expect(selectPrimaryBucket(agyBuckets)?.name).toBe(
      "Claude and GPT models · Weekly",
    )
    const claudeOnly = agyBuckets.filter(
      (bucket) => bucket.group === "Claude and GPT models",
    )
    expect(selectPrimaryBucket(claudeOnly, "gemini-4-neon")).toBeUndefined()
  })

  it("flags expired resets once after crossing resetsAt without looping when already re-fetched", () => {
    const resetMs = Date.parse("2026-12-14T12:00:00.000Z")
    const buckets: readonly ApiRateLimitBucket[] = [
      { name: "5-hour", usedPercent: 80, resetsAt: resetMs },
    ]
    expect(hasExpiredBucketReset(buckets, resetMs - 60_000, resetMs - 1)).toBe(
      false,
    )
    expect(hasExpiredBucketReset(buckets, resetMs - 60_000, resetMs)).toBe(true)
    expect(
      hasExpiredBucketReset(buckets, resetMs + 1_000, resetMs + 2_000),
    ).toBe(false)
  })

  it("picks the earliest non-full candidate resetsAt and caps monthly timer delays to avoid 32-bit overflow", () => {
    const t0 = Date.parse("2026-12-15T12:00:00.000Z")
    const buckets: readonly ApiRateLimitBucket[] = [
      {
        name: "Gemini Models · 5-hour",
        group: "Gemini Models",
        window: "5-hour",
        usedPercent: 0,
        resetsAt: t0 + 10 * 60_000,
      },
      {
        name: "Gemini Models · Weekly",
        group: "Gemini Models",
        window: "Weekly",
        usedPercent: 28,
        resetsAt: t0 + 3 * 24 * 60 * 60_000,
      },
      {
        name: "Claude and GPT models · 5-hour",
        group: "Claude and GPT models",
        window: "5-hour",
        usedPercent: 40,
        resetsAt: t0 + 30 * 60_000,
      },
    ]

    // Active Gemini model skips the full 5h bucket (0% used) and ignores the Claude pool.
    expect(
      nextBucketResetAt(buckets, t0, { activeModel: "gemini-4-neon" }),
    ).toBe(t0 + 3 * 24 * 60 * 60_000)

    // Popover mode inspects all visible pools and picks the earlier non-full Claude 5h reset.
    expect(nextBucketResetAt(buckets, t0, { includeAllBuckets: true })).toBe(
      t0 + 30 * 60_000,
    )

    // Already refreshed at or after the reset timestamp does not schedule again.
    expect(
      nextBucketResetAt(buckets, t0 + 3 * 24 * 60 * 60_000, {
        activeModel: "gemini-4-neon",
      }),
    ).toBeUndefined()

    // Delay adds the 3s grace buffer and caps 30-day resets well below 32-bit setTimeout overflow.
    expect(nextResetTimerDelay(t0 + 60_000, t0)).toBe(
      60_000 + BUCKET_RESET_GRACE_MS,
    )
    expect(nextResetTimerDelay(t0 + 30 * 24 * 60 * 60_000, t0)).toBe(
      MAX_RESET_TIMER_DELAY_MS,
    )
    expect(nextResetTimerDelay(t0 - 10_000, t0)).toBe(0)
  })
})
