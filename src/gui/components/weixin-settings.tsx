import {
  Check,
  Copy,
  ExternalLink,
  Info,
  QrCode,
  RefreshCw,
  TriangleAlert,
} from "lucide-react"
import { useId, useState } from "react"
import type {
  WeixinAccountState,
  WeixinCapabilityMode,
  WeixinConnectionStatus,
  WeixinRpcParams,
} from "../../protocol/weixin.ts"
import { openCompletion } from "../completion-navigation.ts"
import type { Message } from "../i18n/messages.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { useSessionStore, useUiOverlayStore } from "../store/renderer-stores.ts"
import { QrCodeSvg } from "./qr-code.tsx"
import { SidebarDialog } from "./sidebar-surfaces.tsx"
import { Badge } from "./ui/badge.tsx"
import { Button } from "./ui/button.tsx"
import { Input } from "./ui/field.tsx"
import { Select } from "./ui/select.tsx"
import { useWeixinChannel } from "./use-weixin-channel.ts"
import { WeixinPolicySettings } from "./weixin-policy-settings.tsx"
import "./weixin-settings.css"

const statusLabels: Record<WeixinConnectionStatus, Message> = {
  connected: "Connected",
  connecting: "Connecting…",
  paused: "Paused",
  error: "Connection error",
  disconnected: "Disconnected",
}

const modeDescriptions: Record<WeixinCapabilityMode, Message> = {
  chat_only: "All tools are disabled for WeChat.",
  read_only:
    "WeChat can only read and search workspace files (read_file, grep, glob).",
  automation:
    "Propose schedules in WeChat. Only your confirmation can enable a plan. Local tools stay disabled.",
  super_agent:
    "Each engine controls its own tools and approvals. Some actions may run automatically.",
}

function maskIdentity(value: string): string {
  if (value.length <= 12) return value
  return `${value.slice(0, 6)}…${value.slice(-6)}`
}

function formatTimestamp(iso: string | undefined): string {
  if (!iso) return "—"
  const parsed = Date.parse(iso)
  if (Number.isNaN(parsed)) return iso
  return new Date(parsed).toLocaleString()
}

function WeixinToolAccess({
  account,
  pending,
  updateSettings,
}: Readonly<{
  account: WeixinAccountState
  pending: boolean
  updateSettings(patch: WeixinRpcParams["weixin/updateSettings"]): Promise<void>
}>) {
  const { t } = useTranslation()
  const descriptionId = useId()
  const [confirmFullAccess, setConfirmFullAccess] = useState(false)
  const sessionNotice = t(
    "After a tool access change, your next message starts a new WeChat session.",
  )

  return (
    <div className="settings-row">
      <div>
        <h4>{t("Tool access for WeChat")}</h4>
        <div id={descriptionId}>
          <p>{t(modeDescriptions[account.capabilityMode])}</p>
          <p>{sessionNotice}</p>
        </div>
      </div>
      <Select<WeixinCapabilityMode>
        aria-label={t("Tool access for WeChat")}
        aria-describedby={descriptionId}
        value={account.capabilityMode}
        disabled={pending}
        onValueChange={(capabilityMode) => {
          if (capabilityMode === account.capabilityMode) return
          if (capabilityMode === "super_agent") {
            setConfirmFullAccess(true)
            return
          }
          void updateSettings({
            capabilityMode,
            ...(capabilityMode === "automation"
              ? {
                  expectedAccountId: account.accountId,
                  expectedOwnerUserId: account.ownerUserId,
                }
              : {}),
          })
        }}
        options={[
          { value: "chat_only", label: t("Chat only") },
          { value: "read_only", label: t("Read-only workspace") },
          { value: "automation", label: t("Automation assistant") },
          { value: "super_agent", label: t("Full access") },
        ]}
      />
      {confirmFullAccess ? (
        <SidebarDialog
          title={t("Grant WeChat full tool access?")}
          onClose={() => setConfirmFullAccess(false)}
        >
          <p className="weixin-super-agent-warning">
            <TriangleAlert size={16} aria-hidden="true" />
            {t(
              "Yakitori may act on messages from {0} without asking first. It can edit files, run shell commands, control your browser and computer, and use MCP tools.",
              maskIdentity(account.ownerUserId),
            )}
          </p>
          <div className="mt-3 space-y-2 text-sm text-muted-foreground">
            <p>
              {t(
                "Each engine controls its own tools and approvals. Check its settings before giving WeChat access.",
              )}
            </p>
            <p>{sessionNotice}</p>
          </div>
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              data-autofocus
              onClick={() => setConfirmFullAccess(false)}
            >
              {t("Cancel")}
            </Button>
            <Button
              type="button"
              disabled={pending}
              onClick={() => {
                setConfirmFullAccess(false)
                void updateSettings({
                  capabilityMode: "super_agent",
                  expectedAccountId: account.accountId,
                  expectedOwnerUserId: account.ownerUserId,
                })
              }}
            >
              {t("Grant full access")}
            </Button>
          </div>
        </SidebarDialog>
      ) : null}
    </div>
  )
}

export function WeixinSettings() {
  const apiBase = useSessionStore((state) => state.apiBase)
  return <WeixinSettingsContent key={apiBase} apiBase={apiBase} />
}

function WeixinSettingsContent({ apiBase }: Readonly<{ apiBase: string }>) {
  const { t } = useTranslation()
  const {
    state,
    pending,
    error,
    loginStart,
    loginSubmitPin,
    loginCancel,
    updateSettings,
    disconnect,
  } = useWeixinChannel(apiBase)
  const [pin, setPin] = useState("")
  const [verifyPin, setVerifyPin] = useState(false)
  const [copiedUrl, setCopiedUrl] = useState(false)
  const [openError, setOpenError] = useState(false)

  const account = state?.account
  const login = state?.login
  const isLoggingIn =
    login !== undefined &&
    (login.state === "starting" ||
      login.state === "qr_ready" ||
      login.state === "scanned" ||
      login.state === "need_pin" ||
      login.state === "pin_submitted")

  const status: WeixinConnectionStatus = account?.status ?? "disconnected"

  const copyQrUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url)
      setCopiedUrl(true)
      setTimeout(() => setCopiedUrl(false), 2000)
    } catch {
      // Ignore clipboard failure in headless/restricted contexts.
    }
  }

  const openBoundSession = async (sessionId: string) => {
    setOpenError(false)
    try {
      await openCompletion({
        apiBase,
        sessionId,
        ...(account?.boundEngineId && account.boundEngineId !== "yakitori"
          ? { engineId: account.boundEngineId }
          : {}),
      })
      if (useSessionStore.getState().apiBase === apiBase)
        useUiOverlayStore.getState().closeSettings()
    } catch {
      setOpenError(true)
    }
  }

  return (
    <div className="weixin-settings">
      <div className="settings-hint">
        <Info size={15} />
        <span>
          {t(
            "Connect via Tencent's official ClawBot plugin (WeChat → Me → Settings → Plugins → WeChat ClawBot). Only messages from the account that scanned the QR code are accepted.",
          )}
        </span>
      </div>

      {error ? (
        <div role="alert" className="weixin-alert">
          {error}
        </div>
      ) : null}

      {account?.lastError ? (
        <div role="alert" className="weixin-alert">
          {account.lastError}
        </div>
      ) : null}

      <div className="settings-group">
        <div className="settings-row">
          <div>
            <div className="weixin-status-header">
              <span
                className="weixin-status-dot"
                data-status={status}
                aria-hidden="true"
              />
              <h4>{t("WeChat ClawBot")}</h4>
              <Badge variant="outline">{t(statusLabels[status])}</Badge>
            </div>
            <p>
              {account
                ? t(
                    "Yakitori stays online in WeChat while this server is running.",
                  )
                : t(
                    "Scan a QR code with WeChat to chat with Yakitori from your phone.",
                  )}
            </p>
          </div>
          <div className="weixin-actions">
            {isLoggingIn && login ? (
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => void loginCancel(login.attemptId)}
              >
                {t("Cancel")}
              </Button>
            ) : account ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  disabled={pending}
                  onClick={() => void loginStart(verifyPin)}
                >
                  <RefreshCw size={14} />
                  <span>{t("Reconnect")}</span>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={pending}
                  onClick={() => void disconnect()}
                >
                  {t("Disconnect")}
                </Button>
              </>
            ) : (
              <Button
                type="button"
                disabled={pending}
                onClick={() => void loginStart(verifyPin)}
              >
                <QrCode size={14} />
                <span>{t("Connect WeChat")}</span>
              </Button>
            )}
          </div>
        </div>

        {isLoggingIn && login ? (
          <div className="weixin-qr-card">
            {login.qrcodeUrl ? (
              <div className="weixin-qr-frame">
                <QrCodeSvg
                  value={login.qrcodeUrl}
                  size={200}
                  label={t("WeChat login QR code")}
                />
              </div>
            ) : null}

            <div className="weixin-qr-status" role="status">
              {login.state === "starting"
                ? t("Generating WeChat QR code…")
                : login.state === "scanned"
                  ? t("QR code scanned — confirm on your phone")
                  : login.state === "need_pin"
                    ? t("Enter the PIN shown in WeChat on your phone")
                    : login.state === "pin_submitted"
                      ? t("Verifying PIN…")
                      : t("Scan with WeChat to connect")}
            </div>

            {login.state === "need_pin" ? (
              <form
                className="weixin-pin-form"
                onSubmit={(event) => {
                  event.preventDefault()
                  if (!pin.trim()) return
                  void loginSubmitPin(login.attemptId, pin.trim()).then(() =>
                    setPin(""),
                  )
                }}
              >
                <Input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  aria-label={t("WeChat verification PIN")}
                  placeholder={t("Phone PIN")}
                  value={pin}
                  onChange={(event) => setPin(event.target.value)}
                  className="weixin-pin-input"
                />
                <Button type="submit" disabled={pending || !pin.trim()}>
                  {t("Verify")}
                </Button>
              </form>
            ) : null}

            {login.pinError ? (
              <p role="alert" className="text-xs text-destructive">
                {t("PIN did not match. Please try again.")}
              </p>
            ) : null}

            {login.qrcodeUrl ? (
              <div className="weixin-qr-link-row">
                <span className="weixin-qr-hint">
                  {t(
                    "If the QR code cannot be scanned, copy the authorization link:",
                  )}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void copyQrUrl(login.qrcodeUrl ?? "")}
                >
                  {copiedUrl ? <Check size={13} /> : <Copy size={13} />}
                  <span>{copiedUrl ? t("Copied") : t("Copy link")}</span>
                </Button>
              </div>
            ) : null}
          </div>
        ) : login &&
          (login.state === "failed" ||
            login.state === "expired" ||
            login.state === "already_connected") ? (
          <div className="settings-row">
            <p role="status">
              {login.state === "already_connected"
                ? t("This WeChat ClawBot is already connected.")
                : login.state === "expired"
                  ? t("QR code expired. Click Connect WeChat to try again.")
                  : (login.message ?? t("WeChat login failed."))}
            </p>
          </div>
        ) : null}

        {account ? (
          <>
            <div className="settings-row">
              <div>
                <h4>{t("Receive WeChat messages")}</h4>
                <p>
                  {t(
                    "Pause polling without removing your saved WeChat connection.",
                  )}
                </p>
              </div>
              <input
                type="checkbox"
                role="switch"
                aria-label={t("Receive WeChat messages")}
                aria-checked={account.enabled}
                checked={account.enabled}
                disabled={pending}
                className="settings-switch"
                onChange={(event) =>
                  void updateSettings({ enabled: event.target.checked })
                }
              />
            </div>

            {/* Discard open confirmations if a refresh changes the binding or mode. */}
            <WeixinToolAccess
              key={JSON.stringify([
                account.accountId,
                account.ownerUserId,
                account.capabilityMode,
              ])}
              account={account}
              pending={pending}
              updateSettings={updateSettings}
            />

            {account.boundSessionId ? (
              <div className="settings-row">
                <div>
                  <h4>{t("WeChat conversation")}</h4>
                  <p>
                    {t("Open the conversation currently linked to WeChat.")}
                  </p>
                  {openError ? (
                    <p role="alert">{t("Could not open this conversation.")}</p>
                  ) : null}
                </div>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() =>
                    void openBoundSession(account.boundSessionId ?? "")
                  }
                >
                  <ExternalLink size={14} />
                  <span>{t("Open session")}</span>
                </Button>
              </div>
            ) : null}

            <div className="settings-row">
              <div>
                <h4>{t("Owner account")}</h4>
                <p>{t("Only messages from this WeChat user are accepted.")}</p>
              </div>
              <span className="weixin-meta-value">
                {maskIdentity(account.ownerUserId)}
              </span>
            </div>

            <div className="settings-row">
              <div>
                <h4>{t("Last message")}</h4>
                <p>
                  {t(
                    "Inbound: {0} · Outbound: {1}",
                    formatTimestamp(account.lastInboundAt),
                    formatTimestamp(account.lastOutboundAt),
                  )}
                </p>
              </div>
              <span className="weixin-meta-value">
                {maskIdentity(account.accountId)}
              </span>
            </div>
          </>
        ) : (
          <div className="settings-row">
            <div>
              <h4>{t("Request phone PIN verification")}</h4>
              <p>
                {t(
                  "Ask WeChat security to require a phone PIN during QR binding (optional; WeChat may still require it automatically).",
                )}
              </p>
            </div>
            <input
              type="checkbox"
              role="switch"
              aria-label={t("Request phone PIN verification")}
              aria-checked={verifyPin}
              checked={verifyPin}
              disabled={pending || isLoggingIn}
              className="settings-switch"
              onChange={(event) => setVerifyPin(event.target.checked)}
            />
          </div>
        )}
      </div>

      {account?.capabilityMode === "super_agent" ? (
        <WeixinPolicySettings
          key={JSON.stringify([
            account.accountId,
            account.ownerUserId,
            account.policy,
          ])}
          account={account}
          pending={pending}
          updateSettings={updateSettings}
        />
      ) : null}

      <div>
        <h3 className="settings-section-heading">{t("WeChat commands")}</h3>
        <div className="settings-group">
          <div className="weixin-commands-list">
            {account?.capabilityMode === "super_agent" ? (
              <>
                <div className="weixin-command-item">
                  <code>/project</code>
                  <span>{t("List or switch WeChat projects")}</span>
                </div>
                <div className="weixin-command-item">
                  <code>/session</code>
                  <span>{t("Find or resume a conversation")}</span>
                </div>
              </>
            ) : null}
            <div className="weixin-command-item">
              <code>/status</code>
              <span>{t("Check current session, mode, and running task")}</span>
            </div>
            <div className="weixin-command-item">
              <code>/cancel</code>
              <span>{t("Stop the active WeChat task")}</span>
            </div>
            <div className="weixin-command-item">
              <code>/new</code>
              <span>{t("Start a fresh WeChat conversation")}</span>
            </div>
            <div className="weixin-command-item">
              <code>/help</code>
              <span>{t("Show available commands in WeChat")}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
