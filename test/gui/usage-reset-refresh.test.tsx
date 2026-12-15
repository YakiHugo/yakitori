import { cleanup, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiRateLimitBucket } from "../../src/protocol/application.ts"
import { useUsageResetRefresh } from "../../src/gui/hooks/use-usage-reset-refresh.ts"
import {
  BUCKET_RESET_GRACE_MS,
  MAX_RESET_TIMER_DELAY_MS,
  type UsageTarget,
} from "../../src/gui/lib/subscription-usage.ts"
import { useProvidersStore } from "../../src/gui/store/renderer-stores.ts"

function ResetHarness(
  props: Readonly<{
    enabled: boolean
    target: UsageTarget | undefined
    buckets: readonly ApiRateLimitBucket[]
    updatedAt: number | undefined
    includeAllBuckets?: boolean
  }>,
) {
  useUsageResetRefresh(props)
  return null
}

describe("useUsageResetRefresh", () => {
  const originalReadTargetUsage = useProvidersStore.getState().readTargetUsage
  let visibility: DocumentVisibilityState = "visible"

  beforeEach(() => {
    vi.useFakeTimers()
    visibility = "visible"
    vi.spyOn(document, "visibilityState", "get").mockImplementation(
      () => visibility,
    )
  })

  afterEach(() => {
    cleanup()
    useProvidersStore.setState({ readTargetUsage: originalReadTargetUsage })
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it("forces a single refresh after resetsAt plus grace and does not loop if updatedAt stays stale", async () => {
    const readTargetUsage = vi.fn().mockResolvedValue(undefined)
    useProvidersStore.setState({ readTargetUsage })
    const now = Date.parse("2026-12-15T17:59:00.000Z")
    vi.setSystemTime(now)
    const resetsAt = now + 60_000

    render(
      <ResetHarness
        enabled={true}
        target={{ kind: "engine", id: "antigravity", model: "gemini-4-neon" }}
        updatedAt={now}
        buckets={[
          {
            name: "Gemini Models · 5-hour",
            group: "Gemini Models",
            window: "5-hour",
            usedPercent: 100,
            resetsAt,
          },
        ]}
      />,
    )

    await vi.advanceTimersByTimeAsync(60_000 + BUCKET_RESET_GRACE_MS - 1)
    expect(readTargetUsage).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(readTargetUsage).toHaveBeenCalledTimes(1)
    expect(readTargetUsage).toHaveBeenCalledWith(
      { kind: "engine", id: "antigravity" },
      { force: true },
    )

    // Even if the fetch failed and updatedAt did not advance, do not retry in a loop.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(readTargetUsage).toHaveBeenCalledTimes(1)
  })

  it("re-arms across the 24h cap for multi-day resets and skips firing while hidden", async () => {
    const readTargetUsage = vi.fn().mockResolvedValue(undefined)
    useProvidersStore.setState({ readTargetUsage })
    const now = Date.parse("2026-12-15T12:00:00.000Z")
    vi.setSystemTime(now)
    const resetsAt = now + MAX_RESET_TIMER_DELAY_MS + 10_000

    const { rerender } = render(
      <ResetHarness
        enabled={true}
        target={{ kind: "account", id: "codex" }}
        updatedAt={now}
        buckets={[
          { name: "Codex · Weekly limit", usedPercent: 50, resetsAt },
        ]}
      />,
    )

    await vi.advanceTimersByTimeAsync(MAX_RESET_TIMER_DELAY_MS)
    expect(readTargetUsage).not.toHaveBeenCalled()

    visibility = "hidden"
    await vi.advanceTimersByTimeAsync(10_000 + BUCKET_RESET_GRACE_MS)
    expect(readTargetUsage).not.toHaveBeenCalled()

    // A newer future reset while visible still fires once on time.
    visibility = "visible"
    const nextNow = Date.now()
    const nextReset = nextNow + 5_000
    rerender(
      <ResetHarness
        enabled={true}
        target={{ kind: "account", id: "codex" }}
        updatedAt={nextNow}
        buckets={[
          { name: "Codex · 5-hour limit", usedPercent: 80, resetsAt: nextReset },
        ]}
      />,
    )
    await vi.advanceTimersByTimeAsync(5_000 + BUCKET_RESET_GRACE_MS)
    expect(readTargetUsage).toHaveBeenCalledTimes(1)
    expect(readTargetUsage).toHaveBeenCalledWith(
      { kind: "account", id: "codex" },
      { force: true },
    )
  })
})
