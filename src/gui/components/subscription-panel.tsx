import { useId } from "react"
import type {
  ApiRateLimits,
  ApiSubscriptionProvider,
  ApiSubscriptionSummary,
} from "../../protocol/application.ts"
import type { Locale } from "../i18n/locale.ts"
import { type Translate, translators } from "../i18n/messages.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import type { SubscriptionUsageState } from "../store/providers-store.ts"
import {
  useProvidersStore,
  useUiOverlayStore,
} from "../store/renderer-stores.ts"
import {
  formatBucketWindow,
  groupBuckets,
} from "../lib/subscription-usage.ts"
import { Button } from "./ui/button.tsx"
import { AccountFinancials } from "./account-financials.tsx"

export function SubscriptionsSection() {
  const { t } = useTranslation()
  const navigate = useUiOverlayStore((state) => state.setProviderSettingsPage)
  const states = useProvidersStore((state) => state.subscriptionsByProvider)
  const engineStates = useProvidersStore((state) => state.subscriptionsByEngine)
  const error = useProvidersStore((state) => state.subscriptionsError)
  const providerIds = Object.keys(states)
  const engineIds = Object.keys(engineStates)
  return (
    <div className="subscription-list">
      {error ? <p role="alert">{error}</p> : null}
      {!error && providerIds.length === 0 && engineIds.length === 0 ? (
        <div className="subscription-card space-y-3">
          <p className="text-sm text-muted-foreground">
            {t("Add an account to view its balance or subscription limits.")}
          </p>
          <Button onClick={() => navigate({ kind: "catalog" })}>
            {t("Add an account")}
          </Button>
        </div>
      ) : null}
      {providerIds.map((provider) => (
        <ProviderUsageCard
          key={provider}
          provider={provider}
          displayName={
            states[provider]?.subscription?.displayName ?? t("Account usage")
          }
        />
      ))}
      {engineIds.map((engineId) => (
        <EngineUsageCard
          key={`engine:${engineId}`}
          engineId={engineId}
          displayName={
            engineStates[engineId]?.subscription?.displayName ?? engineId
          }
        />
      ))}
    </div>
  )
}

function EngineUsageCard({
  engineId,
  displayName,
}: Readonly<{
  engineId: string
  displayName: string
}>) {
  const state = useProvidersStore(
    (store) => store.subscriptionsByEngine[engineId],
  )
  if (!state) return null
  return (
    <SubscriptionUsageCard
      provider={`engine-${engineId}`}
      displayName={displayName}
      state={state}
    />
  )
}

function ProviderUsageCard({
  provider,
  displayName,
}: Readonly<{
  provider: ApiSubscriptionProvider
  displayName: string
}>) {
  const state = useProvidersStore(
    (store) => store.subscriptionsByProvider[provider],
  )
  if (!state) return null
  return (
    <SubscriptionUsageCard
      provider={provider}
      displayName={displayName}
      state={state}
    />
  )
}

export function SubscriptionUsageCard({
  displayName,
  state,
}: Readonly<{
  provider: string
  displayName: string
  state: SubscriptionUsageState
}>) {
  const { locale, t } = useTranslation()
  const headingId = useId()
  const summary = state.subscription
  const firstLoad = summary === undefined

  return (
    <section
      className="subscription-card"
      aria-labelledby={headingId}
      aria-busy={state.loading}
    >
      <div className="subscription-card-header">
        <div>
          <h3 id={headingId}>{displayName}</h3>
          {summary ? <p>{accountLabel(summary, t)}</p> : null}
        </div>
      </div>

      {firstLoad && state.loading ? (
        <SubscriptionSkeleton />
      ) : summary === undefined ? (
        <p
          className="subscription-note"
          role={state.error ? "alert" : undefined}
        >
          {t(state.error ?? "Usage has not been checked yet.")}
        </p>
      ) : (
        <>
          <ProviderUsage provider={summary} />
          {state.error === undefined ? null : (
            <p className="subscription-card-error" role="alert">
              {t(state.error)} {t("Showing the previous result.")}
            </p>
          )}
          {state.updatedAt === undefined ? null : (
            <p className="subscription-card-updated">
              {t("Updated")} {formatUpdatedAt(state.updatedAt, locale)}
            </p>
          )}
        </>
      )}
    </section>
  )
}

function ProviderUsage({
  provider,
}: Readonly<{ provider: ApiSubscriptionSummary }>) {
  const { t } = useTranslation()
  const connected = provider.availability === "available"
  const usage = provider.usage
  const financials = provider.financials ? (
    <div className="mt-4">
      <AccountFinancials financials={provider.financials} />
    </div>
  ) : null
  if (!connected) {
    return (
      <p className="subscription-note">
        {provider.source === "engine"
          ? t("Sign in to this engine in Settings to check its usage.")
          : t(
              "Sign in or configure this provider to view its subscription status.",
            )}
      </p>
    )
  }
  if (usage.status !== "available") {
    return (
      financials ?? (
        <p className="subscription-note">
          {usage.reason === "temporarily_unavailable"
            ? t("Usage could not be refreshed. Try again in a moment.")
            : provider.source === "engine"
              ? t("This engine doesn’t report subscription usage.")
              : provider.credentialKind === "api_key"
                ? t(
                    "Balance and usage reporting is not supported for this connection.",
                  )
                : t(
                    "This provider does not currently expose subscription limits here.",
                  )}
        </p>
      )
    )
  }
  if (usage.buckets.length === 0) {
    return (
      financials ?? (
        <p className="subscription-note">
          {t("No usage limits were reported.")}
        </p>
      )
    )
  }
  return (
    <>
      {financials}
      <QuotaBucketList buckets={usage.buckets} />
    </>
  )
}

export function QuotaBucketList({
  buckets,
}: Readonly<{
  buckets: Extract<ApiRateLimits, { status: "available" }>["buckets"]
}>) {
  const { t } = useTranslation()
  const groups = groupBuckets(buckets)
  return (
    <div className="subscription-buckets">
      {groups.map((entry, index) => (
        <div
          key={entry.group ?? `group-${index}`}
          className="subscription-bucket-group"
        >
          {entry.group ? (
            <h4 className="subscription-bucket-group-title">{entry.group}</h4>
          ) : null}
          {entry.buckets.map((bucket) => (
            <QuotaMeter
              key={`${bucket.name}-${bucket.resetsAt ?? ""}`}
              bucket={bucket}
              displayName={
                entry.group ? formatBucketWindow(bucket, t) : undefined
              }
            />
          ))}
        </div>
      ))}
    </div>
  )
}

function SubscriptionSkeleton() {
  const { t } = useTranslation()
  return (
    <div className="subscription-skeleton" role="status">
      <span className="sr-only">{t("Loading usage")}</span>
      <span className="subscription-skeleton-label" />
      <span className="subscription-skeleton-progress" />
    </div>
  )
}

function accountLabel(provider: ApiSubscriptionSummary, t: Translate): string {
  if (provider.source === "engine") {
    return provider.plan === undefined
      ? t("External engine")
      : t("{0} plan", formatPlan(provider.plan))
  }
  return provider.plan === undefined
    ? provider.credentialKind === "api_key"
      ? t("API key connection")
      : t("Subscription account")
    : t("{0} plan", formatPlan(provider.plan))
}

export function formatPlan(plan: string): string {
  const known = {
    prolite: "Pro Lite",
    self_serve_business_prolite: "Business Pro Lite",
    self_serve_business_usage_based: "Business Usage Based",
    enterprise_cbp_automation: "Enterprise Automation",
    enterprise_cbp_usage_based: "Enterprise Usage Based",
  } as const
  if (Object.hasOwn(known, plan)) return known[plan as keyof typeof known]
  return plan
    .split(/[_-]/)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(" ")
}

function formatUpdatedAt(timestamp: number, locale: Locale): string {
  return new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
  }).format(timestamp)
}

function validDate(timestamp: number | undefined): Date | undefined {
  if (timestamp === undefined) return
  const date = new Date(timestamp)
  return Number.isFinite(date.getTime()) ? date : undefined
}

function formatResetTime(reset: Date, locale: Locale): string {
  const now = new Date()
  const time = new Intl.DateTimeFormat(locale, {
    hour: "numeric",
    minute: "2-digit",
  }).format(reset)
  if (reset.toDateString() === now.toDateString()) {
    const t = translators[locale]
    return t("today at {0}", time)
  }
  return new Intl.DateTimeFormat(locale, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(reset)
}

export function remainingPercent(usedPercent: number): number {
  return Math.round(Math.min(100, Math.max(0, 100 - usedPercent)))
}

export function QuotaMeter({
  bucket,
  displayName,
}: Readonly<{
  bucket: Extract<ApiRateLimits, { status: "available" }>["buckets"][number]
  displayName?: string | undefined
}>) {
  const { locale, t } = useTranslation()
  const reset = validDate(bucket.resetsAt)
  const remaining = remainingPercent(bucket.usedPercent)
  const nearLimit = bucket.usedPercent >= 90
  const label = t("{0}% remaining", remaining)
  const visibleName = displayName ?? bucket.name
  return (
    <div>
      <div className="subscription-bucket-label">
        <span>{visibleName}</span>
        <strong>
          {label}
          {nearLimit && ` ${t("· Near limit")}`}
        </strong>
      </div>
      <progress
        className="subscription-progress"
        data-near-limit={nearLimit}
        max={100}
        value={remaining}
        aria-label={t("{0}: {1}", bucket.name, label)}
      />
      {reset && (
        <time className="subscription-reset" dateTime={reset.toISOString()}>
          {t("Resets {0}", formatResetTime(reset, locale))}
        </time>
      )}
    </div>
  )
}
