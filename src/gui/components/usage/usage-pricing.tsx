import { CircleAlert, RefreshCw } from "lucide-react"
import { useState } from "react"
import {
  hasIncompleteCost,
  type UsagePricingStatus,
} from "../../../protocol/usage.ts"
import { useTranslation } from "../../i18n/use-translation.ts"
import { getAppRpcClient } from "../../lib/rpc-client.ts"
import {
  useProvidersStore,
  useSessionStore,
} from "../../store/renderer-stores.ts"
import { usageFormat } from "../../usage-format.ts"
import { totalTokens, type UsageView } from "../../usage-view.ts"
import { spinActivityIcon } from "../activity-motion.ts"

export function UsagePricing({
  pricing,
  view,
  timeZone,
}: Readonly<{
  pricing: UsagePricingStatus
  view: UsageView
  timeZone: string
}>) {
  const { t, locale } = useTranslation()
  const f = usageFormat(locale)
  const apiBase = useSessionStore((state) => state.apiBase)
  const loadUsage = useProvidersStore((state) => state.loadUsage)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string>()
  const total = totalTokens(view.totals)
  const incomplete = hasIncompleteCost(view.totals)
  const unpricedTokens = Math.max(0, total - view.totals.pricedTokens)
  const unknown = Array.from(
    new Set(
      view.models
        .filter((row) => row.pricedTokens < totalTokens(row))
        .map((row) => row.model),
    ),
  )

  async function refresh() {
    setError(undefined)
    setRefreshing(true)
    try {
      await getAppRpcClient(apiBase).request("usage/refreshPricing", {})
      if (apiBase === useSessionStore.getState().apiBase) await loadUsage()
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("Could not refresh prices."),
      )
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <footer className="usage-pricing">
      {(incomplete || pricing.stale) && (
        <div className="usage-pricing-warning" role="status">
          <CircleAlert size={15} aria-hidden="true" />
          <div>
            {unpricedTokens > 0 && (
              <p>
                {t(
                  total === 1
                    ? "Partial pricing · {0} of {1} token priced."
                    : "Partial pricing · {0} of {1} tokens priced.",
                  f.compact(view.totals.pricedTokens),
                  f.compact(total),
                )}
                {unknown.length > 0 ? ` (${unknown.join(", ")})` : ""}
              </p>
            )}
            {view.totals.unmeteredTurns ? (
              <p>
                {t(
                  view.totals.unmeteredTurns === 1
                    ? "{0} turn has no reported usage or cost."
                    : "{0} turns have no reported usage or cost.",
                  f.exact(view.totals.unmeteredTurns),
                )}
              </p>
            ) : null}
            {pricing.stale && <p>{t("Pricing may be outdated.")}</p>}
          </div>
        </div>
      )}
      <div className="usage-pricing-row">
        <p className="usage-pricing-meta">
          {t(
            "Estimates based on published API pricing. Actual costs depend on your plan and billing.",
          )}
          {" · "}
          {t("Prices updated {0}", f.date(pricing.updatedAt.slice(0, 10)))}
          {" · "}
          {timeZone}
        </p>
        <button
          type="button"
          className="usage-action"
          disabled={refreshing}
          onClick={() => void refresh()}
        >
          <RefreshCw
            size={13}
            ref={refreshing ? spinActivityIcon : undefined}
            aria-hidden="true"
          />
          {refreshing ? t("Refreshing prices…") : t("Refresh prices")}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </footer>
  )
}
