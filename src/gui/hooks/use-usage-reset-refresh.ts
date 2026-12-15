import { useEffect, useRef } from "react"
import type { ApiRateLimitBucket } from "../../protocol/application.ts"
import {
  BUCKET_RESET_GRACE_MS,
  nextBucketResetAt,
  nextResetTimerDelay,
  type UsageTarget,
  usageTargetKey,
} from "../lib/subscription-usage.ts"
import { useProvidersStore } from "../store/renderer-stores.ts"

export function useUsageResetRefresh(
  input: Readonly<{
    enabled: boolean
    target: UsageTarget | undefined
    buckets: readonly ApiRateLimitBucket[]
    updatedAt: number | undefined
    includeAllBuckets?: boolean
  }>,
): void {
  const readTargetUsage = useProvidersStore((state) => state.readTargetUsage)
  const attemptedRef = useRef<Map<string, number>>(new Map())

  const targetKind = input.target?.kind
  const targetId = input.target?.id
  const targetKey = input.target ? usageTargetKey(input.target) : undefined
  const activeModel =
    input.target?.kind === "engine" ? input.target.model : undefined
  const nextResetAt = input.enabled
    ? nextBucketResetAt(input.buckets, input.updatedAt, {
        activeModel,
        ...(input.includeAllBuckets ? { includeAllBuckets: true } : {}),
      })
    : undefined

  useEffect(() => {
    if (!targetKind || !targetId || !targetKey || nextResetAt === undefined)
      return
    if (attemptedRef.current.get(targetKey) === nextResetAt) return

    let timerId: number | undefined
    let cancelled = false

    const schedule = () => {
      if (cancelled) return
      const delay = nextResetTimerDelay(nextResetAt, Date.now())
      timerId = window.setTimeout(() => {
        timerId = undefined
        if (cancelled) return
        if (Date.now() < nextResetAt + BUCKET_RESET_GRACE_MS) {
          schedule()
          return
        }
        if (document.visibilityState === "hidden") return
        attemptedRef.current.set(targetKey, nextResetAt)
        void readTargetUsage({ kind: targetKind, id: targetId }, { force: true })
      }, delay)
    }

    schedule()
    return () => {
      cancelled = true
      if (timerId !== undefined) window.clearTimeout(timerId)
    }
  }, [targetKind, targetId, targetKey, nextResetAt, readTargetUsage])
}
