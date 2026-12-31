import { create } from "zustand"
import type {
  ApiProviderSummary,
  ApiReadUsageResponse,
  ApiSubscriptionProvider,
  ApiSubscriptionSummary,
  ApiUserModelPreference,
} from "../../protocol/application.ts"
import type { RpcMethodResponses } from "../../protocol/rpc-methods.ts"
import type { Message } from "../i18n/messages.ts"
import { ApiRequestError, getAppRpcClient } from "../lib/rpc-client.ts"
import { useNoticeStore } from "./notice-store.ts"
import {
  ENGINE_USAGE_REFRESH_MS,
  hasExpiredBucketReset,
  type UsageTarget,
  usageTargetKey,
} from "../lib/subscription-usage.ts"
import type { UsageWindow } from "../usage-view.ts"

const TRANSIENT_ERROR_STALE_MS = 10_000
const SUBSCRIPTIONS_FRESH_MS = 30_000
const RPC_METHOD_NOT_FOUND = -32601

export type SubscriptionUsageState = Readonly<{
  subscription?: ApiSubscriptionSummary
  loading: boolean
  error?: Message
  updatedAt?: number
}>

export type UsageState = Readonly<{
  summary?: ApiReadUsageResponse["usage"]
  window?: UsageWindow
  loading: boolean
  error?: string
}>

function subscriptionUsageLoading(
  state: SubscriptionUsageState = { loading: false },
): SubscriptionUsageState {
  return {
    ...(state.subscription === undefined
      ? {}
      : { subscription: state.subscription }),
    ...(state.updatedAt === undefined ? {} : { updatedAt: state.updatedAt }),
    loading: true,
  }
}

function isTransientUnavailable(
  state: SubscriptionUsageState | undefined,
): boolean {
  return (
    state?.subscription?.usage.status === "unavailable" &&
    state.subscription.usage.reason === "temporarily_unavailable"
  )
}

function hasExpiredReset(
  state: SubscriptionUsageState | undefined,
  now: number,
): boolean {
  if (state?.subscription?.usage.status !== "available") return false
  return hasExpiredBucketReset(
    state.subscription.usage.buckets,
    state.updatedAt,
    now,
  )
}

type SubscriptionTargets = Readonly<{
  providerIds: readonly ApiSubscriptionProvider[]
  engineIds: readonly string[]
}>

type ProvidersData = {
  defaultModel: string | undefined
  defaultProvider: string | undefined
  accounts: ApiProviderSummary[]
  providers: ApiProviderSummary[]
  providersError: string | undefined
  subscriptionsError: string | undefined
  subscriptionTargets: SubscriptionTargets
  usageByTarget: Record<string, SubscriptionUsageState>
  userPreference: ApiUserModelPreference | undefined
  usage: UsageState
  usageWindow: UsageWindow
}
export type ProvidersStore = ProvidersData & {
  invalidateUsage(): void

  loadProviders(): Promise<void>
  loadSubscriptions(): Promise<void>
  readTargetUsage(
    target: UsageTarget,
    options?: Readonly<{
      force?: boolean
      staleMs?: number
      minAttemptIntervalMs?: number
    }>,
  ): Promise<void>
  loadUsage(window?: UsageWindow, refresh?: boolean): Promise<void>
  // False while any provider's quota snapshot is missing or older than 30s.
  subscriptionsFresh(): boolean
}
export function createInitialProvidersState(): ProvidersData {
  return {
    defaultModel: undefined,
    defaultProvider: undefined,
    accounts: [],
    providers: [],
    providersError: undefined,
    subscriptionTargets: { providerIds: [], engineIds: [] },
    usageByTarget: {},
    subscriptionsError: undefined,
    userPreference: undefined,
    usage: { loading: false },
    usageWindow: { range: 30 },
  }
}
export function createProvidersStore(readApiBase: () => string) {
  return create<ProvidersStore>()((set, get) => {
    const targetReadRevisions = new Map<string, number>()
    const lastAttemptAt = new Map<string, number>()
    const inFlightTargetReads = new Map<
      string,
      Readonly<{ force: boolean; promise: Promise<void> }>
    >()
    let cachedApiBase: string | undefined
    let subscriptionsListRevision = 0
    let providersReadRevision = 0
    let usageReadRevision = 0

    const resetForApiBase = (apiBase: string) => {
      if (cachedApiBase === apiBase) return
      cachedApiBase = apiBase
      targetReadRevisions.clear()
      lastAttemptAt.clear()
      inFlightTargetReads.clear()
      set({
        subscriptionTargets: { providerIds: [], engineIds: [] },
        usageByTarget: {},
      })
    }

    const invalidateTarget = (target: UsageTarget) => {
      const key = usageTargetKey(target)
      targetReadRevisions.set(key, (targetReadRevisions.get(key) ?? 0) + 1)
      inFlightTargetReads.delete(key)
      lastAttemptAt.delete(key)
      set((state) => {
        if (!Object.hasOwn(state.usageByTarget, key)) return state
        const next = { ...state.usageByTarget }
        delete next[key]
        return { usageByTarget: next }
      })
    }

    const readTargetUsage: ProvidersStore["readTargetUsage"] = async (
      target,
      options,
    ) => {
      const apiBase = readApiBase()
      resetForApiBase(apiBase)
      const key = usageTargetKey(target)
      const force = options?.force === true
      const now = Date.now()

      if (options?.minAttemptIntervalMs !== undefined) {
        const previousAttempt = lastAttemptAt.get(key)
        if (
          previousAttempt !== undefined &&
          now - previousAttempt < options.minAttemptIntervalMs
        ) {
          return
        }
      }

      const current = get().usageByTarget[key]
      const expiredReset = hasExpiredReset(current, now)
      const refresh = force || expiredReset
      const staleMs = options?.staleMs ?? 60_000
      const effectiveStaleMs = isTransientUnavailable(current)
        ? Math.min(staleMs, TRANSIENT_ERROR_STALE_MS)
        : staleMs
      if (
        !refresh &&
        effectiveStaleMs > 0 &&
        current?.updatedAt !== undefined &&
        now - current.updatedAt < effectiveStaleMs
      ) {
        return
      }

      const existing = inFlightTargetReads.get(key)
      if (existing && (!refresh || existing.force)) return existing.promise

      const revision = (targetReadRevisions.get(key) ?? 0) + 1
      targetReadRevisions.set(key, revision)
      lastAttemptAt.set(key, now)

      set((state) => ({
        usageByTarget: {
          ...state.usageByTarget,
          [key]: subscriptionUsageLoading(state.usageByTarget[key]),
        },
      }))

      const run = async () => {
        try {
          const client = getAppRpcClient(apiBase)
          const response =
            target.kind === "engine"
              ? await client.request("engine/usage", {
                  engineId: target.id,
                  ...(refresh ? { refresh: true } : {}),
                })
              : await client.request("subscription/read", {
                  provider: target.id,
                  ...(refresh ? { refresh: true } : {}),
                })
          if (
            apiBase !== readApiBase() ||
            targetReadRevisions.get(key) !== revision
          )
            return
          const nextState: SubscriptionUsageState = {
            subscription: response.subscription,
            loading: false,
            updatedAt: response.fetchedAt,
          }
          set((state) => ({
            usageByTarget: {
              ...state.usageByTarget,
              [key]: nextState,
            },
          }))
        } catch {
          if (
            apiBase !== readApiBase() ||
            targetReadRevisions.get(key) !== revision
          )
            return
          set((state) => ({
            usageByTarget: {
              ...state.usageByTarget,
              [key]: {
                ...state.usageByTarget[key],
                loading: false,
                error: "Could not update usage." as const,
              },
            },
          }))
        }
      }

      const promise = run()
      const entry = { force: refresh, promise }
      inFlightTargetReads.set(key, entry)
      const cleanup = () => {
        if (inFlightTargetReads.get(key) === entry) {
          inFlightTargetReads.delete(key)
        }
      }
      promise.then(cleanup, cleanup)
      return promise
    }

    return {
      ...createInitialProvidersState(),
      invalidateUsage() {
        usageReadRevision++
        set((state) => ({ usage: { ...state.usage, loading: false } }))
      },

      loadProviders: async () => {
        const apiBase = readApiBase()
        resetForApiBase(apiBase)
        const revision = ++providersReadRevision
        try {
          const response = await getAppRpcClient(apiBase).request(
            "provider/list",
            {},
          )
          if (revision !== providersReadRevision || apiBase !== readApiBase())
            return
          const previousAvailability = new Map(
            get().accounts.map((account) => [
              account.name,
              account.availability,
            ]),
          )
          const nextIds = new Set(
            response.accounts.map((account) => account.name),
          )
          for (const account of response.accounts) {
            if (
              previousAvailability.has(account.name) &&
              previousAvailability.get(account.name) !== account.availability
            ) {
              invalidateTarget({ kind: "account", id: account.name })
            }
          }
          for (const previousId of previousAvailability.keys()) {
            if (!nextIds.has(previousId)) {
              invalidateTarget({ kind: "account", id: previousId })
            }
          }
          useNoticeStore.getState().clearGlobalDismissals("providers:")
          set({
            accounts: [...response.accounts],
            providers: [...response.providers],
            providersError: undefined,
            defaultProvider: response.defaultProvider,
            defaultModel: response.defaultModel,
            userPreference: response.userPreference,
          })
        } catch (error) {
          if (!(error instanceof ApiRequestError)) throw error
          if (revision !== providersReadRevision || apiBase !== readApiBase())
            return
          set({ providersError: error.message })
        }
      },

      loadSubscriptions: async () => {
        const apiBase = readApiBase()
        resetForApiBase(apiBase)
        const listRevision = ++subscriptionsListRevision
        let accounts: RpcMethodResponses["provider/configuration/read"]
        try {
          accounts = await getAppRpcClient(apiBase).request(
            "provider/configuration/read",
            {},
          )
        } catch (error) {
          if (!(error instanceof ApiRequestError)) throw error
          if (
            apiBase === readApiBase() &&
            listRevision === subscriptionsListRevision
          )
            set({ subscriptionsError: error.message })
          return
        }
        if (
          apiBase !== readApiBase() ||
          listRevision !== subscriptionsListRevision
        )
          return
        set({ subscriptionsError: undefined })
        const providers = accounts.providers
          .filter((account) => account.configuration.enabled !== false)
          .map((account) => account.id)

        let engineIds: string[] | undefined
        try {
          const response = await getAppRpcClient(apiBase).request(
            "engine/list",
            {},
          )
          engineIds = response.engines
            .filter(
              (engine) =>
                engine.kind !== "native" &&
                engine.available &&
                !engine.preferredEngineId,
            )
            .map((engine) => engine.id)
        } catch (error) {
          if (
            error instanceof ApiRequestError &&
            error.rpcCode === RPC_METHOD_NOT_FOUND
          ) {
            engineIds = []
          }
          // Transient engine/list errors preserve the previous engine cards.
        }
        if (
          apiBase !== readApiBase() ||
          listRevision !== subscriptionsListRevision
        )
          return

        const resolvedEngineIds =
          engineIds ?? get().subscriptionTargets.engineIds
        const validKeys = new Set([
          ...providers.map((id) => usageTargetKey({ kind: "account", id })),
          ...resolvedEngineIds.map((id) =>
            usageTargetKey({ kind: "engine", id }),
          ),
        ])

        set((state) => {
          const nextUsageByTarget: Record<string, SubscriptionUsageState> =
            engineIds === undefined
              ? { ...state.usageByTarget }
              : Object.fromEntries(
                  Object.entries(state.usageByTarget).filter(([key]) =>
                    validKeys.has(key),
                  ),
                )
          for (const provider of providers) {
            const key = usageTargetKey({ kind: "account", id: provider })
            nextUsageByTarget[key] = subscriptionUsageLoading(
              state.usageByTarget[key],
            )
          }
          for (const engineId of engineIds ?? []) {
            const key = usageTargetKey({ kind: "engine", id: engineId })
            nextUsageByTarget[key] = subscriptionUsageLoading(
              state.usageByTarget[key],
            )
          }
          return {
            subscriptionTargets: {
              providerIds: providers,
              engineIds: resolvedEngineIds,
            },
            usageByTarget: nextUsageByTarget,
          }
        })

        await Promise.all([
          ...providers.map((provider) =>
            readTargetUsage({ kind: "account", id: provider }, { staleMs: 0 }),
          ),
          ...(engineIds ?? []).map((engineId) =>
            readTargetUsage({ kind: "engine", id: engineId }, { staleMs: 0 }),
          ),
        ])
      },
      readTargetUsage,
      subscriptionsFresh: () => {
        const now = Date.now()
        const { subscriptionTargets, usageByTarget } = get()
        const entries: ReadonlyArray<
          readonly [SubscriptionUsageState | undefined, number]
        > = [
          ...subscriptionTargets.providerIds.map(
            (id) =>
              [
                usageByTarget[usageTargetKey({ kind: "account", id })],
                SUBSCRIPTIONS_FRESH_MS,
              ] as const,
          ),
          ...subscriptionTargets.engineIds.map(
            (id) =>
              [
                usageByTarget[usageTargetKey({ kind: "engine", id })],
                ENGINE_USAGE_REFRESH_MS,
              ] as const,
          ),
        ]
        return (
          entries.length > 0 &&
          entries.every(([state, freshMs]) => {
            if (state === undefined) return false
            const threshold = isTransientUnavailable(state)
              ? TRANSIENT_ERROR_STALE_MS
              : freshMs
            return (
              (state.subscription !== undefined || state.error !== undefined) &&
              state.updatedAt !== undefined &&
              !hasExpiredReset(state, now) &&
              now - state.updatedAt < threshold
            )
          })
        )
      },
      loadUsage: async (window = get().usageWindow, refresh = false) => {
        const apiBase = readApiBase()
        const revision = ++usageReadRevision
        set((state) => ({
          usageWindow: window,
          usage: {
            ...(state.usage.summary && { summary: state.usage.summary }),
            ...(state.usage.window && { window: state.usage.window }),
            loading: true,
          },
        }))
        try {
          const response = await getAppRpcClient(apiBase).request(
            "usage/read",
            {
              ...window,
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              ...(refresh ? { refresh: true } : {}),
            },
          )
          if (apiBase !== readApiBase() || revision !== usageReadRevision)
            return
          set({ usage: { summary: response.usage, window, loading: false } })
        } catch (error) {
          if (apiBase !== readApiBase() || revision !== usageReadRevision)
            return
          set((state) => ({
            usage: {
              ...state.usage,
              loading: false,
              error:
                error instanceof Error
                  ? error.message
                  : "Usage could not be loaded.",
            },
          }))
        }
      },
    }
  })
}
