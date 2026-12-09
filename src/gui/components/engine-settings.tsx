import { useEffect, useState } from "react"
import type { ConfigurationSnapshot } from "../../protocol/configuration.ts"
import type { AcpEngineSettings } from "../../protocol/engine.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import {
  refreshDraftEngineCatalog,
  useEngineStore,
} from "../store/engine-store.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import { AntigravityLogin } from "./antigravity-login.tsx"
import { EngineEditor } from "./engine-editor.tsx"
import { Button } from "./ui/button.tsx"

const antigravity = { label: "Antigravity", command: "agy", args: ["acp"] }

export function EngineSettings() {
  const apiBase = useSessionStore((state) => state.apiBase)
  return <EngineList key={apiBase} apiBase={apiBase} />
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
    const user = baseline.layers.find((layer) => layer.source === "user")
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
  }
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={
            !snapshot ||
            saving ||
            Object.hasOwn(configured, "antigravity") ||
            inEnvironment("antigravity")
          }
          onClick={() =>
            snapshot &&
            setEditor({
              id: "antigravity",
              configuration: antigravity,
              baseline: snapshot,
            })
          }
        >
          {t("Add Antigravity")}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={!snapshot || saving}
          onClick={() =>
            snapshot &&
            setEditor({
              id: "",
              configuration: { label: "", command: "" },
              baseline: snapshot,
            })
          }
        >
          {t("Add engine")}
        </Button>
      </div>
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
      ) : !userEntries.length && !environment.length ? (
        <p className="settings-hint">{t("No external engines configured.")}</p>
      ) : (
        <ul className="settings-group" aria-label={t("Configured engines")}>
          {userEntries.map(([id, configuration]) => (
            <li key={id} className="settings-row flex-wrap">
              <div className="min-w-0 flex-1">
                <h4 className="break-words">{configuration.label}</h4>
                <p className="break-all">
                  {id} · <code>{configuration.command}</code>
                </p>
              </div>
              {catalog.find((engine) => engine.id === id)?.googleSignIn && (
                <AntigravityLogin apiBase={apiBase} engineId={id} />
              )}
              {refreshButton(id)}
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
            </li>
          ))}
          {environment.map((engine) => (
            <li key={engine.id} className="settings-row">
              <div>
                <h4>{engine.label}</h4>
                <p>
                  {engine.id} · {t("Managed by environment")}
                </p>
              </div>
              {engine.googleSignIn && (
                <AntigravityLogin apiBase={apiBase} engineId={engine.id} />
              )}
              {refreshButton(engine.id)}
            </li>
          ))}
        </ul>
      )}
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
