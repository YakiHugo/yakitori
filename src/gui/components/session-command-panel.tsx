import { Gauge, Server } from "lucide-react"
import { useEffect, useState } from "react"
import type { ApiSubscriptionProvider } from "../../protocol/application.ts"
import type { RpcMethodResponses } from "../../protocol/rpc-methods.ts"
import { translate, useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useEngineStore } from "../store/engine-store.ts"
import {
  useExecutionView,
  useProvidersStore,
  useSessionStore,
  useUiOverlayStore,
} from "../store/renderer-stores.ts"
import { QuotaMeter } from "./subscription-panel.tsx"
import { mcpStatusLabel, mcpToolCount } from "./mcp-presentation.ts"
import { formatContextTokens } from "../usage-format.ts"
import { AccountFinancials } from "./account-financials.tsx"

type McpServers = RpcMethodResponses["mcp/status"]["servers"]
type Subscription = RpcMethodResponses["subscription/read"]["subscription"]

export function SessionCommandPanel() {
  const panel = useUiOverlayStore((state) => state.commandPanel)
  const nativeSelectedId = useSessionStore((state) => state.selection.sessionId)
  const engineId = useEngineStore((state) => state.engineId)
  const engineSelectedId = useEngineStore((state) => state.sessionId)
  const selectedId = engineId !== undefined ? engineSelectedId : nativeSelectedId
  if (!panel || panel.sessionId !== selectedId) return null
  return (
    <CommandPanel
      key={`${engineId ?? "native"}:${selectedId ?? "draft"}:${panel.kind}`}
      kind={panel.kind}
    />
  )
}

function CommandPanel({ kind }: Readonly<{ kind: "status" | "mcp" }>) {
  const { locale, t } = useTranslation()
  const apiBase = useSessionStore((state) => state.apiBase)
  const session = useSessionStore((state) => state.selectedSession)
  const nativeSelectedId = useSessionStore((state) => state.selection.sessionId)
  const engineId = useEngineStore((state) => state.engineId)
  const engineSelectedId = useEngineStore((state) => state.sessionId)
  const selectedId = engineId !== undefined ? engineSelectedId : nativeSelectedId
  const draftProjectId = useEngineStore((state) => state.draftProjectId)
  const draftRoot = useEngineStore((state) => state.draftCwd)
  const providers = useProvidersStore((state) => state.accounts)
  const close = useUiOverlayStore((state) => state.closeCommandPanel)
  const view = useExecutionView()
  const [servers, setServers] = useState<McpServers>()
  const [subscriptionResult, setSubscriptionResult] =
    useState<
      Readonly<{
        apiBase: string
        provider: ApiSubscriptionProvider
        subscription?: Subscription
        fetchedAt?: number
        error?: string
      }>
    >()
  const [mcpError, setMcpError] = useState<string>()
  const model = view.lastModel ?? session?.currentModel
  const contextTokens = view.contextTokens
  const usageModel =
    contextTokens?.provider !== undefined && contextTokens?.model !== undefined
      ? { provider: contextTokens.provider, model: contextTokens.model }
      : model
  const capacity =
    contextTokens?.capacityTokens ??
    providers
      .find((provider) => provider.name === usageModel?.provider)
      ?.models.find((entry) => entry.id === usageModel?.model)
      ?.effectiveContextWindowTokens
  const activeTokens = contextTokens?.activeContextTokens
  const usedPercent =
    capacity !== undefined && capacity > 0 && activeTokens !== undefined
      ? Math.min(100, Math.round((activeTokens / capacity) * 100))
      : undefined
  const subscriptionProvider =
    view.lastModel?.provider &&
    providers.some((account) => account.name === view.lastModel?.provider)
      ? view.lastModel.provider
      : undefined

  const currentSubscriptionResult =
    subscriptionResult?.apiBase === apiBase &&
    subscriptionResult.provider === subscriptionProvider
      ? subscriptionResult
      : undefined
  const subscription = currentSubscriptionResult?.subscription
  const error = kind === "mcp" ? mcpError : currentSubscriptionResult?.error

  useEffect(() => {
    let current = true
    const client = getAppRpcClient(apiBase)
    if (kind === "mcp") {
      let sequence = 0
      const refresh = () => {
        const request = ++sequence
        void client
          .request(
            "mcp/status",
            selectedId
              ? { sessionId: selectedId }
              : engineId && draftProjectId && draftRoot
                ? { projectId: draftProjectId, root: draftRoot }
                : {},
          )
          .then(
            (response) => {
              if (current && request === sequence) {
                setServers(response.servers)
                setMcpError(undefined)
              }
            },
            (cause: unknown) => {
              if (current && request === sequence)
                setMcpError(
                  cause instanceof Error
                    ? cause.message
                    : translate("Could not load MCP servers."),
                )
            },
          )
      }
      refresh()
      const unsubscribe = client.subscribeToMcpStatusChanges((change) => {
        if (change.sessionId === selectedId || change.sessionId === undefined)
          refresh()
      })
      return () => {
        current = false
        unsubscribe()
      }
    }
    if (!subscriptionProvider) return
    setSubscriptionResult({ apiBase, provider: subscriptionProvider })
    void client
      .request("subscription/read", { provider: subscriptionProvider })
      .then(
        (response) => {
          if (current)
            setSubscriptionResult({
              apiBase,
              provider: subscriptionProvider,
              subscription: response.subscription,
              fetchedAt: response.fetchedAt,
            })
        },
        (cause: unknown) => {
          if (current)
            setSubscriptionResult({
              apiBase,
              provider: subscriptionProvider,
              error:
                cause instanceof Error
                  ? cause.message
                  : translate("Could not load usage limits."),
            })
        },
      )
    return () => {
      current = false
    }
  }, [apiBase, kind, engineId, draftProjectId, draftRoot, selectedId, subscriptionProvider])

  return (
    <section
      aria-label={kind === "mcp" ? t("MCP status") : t("Session status")}
      className="max-h-[min(19rem,35vh)] overflow-y-auto px-4 py-3 text-sm"
    >
      <div className="mb-3 flex items-center justify-between gap-3">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          {kind === "mcp" ? (
            <Server
              aria-hidden="true"
              className="size-4 text-muted-foreground"
            />
          ) : (
            <Gauge
              aria-hidden="true"
              className="size-4 text-muted-foreground"
            />
          )}
          {kind === "mcp" ? t("MCP servers") : t("Status")}
        </h3>
        <button
          type="button"
          onClick={close}
          className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {t("Close")}
        </button>
      </div>
      {error && (
        <p role="alert" className="mb-3 text-destructive">
          {error}
        </p>
      )}
      {kind === "mcp" ? (
        servers === undefined ? (
          error ? null : (
            <p role="status" className="text-muted-foreground">
              {t("Loading MCP servers…")}
            </p>
          )
        ) : servers.length === 0 ? (
          <p className="text-muted-foreground">
            {t("No MCP servers configured.")}
          </p>
        ) : (
          <ul className="space-y-3">
            {servers.map((server) => (
              <li key={server.name}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="break-all font-mono text-xs font-medium">
                    {server.name}
                  </span>
                  <span className="rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                    {mcpStatusLabel(server, t)}
                  </span>
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {server.transport === "http" ? "HTTP" : t("Local process")}
                  {server.catalog && ` · ${mcpToolCount(server.toolCount, t)}`}
                  {server.authenticated ? ` ${t("· Signed in")}` : ""}
                  {server.loginState === "pending"
                    ? ` ${t("· Sign-in pending")}`
                    : ""}
                </p>
                {server.error && (
                  <p className="mt-1 text-xs text-destructive">
                    {server.error}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )
      ) : (
        <div className="space-y-3">
          <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-2">
            <dt className="text-muted-foreground">{t("Conversation")}</dt>
            <dd className="min-w-0 break-all font-mono text-xs">
              {session?.id ?? t("No conversation selected")}
            </dd>
            <dt className="text-muted-foreground">{t("Context")}</dt>
            <dd>
              {activeTokens === undefined ? (
                <span className="text-muted-foreground">
                  {t("No usage yet")}
                </span>
              ) : (
                <div className="flex items-baseline justify-between gap-2 font-mono text-xs tabular-nums">
                  <span>
                    {formatContextTokens(activeTokens)}
                    {capacity !== undefined ? (
                      <span className="text-muted-foreground">
                        {" / "}
                        {formatContextTokens(capacity)}
                      </span>
                    ) : null}
                  </span>
                  {usedPercent !== undefined ? (
                    <span className="text-muted-foreground">
                      {usedPercent}%
                    </span>
                  ) : null}
                </div>
              )}
              {usedPercent !== undefined && (
                <span
                  aria-hidden="true"
                  className="mt-2 block h-1.5 overflow-hidden rounded-full bg-muted"
                >
                  <span
                    className="block h-full rounded-full bg-primary"
                    style={{ width: `${usedPercent}%` }}
                  />
                </span>
              )}
            </dd>
          </dl>
          <div className="pt-1">
            <h4 className="mb-2 text-xs font-medium text-muted-foreground">
              {subscriptionProvider
                ? subscription?.financials
                  ? t("{0} balance and usage", subscription.displayName)
                  : t("{0} usage limits", subscriptionProvider)
                : t("Usage limits")}
            </h4>
            {subscription?.financials ? (
              <AccountFinancials financials={subscription.financials} />
            ) : null}
            {subscriptionProvider === undefined ? (
              <p className="text-xs text-muted-foreground">
                {t("This provider does not report subscription limits here.")}
              </p>
            ) : subscription === undefined ? (
              <p role="status" className="text-xs text-muted-foreground">
                {error
                  ? t("Usage limits unavailable.")
                  : t("Loading usage limits…")}
              </p>
            ) : subscription.usage.status !== "available" ? (
              subscription.financials ? null : (
                <p className="text-xs text-muted-foreground">
                  {t("Usage limits unavailable for this connection.")}
                </p>
              )
            ) : subscription.usage.buckets.length === 0 ? (
              subscription.financials ? null : (
                <p className="text-xs text-muted-foreground">
                  {t("No usage limits reported.")}
                </p>
              )
            ) : (
              <ul className="space-y-3">
                {subscription.usage.buckets.map((bucket) => (
                  <li key={`${bucket.name}-${bucket.resetsAt ?? ""}`}>
                    <QuotaMeter bucket={bucket} />
                  </li>
                ))}
              </ul>
            )}
            {subscription?.financials &&
            currentSubscriptionResult?.fetchedAt !== undefined ? (
              <p className="mt-2 text-xs text-muted-foreground">
                {t("Updated")}{" "}
                <time
                  dateTime={new Date(
                    currentSubscriptionResult.fetchedAt,
                  ).toISOString()}
                >
                  {new Date(
                    currentSubscriptionResult.fetchedAt,
                  ).toLocaleTimeString(locale, {
                    hour: "numeric",
                    minute: "2-digit",
                  })}
                </time>
              </p>
            ) : null}
          </div>
        </div>
      )}
    </section>
  )
}
