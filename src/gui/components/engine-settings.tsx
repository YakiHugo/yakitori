import { Check, Plus } from "lucide-react"
import { useEffect, useState } from "react"
import type { ConfigurationSnapshot } from "../../protocol/configuration.ts"
import type {
  AcpEngineSettings,
  EngineDescriptor,
  LocalEngineCandidate,
} from "../../protocol/engine.ts"
import {
  maxWelcomeEngines,
  saveWelcomeEngines,
  useWelcomeEngines,
} from "../hooks/use-welcome-engines.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import {
  refreshDraftEngineCatalog,
  useEngineStore,
} from "../store/engine-store.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import { AntigravityLogin } from "./antigravity-login.tsx"
import { EngineEditor } from "./engine-editor.tsx"
import { EngineHistory } from "./engine-history.tsx"
import { EngineIcon } from "./engine-icon.tsx"
import { LocalEngines, useLocalEngines } from "./local-engines.tsx"
import { Button } from "./ui/button.tsx"

function userLayer(snapshot: ConfigurationSnapshot) {
  return snapshot.layers.find((layer) => layer.source === "user")
}

export function EngineSettings() {
  const apiBase = useSessionStore((state) => state.apiBase)
  return <EngineList key={apiBase} apiBase={apiBase} />
}

function WelcomeEngineSettings({
  engines,
}: Readonly<{ engines: readonly EngineDescriptor[] }>) {
  const { t } = useTranslation()
  const { available, favorites, customized } = useWelcomeEngines(engines)
  if (available.length < 2 && !customized) return null
  const full = favorites.length === maxWelcomeEngines
  return (
    <section className="mb-6" aria-label={t("Favorite engines")}>
      <div className="mb-3 flex items-center gap-2">
        <h3 className="text-sm font-medium">{t("Favorite engines")}</h3>
        <span className="text-xs tabular-nums text-muted-foreground">
          {favorites.length} / {maxWelcomeEngines}
        </span>
        {customized && (
          <button
            type="button"
            className="ml-auto text-xs text-muted-foreground hover:text-foreground"
            onClick={() => saveWelcomeEngines(undefined)}
          >
            {t("Restore defaults")}
          </button>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        {available.map((engine) => {
          const active = favorites.includes(engine)
          const Icon = active ? Check : Plus
          return (
            <button
              key={engine.id}
              type="button"
              aria-pressed={active}
              disabled={!active && full}
              title={engine.label}
              className="flex min-w-0 max-w-full items-center gap-2 rounded-lg border px-3 py-2 text-xs hover:bg-accent aria-pressed:border-foreground/30 aria-pressed:bg-muted disabled:opacity-50"
              onClick={() => {
                const ids = favorites.map((item) => item.id)
                saveWelcomeEngines(
                  active
                    ? ids.filter((id) => id !== engine.id)
                    : [...ids, engine.id],
                )
              }}
            >
              <EngineIcon engine={engine} />
              <span className="truncate">{engine.label}</span>
              <Icon size={14} className="shrink-0" aria-hidden="true" />
            </button>
          )
        })}
      </div>
    </section>
  )
}

function EngineList({ apiBase }: Readonly<{ apiBase: string }>) {
  const { t } = useTranslation()
  const client = getAppRpcClient(apiBase)
  const catalog = useEngineStore((state) => state.engines)
  const refreshing = useEngineStore((state) => state.catalogRefreshing)
  const environment = catalog.filter(
    (engine) => engine.source === "environment",
  )
  const [snapshot, setSnapshot] = useState<ConfigurationSnapshot>()
  const [editor, setEditor] = useState<{
    id: string
    configuration: AcpEngineSettings
    baseline: ConfigurationSnapshot
  }>()
  const [readError, setReadError] = useState<string>()
  const [writeError, setWriteError] = useState<string>()
  const error = readError ?? writeError
  const [saving, setSaving] = useState(false)
  const [revision, setRevision] = useState(0)
  const [verified, setVerified] = useState<{
    id: string
    configVersion: string
    agentVersion: string | undefined
  }>()
  const statusInfo = (
    engine: EngineDescriptor | undefined,
  ):
    | {
        tone: "ready" | "attention" | "muted"
        label: string
        version?: string | undefined
      }
    | undefined => {
    if (!engine) return
    if (!engine.available) return { tone: "muted", label: t("Disabled") }
    if (refreshing.has(engine.id))
      return { tone: "muted", label: t("Checking models…") }
    if (engine.requiresSignIn)
      return { tone: "attention", label: t("Sign-in required") }
    if (engine.catalog?.status === "ready")
      return {
        tone: "ready",
        label: t("Models ready"),
        version: engine.catalog.agentVersion,
      }
    if (engine.catalog?.status === "stale")
      return { tone: "attention", label: t("Models out of date") }
    if (
      verified?.id === engine.id &&
      snapshot &&
      verified.configVersion === userLayer(snapshot)?.version
    )
      return {
        tone: "attention",
        label:
          engine.kind === "acp"
            ? t("ACP verified · Sign-in not checked")
            : t("Sign-in not checked"),
        version: verified.agentVersion,
      }
    if (engine.googleSignIn)
      return { tone: "attention", label: t("Sign-in not checked") }
    return { tone: "muted", label: t("Configured") }
  }
  const renderStatus = (engine: EngineDescriptor | undefined) => {
    const info = statusInfo(engine)
    if (!info) return null
    const dotClass =
      info.tone === "ready"
        ? "bg-emerald-500"
        : info.tone === "attention"
          ? "bg-amber-500"
          : "bg-muted-foreground/40"
    return (
      <p className="flex flex-wrap items-center gap-1.5">
        <span
          aria-hidden="true"
          className={`size-1.5 shrink-0 rounded-full ${dotClass}`}
        />
        <span
          className={
            info.tone === "attention"
              ? "text-amber-700 dark:text-amber-400"
              : undefined
          }
        >
          {info.label}
        </span>
        {info.version ? (
          <code
            className="font-mono text-[11px] tabular-nums text-muted-foreground"
            title={t("Reported version: {0}", info.version)}
          >
            v{info.version}
          </code>
        ) : null}
      </p>
    )
  }
  const refreshButton = (id: string) => (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      disabled={
        refreshing.has(id) ||
        !catalog.some((engine) => engine.id === id && engine.available)
      }
      onClick={() => {
        setWriteError(undefined)
        void refreshDraftEngineCatalog(id, true).catch((cause: unknown) =>
          setWriteError(String(cause)),
        )
      }}
    >
      {t("Refresh models and settings")}
    </Button>
  )
  useEffect(
    () =>
      client.subscribeToEngineSessionChanges((id) => {
        if (id === undefined) setRevision((value) => value + 1)
      }),
    [client],
  )
  // biome-ignore lint/correctness/useExhaustiveDependencies: Catalog changes and retry invalidate previous reads.
  useEffect(() => {
    let current = true
    void client.request("config/read", {}).then(
      (result) => {
        if (current) {
          setSnapshot(result)
          setReadError(undefined)
        }
      },
      (cause: unknown) => {
        if (current) setReadError(String(cause))
      },
    )
    return () => {
      current = false
    }
  }, [client, revision])

  const configured = snapshot?.configuration.engines ?? {}
  const inEnvironment = (id: string) =>
    environment.some((engine) => engine.id === id)
  const userEntries = Object.entries(configured).filter(
    ([id]) => !inEnvironment(id),
  )
  const reload = () => {
    setWriteError(undefined)
    setEditor(undefined)
    setRevision((value) => value + 1)
  }
  const persist = async (
    baseline: ConfigurationSnapshot,
    id: string,
    configuration?: AcpEngineSettings,
  ) => {
    const user = userLayer(baseline)
    if (!user) throw new Error(t("User configuration file is unavailable."))
    // Keep the version that was displayed when the editor opened, including
    // when another window updates the list while a draft is being edited.
    const entries = { ...baseline.configuration.engines }
    if (configuration === undefined) delete entries[id]
    else entries[id] = configuration
    const result = await client.request("config/write", {
      keyPath: ["engines"],
      value: entries,
      expectedVersion: user.version,
    })
    setSnapshot(result)
    setWriteError(undefined)
    return result
  }
  async function connect(candidate: LocalEngineCandidate) {
    if (!snapshot || !candidate.executable) return
    const id = candidate.suggestedId
    if (Object.hasOwn(configured, id) || catalog.some((item) => item.id === id))
      throw new Error(t("Engine ID {0} is already in use.", id))
    let configuration: AcpEngineSettings = {
      ...(candidate.protocol && { protocol: candidate.protocol }),
      label: candidate.label,
      command: candidate.executable,
      args: candidate.args,
    }
    setSaving(true)
    setWriteError(undefined)
    try {
      let result = await client.request("engine/probe", { id, configuration })
      if (!result.ok) {
        const cause = [result.error, result.stderr.trim()]
          .filter(Boolean)
          .join("\n")
        if (!candidate.fallback) throw new Error(cause)
        configuration = {
          label: candidate.label,
          command: candidate.fallback.executable,
          args: candidate.fallback.args,
        }
        result = await client.request("engine/probe", { id, configuration })
        if (!result.ok)
          throw new Error(
            [cause, result.error, result.stderr.trim()]
              .filter(Boolean)
              .join("\n"),
          )
      }
      // Failover ends at the handshake. Never retry a save or a session
      // operation against another engine.
      try {
        const saved = await persist(snapshot, id, configuration)
        const user = userLayer(saved)
        if (user)
          setVerified({
            id,
            configVersion: user.version,
            agentVersion: result.agentInfo?.version,
          })
      } catch (cause) {
        setWriteError(String(cause))
      }
    } finally {
      setSaving(false)
    }
  }
  const local = useLocalEngines(apiBase, revision, connect)
  function upgrade(id: string) {
    const candidate = local.discovery?.candidates.find(
      (item) => item.upgradeFrom === id,
    )
    return (
      candidate && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={saving || local.scanning || !!readError}
          title={[candidate.executable, ...candidate.args].join(" ")}
          onClick={() => void local.connect(candidate)}
        >
          {local.connecting === candidate.templateId
            ? t("Connecting…")
            : t("Update connection")}
        </Button>
      )
    )
  }
  function connectionLabel(id: string) {
    const engine = catalog.find((item) => item.id === id)
    if (!engine) return
    return engine.kind === "acp" ? "ACP" : t("Direct")
  }
  return (
    <>
      <WelcomeEngineSettings engines={catalog} />
      {error && (
        <div className="mb-3 flex items-center gap-2">
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
          <Button variant="outline" size="sm" onClick={reload}>
            {t("Reload configuration")}
          </Button>
        </div>
      )}
      {!snapshot ? (
        error ? null : (
          <p role="status">{t("Loading engines…")}</p>
        )
      ) : userEntries.length || environment.length ? (
        <>
          <h3 className="mb-3 text-sm font-medium">
            {t("Configured engines")}
          </h3>
          {[false, true].map((previous) => {
            const users = userEntries.filter(
              ([id]) =>
                !!catalog.find((engine) => engine.id === id)
                  ?.preferredEngineId === previous,
            )
            const managed = environment.filter(
              (engine) => !!engine.preferredEngineId === previous,
            )
            if (!users.length && !managed.length) return null
            const group = (
              <ul
                key="current"
                className="settings-group"
                aria-label={
                  previous ? t("Previous connections") : t("Configured engines")
                }
              >
                {users.map(([id, configuration]) => (
                  <li key={id} className="settings-row flex-wrap">
                    <div className="flex min-w-0 flex-[1_1_245px] items-center gap-3">
                      <EngineIcon
                        engine={{
                          id,
                          label: configuration.label,
                          kind: configuration.protocol ?? "acp",
                        }}
                        className="[--engine-icon-size:24px]"
                      />
                      <div className="min-w-0">
                        <h4>{configuration.label}</h4>
                        {renderStatus(
                          catalog.find((engine) => engine.id === id),
                        )}
                        <p
                          className="truncate"
                          title={`${id} · ${configuration.command}`}
                        >
                          {connectionLabel(id)} ·{" "}
                          <code>{configuration.command}</code>
                        </p>
                      </div>
                    </div>
                    <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
                      {catalog.find((engine) => engine.id === id)
                        ?.googleSignIn && (
                        <AntigravityLogin apiBase={apiBase} engineId={id} />
                      )}
                      {upgrade(id)}
                      <EngineHistory engineId={id} />
                      {refreshButton(id)}
                      <div className="flex items-center gap-2">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={t("Edit {0}", configuration.label)}
                          disabled={saving}
                          onClick={() =>
                            setEditor({ id, configuration, baseline: snapshot })
                          }
                        >
                          {t("Edit")}
                        </Button>
                        <input
                          type="checkbox"
                          role="switch"
                          aria-checked={configuration.enabled !== false}
                          aria-label={t("Enable {0}", configuration.label)}
                          className="settings-switch"
                          checked={configuration.enabled !== false}
                          disabled={saving}
                          onChange={async (event) => {
                            setSaving(true)
                            try {
                              await persist(snapshot, id, {
                                ...configuration,
                                enabled: event.target.checked,
                              })
                            } catch (cause) {
                              setWriteError(String(cause))
                            } finally {
                              setSaving(false)
                            }
                          }}
                        />
                      </div>
                    </div>
                  </li>
                ))}
                {managed.map((engine) => (
                  <li key={engine.id} className="settings-row flex-wrap">
                    <div className="flex min-w-0 flex-[1_1_245px] items-center gap-3">
                      <EngineIcon
                        engine={engine}
                        className="[--engine-icon-size:24px]"
                      />
                      <div>
                        <h4>{engine.label}</h4>
                        {renderStatus(engine)}
                        <p>
                          {connectionLabel(engine.id)} ·{" "}
                          {t("Managed by environment")}
                        </p>
                      </div>
                    </div>
                    <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
                      {engine.googleSignIn && (
                        <AntigravityLogin
                          apiBase={apiBase}
                          engineId={engine.id}
                        />
                      )}
                      {upgrade(engine.id)}
                      <EngineHistory engineId={engine.id} />
                      {refreshButton(engine.id)}
                    </div>
                  </li>
                ))}
              </ul>
            )
            return previous ? (
              <details key="previous" className="mt-3">
                <summary className="mb-2 cursor-pointer text-xs text-muted-foreground">
                  {t("Previous connections · Used by existing sessions")}
                </summary>
                {group}
              </details>
            ) : (
              group
            )
          })}
        </>
      ) : null}
      <LocalEngines
        local={local}
        disabled={!snapshot || !!readError || saving}
        onManual={() =>
          snapshot &&
          setEditor({
            id: "",
            configuration: { label: "", command: "" },
            baseline: snapshot,
          })
        }
      />
      {editor && (
        <EngineEditor
          apiBase={apiBase}
          id={editor.id}
          configuration={editor.configuration}
          existing={Object.hasOwn(
            editor.baseline.configuration.engines ?? {},
            editor.id,
          )}
          onClose={() => setEditor(undefined)}
          onReload={reload}
          onWrite={async (id, configuration) => {
            if (
              inEnvironment(id) ||
              (editor.id !== id &&
                Object.hasOwn(editor.baseline.configuration.engines ?? {}, id))
            )
              throw new Error(t("Engine ID {0} is already in use.", id))
            await persist(editor.baseline, id, configuration)
            setEditor(undefined)
          }}
        />
      )}
    </>
  )
}
