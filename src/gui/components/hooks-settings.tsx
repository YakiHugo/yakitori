import { Pencil, RefreshCw, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import {
  type ExtensionHookInput,
  type ExtensionHookSummary,
  type ExtensionHooksListResponse,
  type ExtensionScopeParams,
  HookEvent,
} from "../../protocol/extensions.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { ConfigFileButton } from "./config-file-button.tsx"
import { Button } from "./ui/button.tsx"

const orderedEvents = Object.values(HookEvent)

export function HooksSettings({
  apiBase,
  scope,
  cwd,
  query,
  openAdd,
  onAddHandled,
  onCountChange,
}: Readonly<{
  apiBase: string
  scope: ExtensionScopeParams
  cwd: string | undefined
  query: string
  openAdd: boolean
  onAddHandled(): void
  onCountChange(count: number | undefined): void
}>) {
  const { t } = useTranslation()
  const [data, setData] = useState<ExtensionHooksListResponse>()
  const [error, setError] = useState<string>()
  const [pending, setPending] = useState<string>()
  const [reviewing, setReviewing] = useState<ExtensionHookSummary>()
  const [editing, setEditing] = useState<ExtensionHookSummary | "new">()
  const [revision, setRevision] = useState(0)

  const scopeKey = JSON.stringify(scope)
  // biome-ignore lint/correctness/useExhaustiveDependencies: Explicit reload or scope change refetches hooks.
  useEffect(() => {
    let active = true
    void getAppRpcClient(apiBase)
      .request("extensions/hooks/list", scope)
      .then(
        (result) => {
          if (!active) return
          setData(result)
          setError(undefined)
        },
        (cause) => {
          if (!active) return
          setError(
            cause instanceof Error ? cause.message : t("Could not load hooks."),
          )
        },
      )
    return () => {
      active = false
    }
  }, [apiBase, scopeKey, revision])

  useEffect(() => {
    onCountChange(data?.hooks.length)
  }, [data?.hooks.length, onCountChange])

  useEffect(() => {
    if (!openAdd) return
    setEditing("new")
    onAddHandled()
  }, [openAdd, onAddHandled])

  const busy = pending !== undefined

  async function updateHookState(
    hook: ExtensionHookSummary,
    changes: Readonly<{ trusted?: boolean; enabled?: boolean }>,
  ) {
    if (!data || pending) return false
    setPending(`state:${hook.key}`)
    setError(undefined)
    try {
      const next = await getAppRpcClient(apiBase).request(
        "extensions/hooks/state/write",
        {
          ...scope,
          key: hook.key,
          ...(changes.trusted === true
            ? { expectedHash: hook.currentHash }
            : {}),
          ...changes,
          expectedUserVersion: data.userConfigVersion,
        },
      )
      setData(next)
      return true
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("Could not save hook settings."),
      )
      return false
    } finally {
      setPending(undefined)
    }
  }

  async function saveHook(
    input: ExtensionHookInput,
    previousKey?: string,
  ): Promise<boolean> {
    if (!data || pending) return false
    setPending("save")
    setError(undefined)
    try {
      const next = await getAppRpcClient(apiBase).request(
        "extensions/hooks/save",
        {
          ...scope,
          ...(previousKey === undefined ? {} : { previousKey }),
          hook: input,
          expectedUserVersion: data.userConfigVersion,
        },
      )
      setData(next)
      return true
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("Could not save hook settings."),
      )
      return false
    } finally {
      setPending(undefined)
    }
  }

  async function removeHook(key: string): Promise<boolean> {
    if (!data || pending) return false
    setPending(`remove:${key}`)
    setError(undefined)
    try {
      const next = await getAppRpcClient(apiBase).request(
        "extensions/hooks/remove",
        {
          ...scope,
          key,
          expectedUserVersion: data.userConfigVersion,
        },
      )
      setData(next)
      return true
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("Could not save hook settings."),
      )
      return false
    } finally {
      setPending(undefined)
    }
  }

  const term = query.trim().toLowerCase()
  const filtered = (data?.hooks ?? []).filter(
    (hook) =>
      !term ||
      hook.command.toLowerCase().includes(term) ||
      hook.event.toLowerCase().includes(term) ||
      (hook.matcher?.toLowerCase().includes(term) ?? false),
  )
  const grouped = Map.groupBy(filtered, (hook) => hook.event)

  return (
    <>
      {error && (
        <div className="mb-3 flex items-center justify-between gap-2">
          <p role="alert">{error}</p>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setRevision((n) => n + 1)}
          >
            {t("Reload settings")}
          </Button>
        </div>
      )}
      {!data && !error && <p role="status">{t("Loading hooks…")}</p>}
      {data && data.hooks.length === 0 && (
        <div className="ext-empty">
          <p className="ext-name">{t("No hooks configured.")}</p>
          <p className="ext-meta mt-1">{t("Configured hooks appear here.")}</p>
        </div>
      )}
      {data && data.hooks.length > 0 && filtered.length === 0 && (
        <p className="ext-empty">{t("No matching hooks")}</p>
      )}
      {orderedEvents.map((event) => {
        const items = grouped.get(event)
        if (!items?.length) return null
        return (
          <section key={event}>
            <h3 className="mcp-group">{event}</h3>
            <ul aria-label={event}>
              {items.map((hook) => {
                const seconds = Math.max(1, Math.round(hook.timeoutMs / 1000))
                const meta = [
                  hook.matcher ? t("Match {0}", hook.matcher) : t("Match all"),
                  hook.async
                    ? t("Async · {0}s", seconds)
                    : t("Sync · {0}s", seconds),
                  hook.source === "project" ? t("Project") : t("Personal"),
                  hook.projectUntrusted ? t("Project untrusted") : undefined,
                  hook.trustStatus === "untrusted"
                    ? t("Needs approval")
                    : hook.trustStatus === "modified"
                      ? t("Command changed")
                      : undefined,
                ].filter(Boolean)
                return (
                  <li key={hook.key} className="ext-row">
                    <div className="ext-lead">
                      <span className="ext-name">
                        <code>{hook.command}</code>
                      </span>
                      <span className="ext-meta">{meta.join(" · ")}</span>
                    </div>
                    <div className="ext-row-actions">
                      {hook.trustStatus !== "trusted" ? (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy}
                          onClick={() => setReviewing(hook)}
                        >
                          {t("Review")}
                        </Button>
                      ) : (
                        <>
                          {hook.source === "user" && (
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={t("Edit {0}", hook.command)}
                              disabled={busy}
                              onClick={() => setEditing(hook)}
                            >
                              <Pencil size={15} />
                            </Button>
                          )}
                          <input
                            type="checkbox"
                            role="switch"
                            aria-checked={hook.enabled}
                            aria-label={t("Enable {0}", hook.command)}
                            disabled={busy}
                            className="settings-switch"
                            checked={hook.enabled}
                            onChange={() =>
                              void updateHookState(hook, {
                                enabled: !hook.enabled,
                              })
                            }
                          />
                        </>
                      )}
                    </div>
                  </li>
                )
              })}
            </ul>
          </section>
        )
      })}
      {data && data.warnings.length > 0 && (
        <details className="ext-diagnostics">
          <summary>{t("{0} discovery warnings", data.warnings.length)}</summary>
          {data.warnings.map((warning) => (
            <p key={warning}>{warning}</p>
          ))}
        </details>
      )}
      {data && (
        <section>
          <h3 className="mcp-group">{t("Configuration file")}</h3>
          <div className="mcp-line py-3">
            <code className="mcp-path">{data.userConfigPath}</code>
            <ConfigFileButton
              disabled={busy}
              onSaved={() => setRevision((n) => n + 1)}
            />
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t("Reload settings")}
              disabled={busy}
              onClick={() => setRevision((n) => n + 1)}
            >
              <RefreshCw />
            </Button>
          </div>
        </section>
      )}
      {reviewing && (
        <HookReviewDialog
          hook={reviewing}
          cwd={cwd}
          saving={busy}
          onClose={() => setReviewing(undefined)}
          onTrust={async () => {
            const ok = await updateHookState(reviewing, {
              trusted: true,
              enabled: true,
            })
            if (ok) setReviewing(undefined)
          }}
        />
      )}
      {editing && (
        <HookEditorDialog
          initial={editing === "new" ? undefined : editing}
          saving={busy}
          onClose={() => setEditing(undefined)}
          onSave={async (input) => {
            const ok = await saveHook(
              input,
              editing === "new" ? undefined : editing.key,
            )
            if (ok) setEditing(undefined)
          }}
          onDelete={
            editing === "new"
              ? undefined
              : async () => {
                  const ok = await removeHook(editing.key)
                  if (ok) setEditing(undefined)
                }
          }
        />
      )}
    </>
  )
}

function HookReviewDialog({
  hook,
  cwd,
  saving,
  onClose,
  onTrust,
}: Readonly<{
  hook: ExtensionHookSummary
  cwd: string | undefined
  saving: boolean
  onClose(): void
  onTrust(): Promise<void>
}>) {
  const { t } = useTranslation()
  const dialogRef = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) dialog.showModal()
    return () => dialog?.close()
  }, [])
  return (
    <dialog
      ref={dialogRef}
      className="ext-dialog ext-dialog-narrow"
      aria-label={t("Review hook")}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <div className="ext-dialog-top">
        <h3>{t("Review hook")}</h3>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t("Close")}
          onClick={onClose}
        >
          <X size={16} />
        </Button>
      </div>
      <p className="ext-dialog-subtitle">
        {hook.event} ·{" "}
        {hook.matcher ? t("Match {0}", hook.matcher) : t("Match all")} ·{" "}
        {hook.source === "project" ? t("Project") : t("Personal")}
      </p>
      <pre>{hook.command}</pre>
      <p className="ext-dialog-note">
        {t("Source: {0}", hook.sourcePath)}
        {cwd ? ` · ${t("Working directory: {0}", cwd)}` : ""}
      </p>
      <p className="ext-dialog-note">
        {t(
          "Trust is stored only in your user configuration. Any change to the command pauses execution until reviewed again.",
        )}
      </p>
      {hook.projectUntrusted && (
        <p className="ext-dialog-note">
          {t(
            "This project is not trusted yet. Trust the project in MCP settings before project hooks can run.",
          )}
        </p>
      )}
      <footer>
        <Button variant="outline" size="sm" onClick={onClose}>
          {t("Cancel")}
        </Button>
        <Button size="sm" disabled={saving} onClick={() => void onTrust()}>
          {t("Trust and enable")}
        </Button>
      </footer>
    </dialog>
  )
}

function HookEditorDialog({
  initial,
  saving,
  onClose,
  onSave,
  onDelete,
}: Readonly<{
  initial: ExtensionHookSummary | undefined
  saving: boolean
  onClose(): void
  onSave(input: ExtensionHookInput): Promise<void>
  onDelete?: (() => Promise<void>) | undefined
}>) {
  const { t } = useTranslation()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [event, setEvent] = useState<HookEvent>(
    initial?.event ?? HookEvent.PreToolUse,
  )
  const [command, setCommand] = useState(initial?.command ?? "")
  const [matcher, setMatcher] = useState(initial?.matcher ?? "")
  const [timeoutMs, setTimeoutMs] = useState(
    String(initial?.timeoutMs ?? 10_000),
  )
  const [runAsync, setRunAsync] = useState(initial?.async ?? false)
  const [error, setError] = useState<string>()

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) dialog.showModal()
    return () => dialog?.close()
  }, [])

  return (
    <dialog
      ref={dialogRef}
      className="ext-dialog ext-dialog-narrow"
      aria-label={initial ? t("Edit hook") : t("Add hook")}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <div className="ext-dialog-top">
        <h3>{initial ? t("Edit hook") : t("Add hook")}</h3>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t("Close")}
          onClick={onClose}
        >
          <X size={16} />
        </Button>
      </div>
      <form
        className="ext-form"
        onSubmit={(submitEvent) => {
          submitEvent.preventDefault()
          const trimmedCommand = command.trim()
          if (!trimmedCommand) {
            setError(t("Enter a command."))
            return
          }
          const parsedTimeout = Number(timeoutMs)
          if (!Number.isSafeInteger(parsedTimeout) || parsedTimeout <= 0) {
            setError(t("Timeout must be a positive integer."))
            return
          }
          const trimmedMatcher = matcher.trim()
          if (trimmedMatcher) {
            try {
              new RegExp(trimmedMatcher)
            } catch (cause) {
              setError(
                cause instanceof Error ? cause.message : t("Enter a command."),
              )
              return
            }
          }
          setError(undefined)
          void onSave({
            event,
            command: trimmedCommand,
            ...(trimmedMatcher ? { matcher: trimmedMatcher } : {}),
            timeoutMs: parsedTimeout,
            async: runAsync,
          })
        }}
      >
        <label>
          {t("Lifecycle event")}
          <select
            value={event}
            onChange={(e) => setEvent(e.target.value as HookEvent)}
          >
            {orderedEvents.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("Command")}
          <input
            type="text"
            value={command}
            placeholder="./scripts/check.sh"
            onChange={(e) => setCommand(e.target.value)}
          />
        </label>
        <label>
          {t("Matcher (optional regex)")}
          <input
            type="text"
            value={matcher}
            placeholder="shell|apply_patch"
            onChange={(e) => setMatcher(e.target.value)}
          />
        </label>
        <label>
          {t("Timeout (ms)")}
          <input
            type="number"
            min={100}
            step={1000}
            value={timeoutMs}
            onChange={(e) => setTimeoutMs(e.target.value)}
          />
        </label>
        <label className="ext-check">
          <input
            type="checkbox"
            checked={runAsync}
            onChange={(e) => setRunAsync(e.target.checked)}
          />
          {t("Run asynchronously")}
        </label>
        {error && <p role="alert">{error}</p>}
        <footer>
          {onDelete && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="ext-footer-left text-destructive"
              disabled={saving}
              onClick={() => void onDelete()}
            >
              {t("Delete")}
            </Button>
          )}
          <Button variant="outline" size="sm" type="button" onClick={onClose}>
            {t("Cancel")}
          </Button>
          <Button size="sm" type="submit" disabled={saving}>
            {t("Save")}
          </Button>
        </footer>
      </form>
    </dialog>
  )
}
