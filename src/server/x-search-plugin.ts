import { isDeepStrictEqual } from "node:util"
import type { ThreadStore } from "../core/thread-store.ts"
import { defaultXSearchModel } from "../protocol/configuration.ts"
import { LoginRequiredError } from "../runtime/models/login-required.ts"
import { resolveGrokCredentials } from "../runtime/providers/grok-credentials.ts"
import { searchGrokX } from "../runtime/providers/grok-x-search.ts"
import type { ToolRegistry } from "../runtime/tools/registry.ts"
import { createXSearchTool } from "../runtime/tools/x-search.ts"
import { recordAuxiliaryUsage } from "./auxiliary-usage.ts"
import type {
  ConfigurationSnapshot,
  UserConfiguration,
  UserConfigStore,
} from "./user-config.ts"

type SearchAccount = Readonly<{
  provider: string
  model: string
  credentialPath: string
  credentialOwner: string
}>

function searchAccount(config: UserConfiguration): SearchAccount | undefined {
  const search = config.plugins?.xSearch
  if (!search?.enabled || !search.accountId) return
  const account = config.modelProviders?.[search.accountId]
  if (
    account?.authentication !== "grok_cli" ||
    account.enabled === false ||
    !account.credentialPath ||
    !account.credentialOwner
  )
    return
  return {
    provider: search.accountId,
    model: search.model ?? defaultXSearchModel,
    credentialPath: account.credentialPath,
    credentialOwner: account.credentialOwner,
  }
}

async function subscriptionToken(
  account: SearchAccount,
): Promise<string | undefined> {
  try {
    const credentials = await resolveGrokCredentials({
      path: account.credentialPath,
    })
    if (`account:${credentials.userId}` === account.credentialOwner)
      return credentials.accessToken
  } catch (error) {
    if (
      error instanceof LoginRequiredError ||
      (error instanceof Error &&
        "code" in error &&
        typeof error.code === "string" &&
        ["EACCES", "EPERM", "ENOTDIR", "EISDIR", "ELOOP"].includes(error.code))
    )
      return
    throw error
  }
}

// The user grants this optional tool independently of the session's original
// built-in tools. A router already sampling keeps its captured account, but a
// later revocation must still prevent a new outbound request.
export function createXSearchPlugin(options: {
  registry: ToolRegistry
  userConfig: UserConfigStore
  store: ThreadStore
  sessionId: string
}) {
  let mounted: SearchAccount | undefined
  function toolFor(account: SearchAccount) {
    return createXSearchTool({
      async search(input, context) {
        const current = searchAccount(
          await options.userConfig.readConfiguration(),
        )
        const accessToken = isDeepStrictEqual(current, account)
          ? await subscriptionToken(account)
          : undefined
        if (!accessToken)
          return {
            ok: false,
            code: "x_search_unavailable",
            message:
              "X search settings or the Grok login changed. Check the selected subscription in Runtime settings.",
          }
        return searchGrokX({
          input,
          accessToken,
          model: account.model,
          signal: context.signal,
          onUsage: (usage) =>
            recordAuxiliaryUsage(
              options.store,
              options.sessionId,
              "x_search",
              account,
              usage,
            ),
        })
      },
    })
  }

  return {
    async prepare({ configuration, layers }: ConfigurationSnapshot) {
      // A project can override model_providers, but only the user may
      // select the source of subscription credentials for this plugin.
      const config =
        configuration.plugins?.xSearch?.enabled &&
        layers.some(
          (layer) => layer.source === "project" && !layer.disabledReason,
        )
          ? await options.userConfig.readConfiguration()
          : configuration
      const selected = searchAccount(config)
      const account =
        selected && (await subscriptionToken(selected)) ? selected : undefined
      if (isDeepStrictEqual(account, mounted)) return
      options.registry.replaceExternalSource(
        "builtin:x_search",
        account ? [toolFor(account)] : [],
      )
      mounted = account
    },
  }
}
