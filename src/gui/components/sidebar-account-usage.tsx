import { ArrowUpRight, ChevronDown, KeyRound } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import { useNativeUsage } from "../hooks/use-native-usage.ts"
import { useUsageResetRefresh } from "../hooks/use-usage-reset-refresh.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import {
  ENGINE_USAGE_REFRESH_MS,
  formatBucketWindow,
  selectPrimaryBucket,
  type UsageTarget,
  usageTargetKey,
} from "../lib/subscription-usage.ts"
import { useEngineStore } from "../store/engine-store.ts"
import {
  useProvidersStore,
  useSessionStore,
  useUiOverlayStore,
} from "../store/renderer-stores.ts"
import { AccountFinancials } from "./account-financials.tsx"
import { spinActivityIcon } from "./activity-motion.ts"
import { ChatGPTUsageLink } from "./chatgpt-usage-link.tsx"
import {
  formatPlan,
  QuotaBucketList,
  remainingPercent,
  SubscriptionSkeleton,
} from "./subscription-panel.tsx"
import { Badge } from "./ui/badge.tsx"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "./ui/tooltip.tsx"
import "./sidebar-account-usage.css"

const POPOVER_STALE_MS = 30_000

export function SidebarAccountUsage({
  target,
  placement = "sidebar",
}: Readonly<{
  target: UsageTarget | undefined
  placement?: "sidebar" | "titlebar"
}>) {
  const apiBase = useSessionStore((state) => state.apiBase)
  return (
    <TooltipProvider>
      <AccountUsagePopover
        key={apiBase}
        apiBase={apiBase}
        target={target}
        placement={placement}
      />
    </TooltipProvider>
  )
}

function AccountUsagePopover({
  apiBase,
  target,
  placement,
}: Readonly<{
  apiBase: string
  target: UsageTarget | undefined
  placement: "sidebar" | "titlebar"
}>) {
  const { t } = useTranslation()
  const accounts = useProvidersStore((state) => state.accounts)
  const usageByTarget = useProvidersStore((state) => state.usageByTarget)
  const readTargetUsage = useProvidersStore((state) => state.readTargetUsage)
  const engines = useEngineStore((state) => state.engines)
  const openSettings = useUiOverlayStore((state) => state.openSettings)
  const [open, setOpen] = useState(false)
  const [tooltip, setTooltip] = useState(false)
  const [showChoices, setShowChoices] = useState(false)
  const [viewedTarget, setViewedTarget] = useState<UsageTarget>()
  const recentAccountIds = useNativeUsage(
    apiBase,
    open && showChoices ? "all" : undefined,
  )?.summary?.recentAccountIds
  const panel = useRef<HTMLDivElement>(null)
  const id = useId()

  const externalEngines = engines.filter(
    (engine) =>
      engine.kind !== "native" && engine.available && !engine.preferredEngineId,
  )

  const currentTarget = resolveExistingTarget(target, accounts, externalEngines)
  const activeViewed =
    resolveExistingTarget(viewedTarget, accounts, externalEngines) ??
    currentTarget

  const currentKey = currentTarget ? usageTargetKey(currentTarget) : undefined
  const viewedKey = activeViewed ? usageTargetKey(activeViewed) : undefined

  const viewedKind = activeViewed?.kind
  const viewedId = activeViewed?.id

  // Opening the popover or switching accounts/engines fetches if missing/stale.
  useEffect(() => {
    if (!open || !viewedKind || !viewedId) return
    void readTargetUsage(
      { kind: viewedKind, id: viewedId },
      {
        staleMs:
          viewedKind === "engine" ? ENGINE_USAGE_REFRESH_MS : POPOVER_STALE_MS,
      },
    )
  }, [open, viewedKind, viewedId, readTargetUsage])

  const currentState = currentKey ? usageByTarget[currentKey] : undefined
  const currentSubscription = currentState?.subscription
  const currentBuckets =
    currentSubscription?.usage.status === "available"
      ? currentSubscription.usage.buckets
      : []
  const currentModel =
    currentTarget?.kind === "engine" ? currentTarget.model : undefined
  const currentPrimary = selectPrimaryBucket(currentBuckets, currentModel)
  const currentAccount =
    currentTarget?.kind === "account"
      ? accounts.find((account) => account.name === currentTarget.id)
      : undefined
  const currentEngine =
    currentTarget?.kind === "engine"
      ? externalEngines.find((engine) => engine.id === currentTarget.id)
      : undefined
  const currentRequiresLogin =
    currentAccount?.availability === "requires_login" ||
    currentEngine?.requiresSignIn === true ||
    currentSubscription?.availability === "requires_login"
  const currentRemaining =
    currentRequiresLogin || currentPrimary === undefined
      ? undefined
      : remainingPercent(currentPrimary.usedPercent)
  const currentLabel = targetDisplayName(
    currentTarget,
    accounts,
    externalEngines,
  )

  const viewedState = viewedKey ? usageByTarget[viewedKey] : undefined
  const viewedSubscription = viewedState?.subscription
  const viewedBuckets =
    viewedSubscription?.usage.status === "available"
      ? viewedSubscription.usage.buckets
      : []
  const viewedAccount =
    activeViewed?.kind === "account"
      ? accounts.find((account) => account.name === activeViewed.id)
      : undefined
  const viewedEngine =
    activeViewed?.kind === "engine"
      ? externalEngines.find((engine) => engine.id === activeViewed.id)
      : undefined
  const viewedLabel = targetDisplayName(activeViewed, accounts, externalEngines)
  const viewingCurrent =
    activeViewed !== undefined &&
    currentTarget !== undefined &&
    activeViewed.kind === currentTarget.kind &&
    activeViewed.id === currentTarget.id

  const ringState = currentRequiresLogin
    ? "requires_login"
    : currentRemaining !== undefined
      ? "available"
      : currentState?.loading && currentSubscription === undefined
        ? "loading"
        : currentTarget === undefined
          ? "empty"
          : "unavailable"

  const ringLevel =
    currentRemaining === undefined
      ? undefined
      : currentRemaining <= 10
        ? "critical"
        : currentRemaining <= 20
          ? "low"
          : "normal"

  const tooltipText = currentRequiresLogin
    ? `${currentLabel ?? t("Account usage")} · ${t("Sign-in required")}`
    : currentPrimary !== undefined && currentRemaining !== undefined
      ? t(
          "{0} · {1}% left",
          formatBucketWindow(currentPrimary, t),
          currentRemaining,
        )
      : ringState === "loading"
        ? `${currentLabel ?? t("Account usage")} · ${t("Checking usage…")}`
        : (currentLabel ?? t("Account usage"))

  const triggerAriaLabel =
    !currentRequiresLogin &&
    currentPrimary !== undefined &&
    currentRemaining !== undefined
      ? `${t("Account usage")}: ${currentLabel ? `${currentLabel} · ` : ""}${tooltipText}`
      : t("Account usage")

  const hasOtherChoices =
    accounts.some(
      (account) =>
        !(currentTarget?.kind === "account" && currentTarget.id === account.name),
    ) ||
    externalEngines.some(
      (engine) =>
        !(currentTarget?.kind === "engine" && currentTarget.id === engine.id),
    )

  const recentRanks = new Map(
    recentAccountIds?.map((accountId, index) => [accountId, index]),
  )
  const accountChoices = showChoices
    ? accounts.toSorted(
        (a, b) =>
          Number(
            currentTarget?.kind === "account" && b.name === currentTarget.id,
          ) -
            Number(
              currentTarget?.kind === "account" && a.name === currentTarget.id,
            ) ||
          (recentRanks.get(a.name) ?? Infinity) -
            (recentRanks.get(b.name) ?? Infinity) ||
          (a.displayName ?? a.name).localeCompare(b.displayName ?? b.name),
      )
    : []
  const engineChoices = showChoices
    ? externalEngines.toSorted(
        (a, b) =>
          Number(
            currentTarget?.kind === "engine" && b.id === currentTarget.id,
          ) -
            Number(
              currentTarget?.kind === "engine" && a.id === currentTarget.id,
            ) || a.label.localeCompare(b.label),
      )
    : []

  const viewedRequiresLogin =
    viewedAccount?.availability === "requires_login" ||
    viewedEngine?.requiresSignIn === true ||
    viewedSubscription?.availability === "requires_login"

  useUsageResetRefresh({
    enabled: open && !viewedRequiresLogin,
    target: activeViewed,
    buckets: viewedBuckets,
    updatedAt: viewedState?.updatedAt,
    includeAllBuckets: true,
  })

  return (
    <>
      <Tooltip open={!open && tooltip} onOpenChange={setTooltip}>
        <TooltipTrigger asChild>
          <button
            type="button"
            className="sidebar-icon account-usage-trigger"
            aria-label={triggerAriaLabel}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={id}
            popoverTarget={id}
            data-state={ringState}
            data-level={ringLevel}
            data-remaining={currentRemaining}
          >
            <SubscriptionQuotaRing
              remaining={currentRemaining}
              state={ringState}
              level={ringLevel}
            />
          </button>
        </TooltipTrigger>
        <TooltipContent
          side={placement === "titlebar" ? "bottom" : "right"}
          sideOffset={8}
          collisionPadding={8}
          showArrow={false}
          className="account-usage-tooltip"
        >
          {tooltipText}
        </TooltipContent>
      </Tooltip>
      <div
        ref={panel}
        id={id}
        popover="auto"
        role="dialog"
        aria-hidden={!open}
        aria-labelledby={`${id}-title`}
        className="account-usage-popover"
        onToggle={(event) => {
          const opened = event.currentTarget.matches(":popover-open")
          setOpen(opened)
          setTooltip(false)
          if (!opened) {
            setViewedTarget(undefined)
            setShowChoices(false)
          }
        }}
      >
        <header className="account-usage-heading">
          <p>
            {viewingCurrent && activeViewed
              ? activeViewed.kind === "engine"
                ? t("Active engine")
                : t("Next message")
              : activeViewed?.kind === "engine"
                ? t("Engine usage")
                : t("Account usage")}
          </p>
          <h2 id={`${id}-title`}>{viewedLabel ?? t("Usage limits")}</h2>
          {viewedSubscription?.plan && (
            <span>{t("{0} plan", formatPlan(viewedSubscription.plan))}</span>
          )}
        </header>
        <div className="account-usage-body">
          {!activeViewed ? (
            accounts.length || externalEngines.length ? (
              <p>{t("The next account is undetermined.")}</p>
            ) : (
              <div className="account-usage-cta">
                <p>{t("No account connected")}</p>
                <button
                  type="button"
                  className="account-usage-inline-button"
                  onClick={() => {
                    panel.current?.hidePopover()
                    openSettings("providers")
                  }}
                >
                  {t("Connect account")}
                </button>
              </div>
            )
          ) : viewedRequiresLogin ? (
            <div className="account-usage-cta">
              <Badge variant="secondary">{t("Sign-in required")}</Badge>
              <button
                type="button"
                className="account-usage-inline-button"
                onClick={() => {
                  panel.current?.hidePopover()
                  openSettings(
                    activeViewed.kind === "engine" ? "engines" : "providers",
                  )
                }}
              >
                {activeViewed.kind === "engine"
                  ? t("Sign in")
                  : t("Reconnect")}
              </button>
            </div>
          ) : !viewedSubscription && viewedState?.loading !== false ? (
            <SubscriptionSkeleton />
          ) : (viewedState?.error && !viewedSubscription) ||
            (viewedSubscription?.usage.status === "unavailable" &&
              viewedSubscription.usage.reason === "temporarily_unavailable") ? (
            <p role="status">{t("Usage is temporarily unavailable.")}</p>
          ) : viewedBuckets.length === 0 && !viewedSubscription?.financials ? (
            <p>
              {viewedSubscription?.management === "chatgpt"
                ? t("View limits and balances in ChatGPT.")
                : activeViewed.kind === "engine"
                  ? t("This engine doesn’t report subscription usage.")
                  : t("This connection doesn’t report usage limits.")}
            </p>
          ) : (
            <>
              {viewedBuckets.length > 0 && (
                <QuotaBucketList buckets={viewedBuckets} />
              )}
              {viewedSubscription?.financials && (
                <AccountFinancials financials={viewedSubscription.financials} />
              )}
            </>
          )}
          {viewedState?.error && viewedSubscription ? (
            <p className="account-usage-error-note" role="status">
              {t(viewedState.error)} {t("Showing the previous result.")}
            </p>
          ) : null}
        </div>
        <footer className="account-usage-actions">
          {hasOtherChoices && (
            <>
              <button
                type="button"
                aria-expanded={showChoices}
                aria-controls={showChoices ? `${id}-accounts` : undefined}
                onClick={() => setShowChoices(!showChoices)}
              >
                {externalEngines.length > 0
                  ? t("Accounts & engines")
                  : currentTarget
                    ? t("Other accounts")
                    : t("View accounts")}
                <ChevronDown size={14} aria-hidden="true" />
              </button>
              {showChoices && (
                <ul id={`${id}-accounts`} aria-label={t("Provider accounts")}>
                  {accountChoices.map((account) => {
                    const selected =
                      activeViewed?.kind === "account" &&
                      activeViewed.id === account.name
                    const isCurrent =
                      currentTarget?.kind === "account" &&
                      currentTarget.id === account.name
                    return (
                      <li key={`account:${account.name}`}>
                        <button
                          type="button"
                          aria-pressed={selected}
                          onClick={() =>
                            setViewedTarget(
                              isCurrent
                                ? undefined
                                : { kind: "account", id: account.name },
                            )
                          }
                        >
                          {account.displayName ?? account.name}
                          {isCurrent && <small>{t("Next message")}</small>}
                        </button>
                      </li>
                    )
                  })}
                  {engineChoices.map((engine) => {
                    const selected =
                      activeViewed?.kind === "engine" &&
                      activeViewed.id === engine.id
                    const isCurrent =
                      currentTarget?.kind === "engine" &&
                      currentTarget.id === engine.id
                    return (
                      <li key={`engine:${engine.id}`}>
                        <button
                          type="button"
                          aria-pressed={selected}
                          onClick={() =>
                            setViewedTarget(
                              isCurrent
                                ? undefined
                                : { kind: "engine", id: engine.id },
                            )
                          }
                        >
                          {engine.label}
                          <small>
                            {isCurrent ? t("Active engine") : t("Engine")}
                          </small>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </>
          )}
          {viewedSubscription?.management === "chatgpt" ? (
            <ChatGPTUsageLink />
          ) : (
            <button
              type="button"
              onClick={() => {
                panel.current?.hidePopover()
                openSettings(
                  activeViewed?.kind === "engine"
                    ? "engines"
                    : activeViewed
                      ? "subscriptions"
                      : "providers",
                )
              }}
            >
              {activeViewed?.kind === "engine"
                ? t("Manage engines")
                : activeViewed
                  ? t("Manage usage")
                  : t("Manage accounts")}
              <ArrowUpRight size={14} aria-hidden="true" />
            </button>
          )}
        </footer>
      </div>
    </>
  )
}

function SubscriptionQuotaRing({
  remaining,
  state,
  level,
}: Readonly<{
  remaining: number | undefined
  state: "available" | "loading" | "requires_login" | "unavailable" | "empty"
  level: "normal" | "low" | "critical" | undefined
}>) {
  if (state === "requires_login") {
    return (
      <KeyRound
        aria-hidden="true"
        className="account-usage-ring account-usage-login-icon"
        data-state={state}
        strokeWidth={1.85}
      />
    )
  }
  const radius = 9.25
  const circumference = 2 * Math.PI * radius
  const hasArc = remaining !== undefined && remaining > 0
  const hollowDiamond = state === "unavailable" || state === "empty"
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      className="account-usage-ring"
      data-state={state}
      data-level={level}
      fill="none"
    >
      <circle
        cx="12"
        cy="12"
        r={radius}
        className="account-usage-ring-track"
        strokeWidth="1.9"
      />
      {state === "loading" && (
        <circle
          ref={spinActivityIcon}
          cx="12"
          cy="12"
          r={radius}
          className="account-usage-ring-spinner"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeDasharray={`${circumference * 0.27} ${circumference * 0.73}`}
        />
      )}
      {hasArc && (
        <circle
          cx="12"
          cy="12"
          r={radius}
          className="account-usage-ring-arc"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - remaining / 100)}
          transform="rotate(-90 12 12)"
        />
      )}
      <rect
        x="9.35"
        y="9.35"
        width="5.3"
        height="5.3"
        rx="1.25"
        transform="rotate(45 12 12)"
        className={
          hollowDiamond
            ? "account-usage-ring-diamond account-usage-ring-diamond-hollow"
            : "account-usage-ring-diamond"
        }
      />
    </svg>
  )
}

function resolveExistingTarget(
  target: UsageTarget | undefined,
  accounts: readonly { name: string }[],
  engines: readonly { id: string }[],
): UsageTarget | undefined {
  if (!target) return undefined
  if (target.kind === "account") {
    return accounts.some((account) => account.name === target.id)
      ? target
      : undefined
  }
  return engines.some((engine) => engine.id === target.id) ? target : undefined
}

function targetDisplayName(
  target: UsageTarget | undefined,
  accounts: readonly { name: string; displayName?: string }[],
  engines: readonly { id: string; label: string }[],
): string | undefined {
  if (!target) return undefined
  if (target.kind === "account") {
    const account = accounts.find((entry) => entry.name === target.id)
    return account?.displayName ?? account?.name
  }
  return engines.find((entry) => entry.id === target.id)?.label ?? target.id
}
