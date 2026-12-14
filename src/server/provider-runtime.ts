import { dirname, join } from "node:path"
import {
  createModelProvider,
  createProviderRegistry,
  type ModelProvider,
  type ProviderRegistry,
  resolveModel,
  type StreamFn,
} from "../runtime/index.ts"
import { providerServices } from "../runtime/models/provider-services.ts"
import { createAccountRuntime } from "./account-runtime.ts"
import { readAccountUsage } from "./account-usage.ts"
import { UsageSnapshotCache } from "./usage-cache.ts"
import {
  type ChatGPTConnections,
  createChatGPTConnections,
} from "./chatgpt-connections.ts"
import {
  ChatGPTModelCatalogError,
  createChatGPTModelConnections,
} from "./chatgpt-model-connections.ts"
import { ConfigurationError } from "./config-errors.ts"
import { resolveYakitoriHome } from "../kernel/env-file.ts"
import { createModelDirectory, type ModelDirectory } from "./model-directory.ts"
import { type AccountModelSource, createModelRouter } from "./model-router.ts"
import {
  type OperationalFailureReporter,
  reportOperationalFailure,
} from "./operational-errors.ts"
import type {
  ApiListProvidersResponse,
  ApiProviderModel,
  ApiProviderSummary,
  ApiReadSubscriptionResponse,
} from "./protocol.ts"
import type { StoredProviderConfiguration } from "./provider-configuration.ts"
import { registerProviderPlugins } from "./provider-plugins.ts"
import { createProviderService } from "./provider-service.ts"
import { createSubscriptionAccountStore } from "./subscription-accounts.ts"
import {
  createSubscriptionConnections,
  type SubscriptionConnections,
} from "./subscription-connections.ts"
import type { UserConfigStore } from "./user-config.ts"
import type { YakitoriApplicationOptions } from "./application-options.ts"
// Sources own cache freshness; this worker revalidates idle connections too.
const MODELS_REFRESH_INTERVAL_MS = 300_000

export async function createProviderRuntime(
  options: YakitoriApplicationOptions,
  userConfig: UserConfigStore,
  userConfiguration: Awaited<ReturnType<UserConfigStore["readConfiguration"]>>,
  reporter: OperationalFailureReporter,
  broadcastNotification: (method: string, params: unknown) => void,
) {
  let providerRegistryForCleanup: ProviderRegistry | undefined
  let providerServiceForCleanup:
    | ReturnType<typeof createProviderService>
    | undefined
  let modelsRefreshTimer: ReturnType<typeof setInterval> | undefined
  let subscriptionConnections: SubscriptionConnections | undefined
  let chatgpt: ChatGPTConnections | undefined
  let providerConfigTimer: ReturnType<typeof setInterval> | undefined
  let providerConfigPending: Promise<void> | undefined

  let modelSettings = userConfiguration.models ?? {}

  function stopTimers() {
    clearInterval(modelsRefreshTimer)
    clearInterval(providerConfigTimer)
  }
  async function closeConnections() {
    await providerConfigPending
    await providerServiceForCleanup?.close()
    await subscriptionConnections?.close()
    await chatgpt?.close()
  }
  try {
    const credentialDirectory = join(
      options.userConfigPath === undefined
        ? resolveYakitoriHome()
        : dirname(options.userConfigPath),
      "provider-keys",
    )
    const subscriptionAccounts = createSubscriptionAccountStore(
      join(credentialDirectory, "..", "subscription-accounts"),
    )
    const usageCache = new UsageSnapshotCache()
    let chatGPTProviders: Readonly<Record<string, ModelProvider>> = {}
    let refreshModelRouting = async () => {}
    let applyChatGPT = () => {}
    const chatGPTConnections = createChatGPTConnections({
      directory: join(credentialDirectory, "..", "chatgpt-connections"),
      ...options.chatgpt,
      async changed() {
        if (!(await refreshChatGPTProviders()))
          broadcastNotification?.("provider/configuration/changed", {})
        await refreshModelRouting()
      },
      reportError(cause) {
        reportOperationalFailure(reporter, {
          component: "provider-configuration",
          operation: "chatgpt-connection",
          cause,
        })
      },
    })
    chatgpt = chatGPTConnections
    const chatGPTModels = createChatGPTModelConnections({
      resolve: (identity) => chatGPTConnections.resolve(identity),
      ...(options.chatgpt?.fetchFn === undefined
        ? {}
        : { fetchFn: options.chatgpt.fetchFn }),
    })
    let chatGPTProjection = ""
    let chatGPTRefreshGeneration = 0
    async function refreshChatGPTProviders() {
      const version = ++chatGPTRefreshGeneration
      const accounts = await chatGPTConnections.available()
      if (version !== chatGPTRefreshGeneration) return false
      const projection = JSON.stringify(accounts)
      if (projection === chatGPTProjection) return false
      chatGPTProjection = projection
      chatGPTProviders = Object.fromEntries(
        accounts.map((account) => [
          account.id,
          chatGPTModels.provider(account.identity, account.id),
        ]),
      )
      applyChatGPT()
      usageCache.invalidate()
      broadcastNotification?.("provider/configuration/changed", {})
      return true
    }
    await refreshChatGPTProviders()
    let providerConfigurations: Readonly<
      Record<string, StoredProviderConfiguration>
    > = userConfiguration.modelProviders ?? {}
    let providerFileConfiguration = JSON.stringify(
      userConfiguration.modelProviders ?? {},
    )
    let configuredProviders: Readonly<Record<string, ModelProvider>> = {}
    let applyConfigured: (
      configured: Readonly<Record<string, ModelProvider>>,
    ) => void | Promise<void> = (
      configured: Readonly<Record<string, ModelProvider>>,
    ) => {
      configuredProviders = configured
    }
    const providerConfiguration = createProviderService({
      userConfig,
      credentialDirectory,
      registry: () => providerRegistryForCleanup,
      modelSettingsChanged(settings) {
        modelSettings = settings
      },
      subscriptions: () => subscriptionConnections,
      changed() {
        broadcastNotification?.("provider/configuration/changed", {})
      },
      async apply(configured, configurations) {
        providerConfigurations = configurations
        await applyConfigured(configured)
        usageCache.invalidate()
        broadcastNotification?.("provider/configuration/changed", {})
      },
    })
    providerServiceForCleanup = providerConfiguration
    await providerConfiguration.reload()
    const providerRegistry = createProviderRegistry(
      {},
      {
        settings: (provider) => modelSettings[provider] ?? {},
        changed() {
          broadcastNotification?.("provider/configuration/changed", {})
        },
      },
    )
    providerRegistryForCleanup = providerRegistry
    await registerProviderPlugins(
      providerRegistry,
      options.providerPlugins ?? [],
    )
    const providerName =
      options.provider ??
      process.env.YAKITORI_PROVIDER ??
      (options.stream ? "faux" : "")
    const provider = {
      ...(await configureProviders({
        provider: providerName,
        model: options.model ?? process.env.YAKITORI_MODEL ?? undefined,
        fauxScenario:
          options.fauxScenario ?? process.env.YAKITORI_FAUX_SCENARIO,
        primaryStream: options.stream,
        injected: options.providerStreams,
      })),
    }
    const accountRuntime = createAccountRuntime(providerRegistry)
    const publishAccounts = (
      owner: string,
      accounts: Readonly<Record<string, ModelProvider | StreamFn>>,
    ) => {
      void accountRuntime.publish(owner, accounts).catch((cause: unknown) =>
        reportOperationalFailure(reporter, {
          component: "account-runtime",
          operation: "retire-account",
          cause,
        }),
      )
    }
    publishAccounts("injected", provider.providers)
    publishAccounts("configured", configuredProviders)
    publishAccounts("chatgpt", chatGPTProviders)
    applyChatGPT = () => publishAccounts("chatgpt", chatGPTProviders)
    const connectSubscription = async (id: "codex" | "grok", text?: string) => {
      const credential = await subscriptionAccounts.importAccount(id, text)
      if (
        Object.values(providerConfigurations).some(
          (config) =>
            config.authentication ===
              (id === "codex" ? "codex_cli" : "grok_cli") &&
            config.credentialPath === credential.credentialPath &&
            config.credentialOwner === credential.credentialOwner,
        )
      )
        return
      await providerConfiguration.write({
        configuration: {
          name: id === "codex" ? "Codex account" : "Grok account",
          authentication: id === "codex" ? "codex_cli" : "grok_cli",
          ...credential,
          preset: id === "codex" ? "codex" : "xai",
          service: id === "codex" ? "codex" : "xai",
          baseURL:
            id === "codex"
              ? "https://chatgpt.com/backend-api/codex"
              : "https://api.x.ai/v1",
          wireApi: "openai_responses",
          models: [],
        },
      })
    }
    subscriptionConnections = createSubscriptionConnections({
      async readAvailability() {
        return {
          codex: Object.entries(providerConfigurations).some(
            ([id, config]) =>
              config.authentication === "codex_cli" &&
              providerRegistry.providers.includes(id),
          ),
          grok: Object.entries(providerConfigurations).some(
            ([id, config]) =>
              config.authentication === "grok_cli" &&
              providerRegistry.providers.includes(id),
          ),
        }
      },
      importAccount: connectSubscription,
      loginCompleted: (id) => connectSubscription(id),
    })
    const checkCodexVersion = () => {
      void providerConfiguration.checkCodexVersion().catch((cause: unknown) =>
        reportOperationalFailure(reporter, {
          component: "models-manager",
          operation: "codex-version-check",
          cause,
        }),
      )
    }
    applyConfigured = async (configured) => {
      configuredProviders = configured
      publishAccounts("configured", configured)
      checkCodexVersion()
      await refreshModelRouting()
    }
    // The configuration file is also a model-editable interface. Observe
    // only provider definitions; unrelated settings do not rebuild transports.
    providerConfigTimer = setInterval(() => {
      if (providerConfigPending) return
      providerConfigPending = userConfig
        .readConfiguration()
        .then(async (configuration) => {
          await refreshChatGPTProviders()
          if (
            JSON.stringify(configuration.models ?? {}) !==
            JSON.stringify(modelSettings)
          ) {
            modelSettings = configuration.models ?? {}
            broadcastNotification?.("provider/configuration/changed", {})
          }
          if (
            JSON.stringify(configuration.modelProviders ?? {}) !==
            providerFileConfiguration
          ) {
            await providerConfiguration.reload()
            providerFileConfiguration = JSON.stringify(
              configuration.modelProviders ?? {},
            )
          }
        })
        .catch((cause: unknown) =>
          reportOperationalFailure(reporter, {
            component: "provider-configuration",
            operation: "observe-file",
            cause,
          }),
        )
        .finally(() => {
          providerConfigPending = undefined
        })
    }, 1_000)
    providerConfigTimer.unref()
    const refreshModelsCatalogs = () => {
      checkCodexVersion()
      for (const name of providerRegistry.providers) {
        void providerRegistry
          .models(name)
          .refresh()
          .catch((cause: unknown) =>
            reportOperationalFailure(reporter, {
              component: "models-manager",
              operation: "background-refresh",
              cause,
            }),
          )
      }
    }
    refreshModelsCatalogs()
    modelsRefreshTimer = setInterval(
      refreshModelsCatalogs,
      MODELS_REFRESH_INTERVAL_MS,
    )
    modelsRefreshTimer.unref()
    // Account catalogs describe concrete targets; the router publishes model
    // identities separately from their credential-owning accounts.
    const modelDirectory =
      options.modelDirectory ?? createModelDirectory(providerRegistry)
    const injectedProviderNames = new Set([
      ...Object.keys(options.providerStreams ?? {}),
      ...(options.stream === undefined && providerName !== "faux"
        ? []
        : [providerName]),
    ])
    const unavailableModelDirectory: ModelDirectory = {
      async listModels() {
        return []
      },
    }
    const modelRouter = createModelRouter({
      registry: providerRegistry,
      async readAccounts() {
        await refreshChatGPTProviders()
        const chatGPTAccounts = (await chatGPTConnections.read()).accounts
        const names = [
          ...new Set([
            ...providerRegistry.providers,
            ...Object.keys(providerConfigurations),
            ...chatGPTAccounts.map((account) => account.providerId),
          ]),
        ]
        return Promise.all(
          names.map(async (name): Promise<AccountModelSource> => {
            const config = providerConfigurations[name]
            const chatGPTAccount = chatGPTAccounts.find(
              (account) => account.providerId === name,
            )
            const preset = providerServices.find(
              (entry) => entry.id === config?.service,
            )
            // A declared vendor service owns model identity independently of
            // endpoint, protocol and account labels. Relays and local servers
            // keep account-local identities unless a model explicitly maps one.
            const modelService =
              preset?.kind === "relay" || preset?.kind === "local"
                ? undefined
                : preset
            const namespace =
              chatGPTAccount || config?.authentication === "codex_cli"
                ? "openai"
                : (modelService?.id ?? name)
            const serviceName =
              chatGPTAccount || config?.authentication === "codex_cli"
                ? "OpenAI"
                : (modelService?.name ?? config?.name ?? name)
            const available = providerRegistry.providers.includes(name)
            const cliSubscription =
              config?.authentication === "grok_cli"
                ? "grok"
                : config?.authentication === "codex_cli"
                  ? "codex"
                  : undefined
            let summary: ApiProviderSummary
            try {
              summary = await providerSummary(
                available ? modelDirectory : unavailableModelDirectory,
                name,
                injectedProviderNames.has(name) && name === provider.provider
                  ? provider.model
                  : undefined,
                {
                  displayName: config?.name ?? chatGPTAccount?.label ?? name,
                  ...(cliSubscription ? { cliSubscription } : {}),
                  ...(chatGPTAccount || cliSubscription
                    ? { credentialKind: "oauth" as const }
                    : config?.authentication === "stored" ||
                        config?.authentication === "environment"
                      ? { credentialKind: "api_key" as const }
                      : {}),
                  availability: available ? "available" : "requires_login",
                },
              )
            } catch (error) {
              if (
                !(
                  error instanceof ChatGPTModelCatalogError ||
                  error instanceof ConfigurationError
                )
              )
                throw error
              summary = {
                name,
                models: [],
                availability: "available",
                catalogError: error.message,
              }
            }
            return {
              accountId: name,
              namespace,
              serviceName,
              ...(config?.titleModel === undefined
                ? {}
                : { titleModel: config.titleModel }),
              summary,
              identities: Object.fromEntries(
                (config?.models ?? []).flatMap((model) =>
                  model.identity ? [[model.id, model.identity]] : [],
                ),
              ),
            }
          }),
        )
      },
    })
    refreshModelRouting = () => modelRouter.refresh()
    await modelRouter.refresh()
    const initialSelection =
      modelRouter.selectionFor(provider.provider, provider.model) ??
      (provider.model
        ? { provider: provider.provider, model: provider.model }
        : undefined) ??
      userConfiguration.preference ??
      modelRouter.list().flatMap((group) =>
        group.models
          .filter((model) => model.visible !== false)
          .map((model) => ({
            provider: group.name,
            model: model.id,
          })),
      )[0]
    if (initialSelection) {
      provider.provider = initialSelection.provider
      provider.model = initialSelection.model
    }
    const providers = async (): Promise<ApiListProvidersResponse> => {
      await modelRouter.refresh()
      const userPreference = await userConfig.read()
      return {
        providers: modelRouter.list(),
        accounts: modelRouter.accounts(),
        defaultProvider: provider.provider,
        defaultModel: provider.model,
        ...(userPreference ? { userPreference } : {}),
      }
    }
    const subscriptionUsage = (
      accountId: string,
      refresh = false,
    ): Promise<ApiReadSubscriptionResponse> => {
      const configuration = Object.hasOwn(providerConfigurations, accountId)
        ? providerConfigurations[accountId]
        : undefined
      if (!configuration) {
        return chatGPTConnections.read().then((state) => {
          const account = state.accounts.find(
            (entry) => entry.providerId === accountId,
          )
          if (!account) throw new ConfigurationError("Account does not exist.")
          return {
            subscription: {
              provider: accountId,
              displayName: account.label,
              availability:
                account.state === "connected" ? "available" : "requires_login",
              credentialKind: "oauth",
              usage: { status: "unavailable", reason: "not_supported" },
              management: "chatgpt",
            },
            fetchedAt: Date.now(),
          }
        })
      }
      return usageCache.get(
        accountId,
        async () => {
          const apiKey = await providerConfiguration.resolveCredential(accountId)
          return readAccountUsage({
            id: accountId,
            configuration,
            connected: providerRegistry.providers.includes(accountId),
            ...(apiKey === undefined ? {} : { apiKey }),
          })
        },
        refresh,
      )
    }
    return {
      providerConfiguration,
      providerRegistry,
      modelRouter,
      provider,
      injectedProviderNames,
      initialSelection,
      providers,
      subscriptionUsage,
      chatGPTConnections,
      stopTimers,
      closeConnections,
    }
  } catch (error) {
    stopTimers()
    const closed = await Promise.allSettled([
      closeConnections(),
      providerRegistryForCleanup?.close(),
    ])
    const failures = closed.flatMap((r) =>
      r.status === "rejected" ? [r.reason] : [],
    )
    if (failures.length)
      throw new AggregateError(
        [error, ...failures],
        "Provider startup and cleanup failed.",
      )
    throw error
  }
}
async function providerSummary(
  directory: ModelDirectory,
  name: string,
  configuredModel: string | undefined,
  state: Pick<
    ApiProviderSummary,
    | "availability"
    | "credentialKind"
    | "cliSubscription"
    | "rateLimits"
    | "displayName"
  > = {},
): Promise<ApiProviderSummary> {
  const models: ApiProviderModel[] = (await directory.listModels(name)).map(
    (entry) => ({
      id: entry.id,
      ...(entry.visible === false ? { visible: false } : {}),
      displayName: entry.displayName,
      instructionProfileId: entry.instructionProfileId as string,
      ...(entry.effectiveContextWindowTokens === undefined
        ? {}
        : { effectiveContextWindowTokens: entry.effectiveContextWindowTokens }),
      ...(entry.effortStyle === undefined
        ? {}
        : { effortStyle: entry.effortStyle }),
      ...(entry.efforts === undefined ? {} : { efforts: entry.efforts }),
      ...(entry.defaultEffort === undefined
        ? {}
        : { defaultEffort: entry.defaultEffort }),
      ...(entry.speeds === undefined ? {} : { speeds: entry.speeds }),
      ...(entry.inputModalities === undefined
        ? {}
        : { inputModalities: entry.inputModalities }),
      ...(entry.imageDetailModes === undefined
        ? {}
        : { imageDetailModes: entry.imageDetailModes }),
    }),
  )
  if (configuredModel === undefined) return { name, models, ...state }
  // The configured default always comes first; one outside the directory is
  // synthesized so the running configuration stays selectable.
  const listed = models.find(
    (entry) => entry.id.toLowerCase() === configuredModel.toLowerCase(),
  )
  const ordered =
    listed === undefined
      ? [
          {
            id: configuredModel,
            displayName: configuredModel,
            instructionProfileId: resolveModel({
              provider: name,
              model: configuredModel,
            }).instructionProfileId,
          },
          ...models,
        ]
      : [listed, ...models.filter((entry) => entry !== listed)]
  return { name, defaultModel: configuredModel, models: ordered, ...state }
}

async function configureProviders(
  input: Readonly<{
    provider: string
    model: string | undefined
    fauxScenario: string | undefined
    primaryStream: StreamFn | undefined
    injected: Readonly<Record<string, StreamFn>> | undefined
  }>,
): Promise<
  Readonly<{
    provider: string
    model: string
    providers: Readonly<Record<string, ModelProvider | StreamFn>>
  }>
> {
  const providers: Record<string, ModelProvider | StreamFn> = {
    ...input.injected,
  }
  const model =
    input.model ??
    (input.provider === "faux"
      ? "scripted"
      : input.primaryStream === undefined
        ? undefined
        : "injected")
  if (input.primaryStream !== undefined) {
    providers[input.provider] = input.primaryStream
    return {
      provider: input.provider,
      model: model ?? "injected",
      providers,
    }
  }
  if (input.provider === "faux") {
    const { createFauxScenarioStream } = await import("./faux-scenarios.ts")
    providers.faux = createModelProvider({
      info: {
        id: "faux",
        wireApi: "faux",
        capabilities: {
          nativePdf: false,
          tools: { supportsCustomTools: true, eagerTools: true },
        },
      },
      stream: createFauxScenarioStream(input.fauxScenario ?? "text"),
    })
    return {
      provider: input.provider,
      model: model ?? "scripted",
      providers,
    }
  }
  return { provider: input.provider, model: model ?? "", providers }
}
