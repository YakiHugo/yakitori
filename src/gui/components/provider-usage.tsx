import { useEffect, useState } from "react"
import type { ApiConfiguredProvider } from "../../protocol/providers.ts"
import type { UsageRange } from "../../protocol/usage.ts"
import { useNativeUsage } from "../hooks/use-native-usage.ts"
import { translate, useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { providerUsageView } from "../provider-usage-view.ts"
import type { SubscriptionUsageState } from "../store/providers-store.ts"
import { usageFormat } from "../usage-format.ts"
import { ChatGPTUsageLink } from "./chatgpt-usage-link.tsx"
import { ProviderLogo } from "./provider-logo.tsx"
import { SubscriptionUsageCard } from "./subscription-panel.tsx"
import { Select } from "./ui/select.tsx"

export function ProviderUsage({
  apiBase,
  accountId,
  name,
  configuration,
  chatGPT,
}: Readonly<{
  apiBase: string
  accountId: string
  name: string
  configuration?: ApiConfiguredProvider
  chatGPT: boolean
}>) {
  const { t, locale } = useTranslation()
  const format = usageFormat(locale)
  const [subscription, setSubscription] = useState<SubscriptionUsageState>({
    loading: true,
  })
  const [range, setRange] = useState<UsageRange>(30)
  const usage = useNativeUsage(apiBase, range)
  useEffect(() => {
    if (chatGPT) return
    let current = true
    void getAppRpcClient(apiBase)
      .request("subscription/read", { provider: accountId })
      .then(
        (response) => {
          if (current)
            setSubscription({
              loading: false,
              subscription: response.subscription,
              updatedAt: response.fetchedAt,
            })
        },
        () => {
          if (current)
            setSubscription({
              loading: false,
              error: translate(
                "Could not update this account's subscription usage.",
              ),
            })
        },
      )
    return () => {
      current = false
    }
  }, [apiBase, accountId, chatGPT])
  const view = usage?.summary && providerUsageView(usage.summary, accountId)
  const rows =
    view?.rows.map((row) => {
      const provider = configuration
      const model = {
        ...provider?.catalog?.models.find((entry) => entry.id === row.model),
        ...provider?.configuration.models.find(
          (entry) => entry.id === row.model,
        ),
      }
      return {
        ...row,
        sourceName: name,
        preset: provider?.configuration.preset,
        displayName: model.displayName ?? row.model,
      }
    }) ?? []
  return (
    <section aria-label={t("Provider usage")}>
      <div className="provider-usage-toolbar">
        <h3>{t("Usage")}</h3>
        <Select<UsageRange>
          size="sm"
          aria-label={t("Usage period")}
          value={range}
          onValueChange={setRange}
          options={([7, 30, 90, 366, "all"] as const).map((value) => ({
            value,
            label: value === "all" ? t("All time") : t("Last {0} days", value),
          }))}
        />
      </div>
      {view && (
        <p className="provider-field-hint">
          {t("Recorded in Yakitori ·")}{" "}
          {t("{0} tokens", format.compact(view.tokens))} ·{" "}
          {view.incomplete && view.cost === 0
            ? t("Cost unknown")
            : t("Est. {0}", format.coveredCost(view.cost, view.incomplete))}
        </p>
      )}
      {usage?.error ? (
        <p role="alert" className="provider-message">
          {usage.error}
        </p>
      ) : null}
      {!usage ? (
        <p role="status" className="provider-message">
          {t("Loading usage…")}
        </p>
      ) : view && !rows.length ? (
        <p className="provider-message">
          {t("No recorded usage in this period.")}
        </p>
      ) : null}
      {rows.length ? (
        <div className="provider-usage-scroll">
          <table className="provider-usage-table">
            <thead>
              <tr>
                <th>{t("Source / model")}</th>
                <th>{t("Input")}</th>
                <th>{t("Output")}</th>
                <th>{t("Cache read")}</th>
                <th>{t("Turns")}</th>
                <th>{t("Est. cost")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={JSON.stringify([row.provider, row.model])}>
                  <td>
                    <div className="provider-usage-source">
                      <ProviderLogo preset={row.preset} />
                      <span>
                        {row.sourceName}
                        <small>{row.displayName}</small>
                      </span>
                    </div>
                  </td>
                  <td>{format.compact(row.inputTokens)}</td>
                  <td>{format.compact(row.outputTokens)}</td>
                  <td>{format.compact(row.cacheReadInputTokens)}</td>
                  <td>{row.turns}</td>
                  <td>{format.cost(row)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <p className="provider-message provider-field-hint">
        {t(
          "Estimates use current catalog or custom USD rates, not invoices. “—” means pricing is unavailable.",
        )}
      </p>
      <div className="provider-usage-limits">
        <h4>{t("Balance and usage")}</h4>
        {chatGPT ? (
          <ChatGPTUsageLink />
        ) : (
          <SubscriptionUsageCard
            provider={accountId}
            displayName={name}
            state={subscription}
          />
        )}
      </div>
    </section>
  )
}
