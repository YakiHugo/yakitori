import type { ApiReadSubscriptionResponse } from "../protocol/application.ts"

const DEFAULT_CACHE_TTL_MS = 30_000
const TRANSIENT_ERROR_TTL_MS = 10_000

type CacheEntry = Readonly<{
  response: ApiReadSubscriptionResponse
  expiresAt: number
}>

type InFlightEntry = Readonly<{
  refresh: boolean
  promise: Promise<ApiReadSubscriptionResponse>
}>

// Single-flight deduplication plus short TTL caching keeps proactive UI gauges
// from spawning duplicate CLI probes or spamming upstream billing endpoints.
export class UsageSnapshotCache {
  readonly #entries = new Map<string, CacheEntry>()
  readonly #inFlight = new Map<string, InFlightEntry>()
  readonly #keyGenerations = new Map<string, number>()
  #globalGeneration = 0
  readonly #ttlMs: number
  readonly #errorTtlMs: number
  readonly #now: () => number

  constructor(
    options: Readonly<{
      ttlMs?: number
      errorTtlMs?: number
      now?: () => number
    }> = {},
  ) {
    this.#ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS
    this.#errorTtlMs = options.errorTtlMs ?? TRANSIENT_ERROR_TTL_MS
    this.#now = options.now ?? Date.now
  }

  get(
    key: string,
    load: () => Promise<ApiReadSubscriptionResponse>,
    refresh = false,
  ): Promise<ApiReadSubscriptionResponse> {
    if (!refresh) {
      const cached = this.#entries.get(key)
      if (cached && cached.expiresAt > this.#now())
        return Promise.resolve(cached.response)
    }
    const existing = this.#inFlight.get(key)
    if (existing && (!refresh || existing.refresh)) return existing.promise

    const globalGen = this.#globalGeneration
    // Bump the key generation when a forced refresh supersedes a non-refresh probe
    // so the older in-flight snapshot can never overwrite the fresher result.
    const keyGen = (this.#keyGenerations.get(key) ?? 0) + (existing ? 1 : 0)
    if (existing) this.#keyGenerations.set(key, keyGen)
    const pending = load().then((response) => {
      if (
        this.#globalGeneration === globalGen &&
        (this.#keyGenerations.get(key) ?? 0) === keyGen
      ) {
        const ttl =
          response.subscription.usage.status === "unavailable" &&
          response.subscription.usage.reason === "temporarily_unavailable"
            ? this.#errorTtlMs
            : this.#ttlMs
        this.#entries.set(key, { response, expiresAt: this.#now() + ttl })
      }
      return response
    })
    const entry: InFlightEntry = { refresh, promise: pending }
    const cleanup = () => {
      if (this.#inFlight.get(key) === entry) this.#inFlight.delete(key)
    }
    this.#inFlight.set(key, entry)
    // Attach both handlers so a loader rejection never spawns an unhandled derived rejection.
    pending.then(cleanup, cleanup)
    return pending
  }

  invalidate(key?: string): void {
    if (key === undefined) {
      this.#globalGeneration++
      this.#entries.clear()
      this.#inFlight.clear()
      this.#keyGenerations.clear()
      return
    }
    this.#keyGenerations.set(key, (this.#keyGenerations.get(key) ?? 0) + 1)
    this.#entries.delete(key)
    this.#inFlight.delete(key)
  }
}
