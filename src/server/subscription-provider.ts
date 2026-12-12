import type { ProviderConfiguration } from "../protocol/providers.ts"
import {
  readCodexLogin,
  resolveCodexAccessToken,
  resolveCodexAccountIdentity,
} from "../runtime/providers/codex-credentials.ts"
import {
  codexAccountScope,
  createCodexProvider,
} from "../runtime/providers/codex-provider.ts"
import { resolveGrokModelCredentials } from "../runtime/providers/grok-credentials.ts"
import { createGrokProvider } from "../runtime/providers/grok-provider.ts"
import { discoverCodexModels } from "../runtime/models/model-discovery.ts"
import type { CodexClientVersions } from "../runtime/providers/codex-client-version.ts"
import {
  createModelProvider,
  type ModelProvider,
} from "../runtime/models/model-provider.ts"
import { createFileModelsCacheStore } from "../runtime/models/models-cache-store.ts"
import { createDiscoveringModelsManager } from "../runtime/models/models-manager.ts"
import { resolveProviderBackend } from "../runtime/models/provider-backend.ts"
import { ConfigurationError } from "./config-errors.ts"

// External credentials are a bound source, never a fallback to an environment
// key. Reconnecting is required when that source starts naming another account.
export async function createSubscriptionProvider(
  id: string,
  configuration: ProviderConfiguration,
  cacheDirectory: string,
  versions?: CodexClientVersions,
): Promise<ModelProvider | undefined> {
  const path = configuration.credentialPath
  const owner = configuration.credentialOwner
  if (!path || !owner)
    throw new ConfigurationError(
      "A CLI account needs its credential source and owner.",
    )
  if (configuration.authentication === "grok_cli") {
    try {
      const credentials = await resolveGrokModelCredentials({ path })
      if (credentials.ownerIdentity !== owner) return undefined
    } catch (error) {
      if (
        error instanceof Error &&
        (/^Grok |^The Grok CLI/.test(error.message) ||
          error instanceof SyntaxError)
      )
        return undefined
      throw error
    }
    return createGrokProvider(cacheDirectory, {
      id,
      credentialsPath: path,
      ownerIdentity: owner,
    })
  }
  const login = await readCodexLogin({ path })
  if (
    login?.kind !== "chatgpt" ||
    (await resolveCodexAccountIdentity({ path })) !== owner
  )
    return undefined
  await versions?.initialize()
  const backend = resolveProviderBackend({
    ...configuration,
    service: "codex",
  })
  const catalogScope = JSON.stringify([
    configuration.baseURL,
    configuration.wireApi,
    owner,
  ])
  return createModelProvider({
    info: {
      id,
      serviceId: "codex",
      wireApi: "openai_responses",
      capabilities: backend.capabilities,
    },
    ...(login.accountId === undefined
      ? {}
      : { continuationScope: codexAccountScope(login.accountId) }),
    createTurnStream: () =>
      createCodexProvider({
        credentialsPath: path,
        ownerIdentity: owner,
      }),
    models: createDiscoveringModelsManager({
      provider: id,
      catalogProvider: "codex",
      catalogVersion: backend.id,
      ...(versions ? { clientVersion: versions.current } : {}),
      async identity() {
        const current = await resolveCodexAccountIdentity({ path })
        if (current !== owner)
          throw new ConfigurationError(
            "The Codex account changed. Reconnect it before use.",
          )
        return catalogScope
      },
      async discover(clientVersion) {
        const token = await resolveCodexAccessToken({
          path,
          ownerIdentity: owner,
        })
        if ((await resolveCodexAccountIdentity({ path })) !== owner)
          throw new ConfigurationError(
            "The Codex account changed during model discovery.",
          )
        const models = await discoverCodexModels({
          baseUrl: configuration.baseURL,
          accessToken: token.accessToken,
          ...(clientVersion ? { clientVersion } : {}),
          ...(token.accountId === undefined
            ? {}
            : { accountId: token.accountId }),
        })
        if (!models.length)
          throw new Error("Codex model discovery returned no usable models.")
        return models.map((model) => ({ ...model, provider: id }))
      },
      cacheStore: createFileModelsCacheStore({
        provider: id,
        directory: cacheDirectory,
      }),
    }),
  })
}
