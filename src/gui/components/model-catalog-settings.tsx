import { useEffect, useRef, useState } from "react"
import type {
  ModelCatalogResponse,
  ProviderModelSettings,
} from "../../protocol/providers.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { createSettingsWriter } from "../lib/settings-writer.ts"
import {
  useProvidersStore,
  useSessionStore,
  useUiOverlayStore,
} from "../store/renderer-stores.ts"
import { ModelConfigurationPanel } from "./model-configuration-panel.tsx"
import { ProviderModels } from "./provider-models.tsx"
import { Button } from "./ui/button.tsx"

type ModelEdits = {
  settings: ProviderModelSettings
  titleModel: string | undefined
  settingsRevision: number
  titleRevision: number
}

export function ModelCatalogSettings({
  apiBase,
  provider,
  titleModelConfigurable = true,
}: Readonly<{
  apiBase: string
  provider: string
  titleModelConfigurable?: boolean
}>) {
  return (
    <AccountModels
      key={`${apiBase}:${provider}`}
      apiBase={apiBase}
      provider={provider}
      titleModelConfigurable={titleModelConfigurable}
    />
  )
}

function AccountModels({
  apiBase,
  provider,
  titleModelConfigurable,
}: Readonly<{
  apiBase: string
  provider: string
  titleModelConfigurable: boolean
}>) {
  const { t } = useTranslation()
  const [catalog, setCatalog] = useState<ModelCatalogResponse>()
  const [edits, setEdits] = useState<ModelEdits>({
    settings: {},
    titleModel: undefined,
    settingsRevision: 0,
    titleRevision: 0,
  })
  const savedRevisions = useRef({ settings: 0, title: 0 })
  const { settings, titleModel } = edits
  const [writeError, setWriteError] = useState<string>()
  const [error, setError] = useState<string>()
  const [revision, setRevision] = useState(0)
  const snapshot = useRef<ModelCatalogResponse | undefined>(undefined)
  const request = useRef(0)
  const readNeeded = useRef(false)
  const mounted = useRef(true)
  const page = useUiOverlayStore((state) => state.providerSettingsPage)
  const navigate = useUiOverlayStore((state) => state.setProviderSettingsPage)
  const editing =
    page.kind === "account"
      ? catalog?.models.find((model) => model.id === page.modelId)
      : undefined
  const editingKey = editing
    ? (Object.keys(settings).find(
        (id) => id.toLowerCase() === editing.id.toLowerCase(),
      ) ?? editing.id)
    : undefined
  const [writer] = useState(() =>
    createSettingsWriter<ModelEdits>({
      async write(next) {
        if (!snapshot.current)
          throw new Error(t("Model settings are not loaded."))
        const client = getAppRpcClient(apiBase)
        // Revisions retain edits queued during a save, and prevent conflict
        // retries from overwriting the other control's external changes.
        if (next.settingsRevision !== savedRevisions.current.settings) {
          if (
            JSON.stringify(next.settings) !==
            JSON.stringify(snapshot.current.settings)
          ) {
            snapshot.current = await client.request("provider/models/write", {
              provider,
              settings: next.settings,
              version: snapshot.current.version,
            })
          }
          savedRevisions.current.settings = next.settingsRevision
        }
        if (next.titleRevision !== savedRevisions.current.title) {
          if (next.titleModel !== snapshot.current.titleModel) {
            snapshot.current = await client.request(
              "provider/title-model/write",
              {
                provider,
                titleModel: next.titleModel ?? null,
                version: snapshot.current.version,
              },
            )
          }
          savedRevisions.current.title = next.titleRevision
        }
        if (mounted.current) setCatalog(snapshot.current)
        await useProvidersStore.getState().loadProviders()
      },
      changed(next) {
        if (mounted.current) {
          setWriteError(next.error)
          if (!next.pending && !next.error && readNeeded.current) {
            readNeeded.current = false
            setRevision((value) => value + 1)
          }
        } else if (next.error) useSessionStore.setState({ message: next.error })
      },
    }),
  )
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (!writer.failed()) void writer.flush()
    }
  }, [writer])
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry requests a fresh configuration snapshot.
  useEffect(() => {
    const client = getAppRpcClient(apiBase)
    const load = () => {
      if (writer.pending() || writer.failed()) {
        readNeeded.current = true
        return
      }
      const id = ++request.current
      void client.request("provider/models/read", { provider }).then(
        (response) => {
          if (
            !mounted.current ||
            id !== request.current ||
            writer.pending() ||
            writer.failed()
          )
            return
          snapshot.current = response
          setCatalog(response)
          setEdits((current) => ({
            ...current,
            settings: response.settings,
            titleModel: response.titleModel,
          }))
          setError(undefined)
        },
        (cause: unknown) => {
          if (mounted.current && id === request.current)
            setError(
              cause instanceof Error
                ? cause.message
                : t("Could not load models."),
            )
        },
      )
    }
    load()
    const unsubscribe = client.subscribeToProviderChanges(load)
    return () => {
      request.current++
      unsubscribe()
    }
  }, [apiBase, provider, revision, writer])
  if (!catalog)
    return (
      <div className="provider-loading">
        {error ? (
          <>
            <p role="alert">{error}</p>
            <Button
              type="button"
              onClick={() => setRevision((value) => value + 1)}
            >
              {t("Retry")}
            </Button>
          </>
        ) : (
          <p>{t("Loading models…")}</p>
        )}
      </div>
    )
  return (
    <>
      {catalog.error ? <p role="alert">{catalog.error}</p> : null}
      <ProviderModels
        configuration={{
          models: Object.entries(settings).map(([id, value]) => ({
            ...value,
            id,
          })),
        }}
        available={catalog.models}
        fetchingModels={false}
        titleModel={titleModel}
        onTitleModelChange={
          titleModelConfigurable
            ? (modelId) => {
                request.current++
                const next = {
                  ...edits,
                  titleModel: modelId,
                  titleRevision: edits.titleRevision + 1,
                }
                setEdits(next)
                writer.update(next)
              }
            : undefined
        }
        onEditModel={(model) => {
          if (page.kind === "account") navigate({ ...page, modelId: model.id })
        }}
        onChange={(patch) => {
          request.current++
          const next = Object.fromEntries(
            patch.models.map(({ id, ...value }) => [id, value]),
          )
          const nextEdits = {
            ...edits,
            settings: next,
            settingsRevision: edits.settingsRevision + 1,
          }
          setEdits(nextEdits)
          writer.update(nextEdits)
        }}
      />
      {editing && editingKey && page.kind === "account" ? (
        <ModelConfigurationPanel
          key={editing.id}
          apiBase={apiBase}
          provider={provider}
          model={editing}
          settings={settings[editingKey] ?? {}}
          onClose={() =>
            navigate({
              kind: "account",
              accountKind: page.accountKind,
              accountId: page.accountId,
            })
          }
          onChange={(override) => {
            request.current++
            const next = { ...settings, [editingKey]: override }
            const nextEdits = {
              ...edits,
              settings: next,
              settingsRevision: edits.settingsRevision + 1,
            }
            setEdits(nextEdits)
            writer.update(nextEdits)
          }}
        />
      ) : null}
      {writeError ? (
        <div className="provider-message">
          <p role="alert">{writeError}</p>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              // Retrying explicitly reapplies the retained local edits to the current
              // configuration version after an operational failure or conflict.
              void getAppRpcClient(apiBase)
                .request("provider/models/read", { provider })
                .then(
                  (response) => {
                    snapshot.current = response
                    void writer.flush()
                  },
                  (cause: unknown) => {
                    if (mounted.current)
                      setWriteError(
                        cause instanceof Error
                          ? cause.message
                          : t("Could not load models."),
                      )
                  },
                )
            }}
          >
            {t("Retry changes")}
          </Button>
        </div>
      ) : null}
    </>
  )
}
