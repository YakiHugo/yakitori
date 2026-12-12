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
import type { UsageWindow } from "../usage-view.ts"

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

type ProvidersData = {
  defaultModel: string | undefined
  defaultProvider: string | undefined
  accounts: ApiProviderSummary[]
  providers: ApiProviderSummary[]
  providersError: string | undefined
  subscriptionsError: string | undefined
  subscriptionsByProvider: Record<
    ApiSubscriptionProvider,
    SubscriptionUsageState
  >
  userPreference: ApiUserModelPreference | undefined
  usage: UsageState
  usageWindow: UsageWindow
}
export type ProvidersStore = ProvidersData & {
  invalidateUsage(): void

  loadProviders(): Promise<void>
  loadSubscriptions(): Promise<void>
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
    subscriptionsByProvider: {},
    subscriptionsError: undefined,
    userPreference: undefined,
    usage: { loading: false },
    usageWindow: { range: 30 },
  }
}
export function createProvidersStore(readApiBase: () => string) {
  return create<ProvidersStore>()((set, get) => {
    const subscriptionReadRevisions: Record<string, number> = {}
    let subscriptionsListRevision = 0
    let providersReadRevision = 0
    let usageReadRevision = 0
    return {
      ...createInitialProvidersState(),
      invalidateUsage() {
        usageReadRevision++
        set((state) => ({ usage: { ...state.usage, loading: false } }))
      },

      loadProviders: async () => {
        const apiBase = readApiBase()
        const revision = ++providersReadRevision
        try {
          const response = await getAppRpcClient(apiBase).request(
            "provider/list",
            {},
          )
          if (revision !== providersReadRevision || apiBase !== readApiBase())
            return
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
        const revisions = Object.fromEntries(
          providers.map((provider) => {
            const revision = (subscriptionReadRevisions[provider] ?? 0) + 1
            subscriptionReadRevisions[provider] = revision
            return [provider, revision]
          }),
        )
        set((state) => ({
          subscriptionsByProvider: Object.fromEntries(
            providers.map((provider) => [
              provider,
              subscriptionUsageLoading(state.subscriptionsByProvider[provider]),
            ]),
          ),
        }))
        await Promise.all(
          providers.map(async (provider) => {
            try {
              const response = await getAppRpcClient(apiBase).request(
                "subscription/read",
                { provider },
              )
              if (
                apiBase !== readApiBase() ||
                listRevision !== subscriptionsListRevision ||
                revisions[provider] !== subscriptionReadRevisions[provider]
              )
                return
              set((state) => ({
                subscriptionsByProvider: {
                  ...state.subscriptionsByProvider,
                  [provider]: {
                    subscription: response.subscription,
                    loading: false,
                    updatedAt: response.fetchedAt,
                  },
                },
              }))
            } catch {
              if (
                apiBase !== readApiBase() ||
                listRevision !== subscriptionsListRevision ||
                revisions[provider] !== subscriptionReadRevisions[provider]
              )
                return
              set((state) => ({
                subscriptionsByProvider: {
                  ...state.subscriptionsByProvider,
                  [provider]: {
                    ...state.subscriptionsByProvider[provider],
                    loading: false,
                    error: "Could not update usage." as const,
                  },
                },
              }))
            }
          }),
        )
      },
      subscriptionsFresh: () => {
        const states = get().subscriptionsByProvider
        return (
          Object.values(states).length > 0 &&
          Object.values(states).every((state) => {
            return (
              (state.subscription !== undefined || state.error !== undefined) &&
              state.updatedAt !== undefined &&
              Date.now() - state.updatedAt < 30_000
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
