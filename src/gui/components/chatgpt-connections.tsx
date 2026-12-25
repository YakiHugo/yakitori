import { useTranslation } from "../i18n/use-translation.ts"
import { ChevronRight } from "lucide-react"
import { useEffect, useState } from "react"
import { ChatGPTUsageLink } from "./chatgpt-usage-link.tsx"
import { ProviderLogo } from "./provider-logo.tsx"
import { SidebarDialog } from "./sidebar-surfaces.tsx"
import { Badge } from "./ui/badge.tsx"
import { Button } from "./ui/button.tsx"
import { Field, FieldLabel, Input } from "./ui/field.tsx"
import type { ChatGPTConnectionController } from "./use-chatgpt-connections.ts"

export function ChatGPTAccountDialogs({
  connection,
  active,
}: Readonly<{ connection: ChatGPTConnectionController; active: boolean }>) {
  const { t } = useTranslation()
  const { state, pending, error } = connection
  const [label, setLabel] = useState("")
  useEffect(() => {
    if (connection.dialog === "new") setLabel("")
  }, [connection.dialog])
  const waiting = state?.attempt?.state === "waiting"
  const welcome = active && state?.welcomeRequired && !waiting
  const accounts = state?.accounts ?? []
  const duplicateLabel =
    !connection.reconnectingAccountId &&
    label.trim() !== "" &&
    accounts.some(
      (account) =>
        account.label === label.trim() &&
        account.id !== connection.reconnectingAccountId,
    )
  const signIn = () => {
    if (duplicateLabel) return
    void connection.signIn(
      connection.reconnectingAccountId
        ? { accountId: connection.reconnectingAccountId }
        : label.trim()
          ? { label: label.trim() }
          : {},
    )
  }

  return (
    <>
      {waiting && !connection.dialog ? (
        <Button
          type="button"
          variant="outline"
          disabled={pending}
          onClick={() => void connection.close()}
        >
          {t("Cancel sign-in")}
        </Button>
      ) : null}
      {error && !connection.dialog && !welcome ? (
        <p role="alert">
          {error}
          {state === undefined ? (
            <>
              {" "}
              <button type="button" onClick={() => void connection.refresh()}>
                {t("Retry")}
              </button>
            </>
          ) : null}
        </p>
      ) : null}
      {welcome ? (
        <SidebarDialog
          key={error ?? "welcome"}
          title={t("You’re using your ChatGPT plan")}
          dismissible={!pending}
          onClose={() => void connection.acknowledge()}
        >
          <p className="provider-field-hint">
            {t(
              "Eligible AI requests in Yakitori use your ChatGPT plan or available credits. You can review usage and adjust limits in ChatGPT settings.",
            )}
          </p>
          {error ? <p role="alert">{error}</p> : null}
          <div className="provider-editor-footer">
            <ChatGPTUsageLink />
            <Button
              type="button"
              disabled={pending}
              onClick={() => void connection.acknowledge()}
            >
              {t("Got it")}
            </Button>
          </div>
        </SidebarDialog>
      ) : connection.dialog && active ? (
        <SidebarDialog
          title={t("Connect ChatGPT")}
          dismissImmediately
          onClose={() => void connection.close()}
        >
          {pending || waiting ? (
            <>
              <p role="status">
                {waiting
                  ? t("Waiting for sign-in in your system browser…")
                  : t("Starting ChatGPT sign-in…")}
              </p>
              <p className="provider-field-hint">
                {t(
                  "Choose your account and review plan usage permission in the browser. You can cancel and return later.",
                )}
              </p>
              <div className="provider-editor-footer">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void connection.close()}
                >
                  {t("Cancel sign-in")}
                </Button>
              </div>
            </>
          ) : connection.dialog === "attempt" &&
            state?.attempt?.state === "identity_only" ? (
            <>
              <p role="status">
                {t("Signed in. ChatGPT plan usage wasn’t enabled.")}
              </p>
              <p className="provider-field-hint">
                {t(
                  "You can keep this identity connection and reconnect later to allow plan usage.",
                )}
              </p>
              <Button type="button" onClick={() => void connection.close()}>
                {t("Done")}
              </Button>
            </>
          ) : connection.dialog === "attempt" &&
            state?.attempt?.state === "succeeded" ? (
            <>
              <p role="status">
                {t(
                  "ChatGPT connected. Its models are available in the model selector.",
                )}
              </p>
              <Button type="button" onClick={() => void connection.close()}>
                {t("Done")}
              </Button>
            </>
          ) : (
            <form
              onSubmit={(event) => {
                event.preventDefault()
                signIn()
              }}
            >
              {state?.attempt?.state === "failed" ? (
                <p role="alert">
                  {t("ChatGPT sign-in did not finish. Try again.")}
                </p>
              ) : null}
              {connection.reconnectingAccountId ? (
                <p className="provider-field-hint">
                  {t(
                    "Reconnect {0} in your system browser.",
                    accounts.find(
                      (account) =>
                        account.id === connection.reconnectingAccountId,
                    )?.label ?? t("this saved account"),
                  )}
                </p>
              ) : (
                <Field>
                  <FieldLabel htmlFor="chatgpt-account-label">
                    {t("Account label")}
                  </FieldLabel>
                  <Input
                    id="chatgpt-account-label"
                    value={label}
                    aria-invalid={duplicateLabel}
                    aria-describedby={
                      duplicateLabel ? "chatgpt-label-error" : undefined
                    }
                    placeholder={t("Personal or Work")}
                    autoComplete="off"
                    data-autofocus
                    maxLength={80}
                    onChange={(event) => setLabel(event.target.value)}
                  />
                </Field>
              )}
              {duplicateLabel ? (
                <p id="chatgpt-label-error" role="alert">
                  {t("Choose a different label for this connection.")}
                </p>
              ) : null}
              <p className="provider-field-hint">
                {t(
                  "Use a distinct label for each saved connection, such as Personal or Work. Even connections with the same email stay separate.",
                )}
              </p>
              <div className="provider-editor-footer">
                <Button type="submit" disabled={duplicateLabel}>
                  <ProviderLogo preset="openai" />
                  {t("Continue with ChatGPT")}
                </Button>
              </div>
            </form>
          )}
          {error ? <p role="alert">{error}</p> : null}
        </SidebarDialog>
      ) : null}
    </>
  )
}

export function ChatGPTAccountRows({
  connection,
  onOpen,
}: Readonly<{
  connection: ChatGPTConnectionController
  onOpen(accountId: string): void
}>) {
  const { t } = useTranslation()
  return (
    <>
      {connection.state?.accounts.map((account) => (
        <div key={account.id} className="provider-connection">
          <ProviderLogo preset="openai" />
          <button
            type="button"
            className="provider-connection-main"
            onClick={() => onOpen(account.id)}
          >
            <span className="provider-connection-info">
              <strong>{account.label}</strong>
              {account.email ? <span>{account.email}</span> : null}
            </span>
          </button>
          {account.state !== "connected" ? (
            <Badge
              variant="secondary"
              className="provider-credential"
              data-missing="true"
              title={
                account.state === "identity_only"
                  ? t("Signed in · plan usage not enabled")
                  : t("Signed out on this device")
              }
            >
              {account.state === "identity_only"
                ? t("Plan usage off")
                : t("Signed out")}
            </Badge>
          ) : null}
          <button
            type="button"
            className="provider-connection-open"
            aria-label={t("Open {0} details", account.label)}
            onClick={() => onOpen(account.id)}
          >
            <ChevronRight size={14} className="provider-connection-chevron" />
          </button>
        </div>
      ))}
    </>
  )
}

export function ChatGPTAccountActions({
  connection,
  accountId,
}: Readonly<{ connection: ChatGPTConnectionController; accountId: string }>) {
  const { t } = useTranslation()
  const account = connection.state?.accounts.find(
    (account) => account.id === accountId,
  )
  if (!account) return null
  const blocked =
    connection.pending || connection.state?.attempt?.state === "waiting"
  return (
    <>
      {account.state === "identity_only" ? (
        <p className="provider-field-hint">
          {t(
            "Your identity is connected. Reconnect and allow plan usage to use models from this account.",
          )}
        </p>
      ) : null}
      {account.remoteRevocation === "unconfirmed" ? (
        <p role="status" className="chatgpt-revocation-warning">
          {t(
            "Local credentials were removed. Remote revocation wasn’t confirmed. Review this app’s access in ChatGPT settings.",
          )}
        </p>
      ) : null}
      <div className="chatgpt-account-actions">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={blocked}
          aria-label={t(
            account.state === "identity_only"
              ? "Enable plan usage for {0}"
              : "Reconnect {0}",
            account.label,
          )}
          onClick={() => void connection.signIn({ accountId })}
        >
          {account.state === "identity_only"
            ? t("Enable plan usage")
            : t("Reconnect")}
        </Button>
        {account.state !== "signed_out" ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={blocked}
            aria-label={t("Sign out {0}", account.label)}
            onClick={() => void connection.signOut(accountId)}
          >
            {t("Sign out")}
          </Button>
        ) : null}
      </div>
    </>
  )
}
