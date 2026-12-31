import { RefreshCw, Settings2, X } from "lucide-react"
import { useId, useRef, useState } from "react"
import type {
  UsageSourceId,
  UsageSourceStatus,
} from "../../../protocol/usage.ts"
import { useTranslation } from "../../i18n/use-translation.ts"
import { usageFormat } from "../../usage-format.ts"
import { getAppRpcClient } from "../../lib/rpc-client.ts"
import {
  useProvidersStore,
  useSessionStore,
} from "../../store/renderer-stores.ts"
import { spinActivityIcon } from "../activity-motion.ts"

const statuses = {
  ready: "Detected",
  not_found: "Not found",
  error: "Read error",
} as const

export function UsageSources({
  sources,
  busy,
  empty,
}: Readonly<{
  sources: readonly UsageSourceStatus[]
  busy: boolean
  empty: boolean
}>) {
  const { locale, t } = useTranslation()
  const apiBase = useSessionStore((state) => state.apiBase)
  const loadUsage = useProvidersStore((state) => state.loadUsage)
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState<{
    id: UsageSourceId
    enabled: boolean
  }>()
  const [error, setError] = useState<string>()
  const anchor = useRef<HTMLButtonElement>(null)
  const id = useId()
  const enabledReadyCount = sources.filter(
    (s) => s.enabled && (s.status === "ready" || s.sessions > 0),
  ).length

  async function setEnabled(id: UsageSourceId, enabled: boolean) {
    setSaving({ id, enabled })
    setError(undefined)
    try {
      const client = getAppRpcClient(apiBase)
      const config = await client.request("config/read", {})
      const user = config.layers.find((layer) => layer.source === "user")
      if (!user) throw new Error(t("User configuration file is unavailable."))
      const disabled = new Set(
        config.configuration.usage?.disabledSources ?? [],
      )
      if (enabled) disabled.delete(id)
      else disabled.add(id)
      await client.request("config/write", {
        keyPath: ["usage", "disabled_sources"],
        value: [...disabled],
        expectedVersion: user.version,
      })
      if (useSessionStore.getState().apiBase === apiBase) await loadUsage()
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("Could not save usage sources."),
      )
    } finally {
      setSaving(undefined)
    }
  }
  return (
    <>
      <button
        type="button"
        className="usage-action"
        ref={anchor}
        popoverTarget={id}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={id}
      >
        <Settings2 size={14} aria-hidden="true" />
        {empty
          ? t("View data sources")
          : enabledReadyCount > 0
            ? `${t("Sources")} · ${enabledReadyCount}`
            : t("Sources")}
      </button>
      <div
        id={id}
        popover="auto"
        role="dialog"
        aria-labelledby={`${id}-title`}
        className="usage-sources-panel"
        onToggle={(e) => {
          const visible = e.currentTarget.matches(":popover-open")
          setOpen(visible)
          if (visible && anchor.current) {
            const rect = anchor.current.getBoundingClientRect()
            const panel = e.currentTarget
            panel.style.left = `${Math.max(8, Math.min(rect.right - panel.offsetWidth, window.innerWidth - panel.offsetWidth - 8))}px`
            panel.style.top = `${Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - panel.offsetHeight - 8))}px`
          }
        }}
      >
        <header>
          <h3 id={`${id}-title`}>{t("Usage sources")}</h3>
          <button
            type="button"
            popoverTarget={id}
            popoverTargetAction="hide"
            aria-label={t("Close")}
          >
            <X size={16} />
          </button>
        </header>
        <ul>
          {sources.map((source) => (
            <li key={source.id}>
              <span>
                <span className="usage-source-row">
                  <span
                    className="usage-source-dot"
                    data-status={source.status}
                    title={t(statuses[source.status])}
                    aria-hidden="true"
                  />
                  <strong title={source.dataPaths.join("\n")}>
                    {source.label}
                  </strong>
                  <span
                    className="usage-source-count"
                    title={`${t(statuses[source.status])} · ${usageFormat(locale).count("sessions", source.sessions)}`}
                  >
                    {source.sessions > 0 ? source.sessions : "—"}
                  </span>
                </span>
                {source.warning && (
                  <small className="usage-warning">{source.warning}</small>
                )}
              </span>
              <input
                type="checkbox"
                role="switch"
                className="settings-switch"
                checked={
                  saving?.id === source.id ? saving.enabled : source.enabled
                }
                aria-checked={
                  saving?.id === source.id ? saving.enabled : source.enabled
                }
                aria-label={t("Include {0}", source.label)}
                disabled={busy || saving !== undefined}
                onChange={(event) =>
                  void setEnabled(source.id, event.currentTarget.checked)
                }
              />
            </li>
          ))}
        </ul>
        {error && <p role="alert">{error}</p>}
        <button
          type="button"
          className="usage-action"
          disabled={busy || saving !== undefined}
          onClick={() => void loadUsage(undefined, true)}
        >
          <RefreshCw
            size={13}
            ref={busy ? spinActivityIcon : undefined}
            aria-hidden="true"
          />
          {t("Rescan sources")}
        </button>
      </div>
    </>
  )
}
