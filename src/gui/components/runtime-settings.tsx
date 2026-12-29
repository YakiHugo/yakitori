import { ArrowDown, ArrowUp } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import {
  type ConfigurationSnapshot,
  defaultXSearchModel,
  type WebSearchConfiguration,
  type WebSearchProviderId,
  webSearchProviders,
  type XSearchConfiguration,
  xSearchModels,
} from "../../protocol/configuration.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { createSettingsWriter } from "../lib/settings-writer.ts"
import { useProvidersStore, useSessionStore } from "../store/renderer-stores.ts"
import { Button } from "./ui/button.tsx"
import { Select } from "./ui/select.tsx"

type RuntimeEdits = {
  exposeModelOverrides?: boolean
  webSearch?: WebSearchConfiguration
  xSearch?: XSearchConfiguration
}

export function RuntimeSettings() {
  const apiBase = useSessionStore((state) => state.apiBase)
  const cwd = useSessionStore(
    (state) => state.selectedSession?.workingDirectory,
  )
  return (
    <RuntimeConfiguration
      key={`${apiBase}:${cwd ?? ""}`}
      apiBase={apiBase}
      cwd={cwd}
    />
  )
}

function RuntimeConfiguration({
  apiBase,
  cwd,
}: Readonly<{ apiBase: string; cwd: string | undefined }>) {
  const { t } = useTranslation()
  const [configuration, setConfiguration] = useState<ConfigurationSnapshot>()
  const [draft, setDraft] = useState<RuntimeEdits>({})
  const pending = useRef<RuntimeEdits>({})
  const [error, setError] = useState<string>()
  const [writeState, setWriteState] = useState<{
    pending: boolean
    error?: string
  }>({ pending: false })
  const snapshot = useRef<ConfigurationSnapshot | undefined>(undefined)
  const mounted = useRef(true)
  const [revision, setRevision] = useState(0)
  const [writer] = useState(() =>
    createSettingsWriter<void>({
      async write() {
        const client = getAppRpcClient(apiBase)
        // These settings share one file version. Acknowledge only the field
        // actually saved, retaining edits made while a request was pending.
        const save = async (
          keyPath: string[],
          value: unknown,
          cwd?: string,
        ) => {
          const user = snapshot.current?.layers.find(
            (layer) => layer.source === "user",
          )
          if (!user)
            throw new Error(t("User configuration file is unavailable."))
          snapshot.current = await client.request("config/write", {
            keyPath,
            value,
            expectedVersion: user.version,
            ...(cwd === undefined ? {} : { cwd }),
          })
        }
        const { exposeModelOverrides } = pending.current
        if (exposeModelOverrides !== undefined) {
          await save(
            ["agents", "expose_model_overrides"],
            exposeModelOverrides,
            cwd,
          )
          if (pending.current.exposeModelOverrides === exposeModelOverrides)
            delete pending.current.exposeModelOverrides
        }
        const { webSearch } = pending.current
        if (webSearch) {
          await save(["plugins", "web_search"], {
            providers: webSearch.providers,
            use_environment_keys: webSearch.useEnvironmentKeys ?? false,
          })
          if (pending.current.webSearch === webSearch)
            delete pending.current.webSearch
        }
        const { xSearch } = pending.current
        if (xSearch) {
          await save(["plugins", "x_search"], {
            enabled: xSearch.enabled,
            ...(xSearch.accountId ? { account_id: xSearch.accountId } : {}),
            ...(xSearch.model ? { model: xSearch.model } : {}),
          })
          if (pending.current.xSearch === xSearch)
            delete pending.current.xSearch
        }
        // User-only writes omit the effective project override for agents.
        if ((webSearch || xSearch) && cwd !== undefined && mounted.current)
          snapshot.current = await client.request("config/read", { cwd })
      },
      changed(state) {
        if (mounted.current) {
          setWriteState(state)
          if (!state.pending && !state.error && snapshot.current) {
            setConfiguration(snapshot.current)
            setDraft({})
          }
        } else if (state.error)
          useSessionStore.setState({ message: state.error })
      },
    }),
  )
  const update = (edit: RuntimeEdits) => {
    pending.current = { ...pending.current, ...edit }
    setDraft((current) => ({ ...current, ...edit }))
    writer.update()
  }
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (!writer.failed()) void writer.flush()
    }
  }, [writer])
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry requests a fresh configuration snapshot.
  useEffect(() => {
    let current = true
    void getAppRpcClient(apiBase)
      .request("config/read", cwd === undefined ? {} : { cwd })
      .then(
        (response) => {
          if (!current) return
          snapshot.current = response
          setConfiguration(response)
          setError(undefined)
        },
        (cause: unknown) => {
          if (current)
            setError(
              cause instanceof Error
                ? cause.message
                : t("Could not load runtime settings."),
            )
        },
      )
    return () => {
      current = false
    }
  }, [apiBase, cwd, revision])
  if (!configuration)
    return error ? (
      <>
        <p role="alert">{error}</p>
        <Button type="button" onClick={() => setRevision((value) => value + 1)}>
          {t("Retry")}
        </Button>
      </>
    ) : (
      <p role="status">{t("Loading runtime settings…")}</p>
    )
  const origin = configuration.origins["agents.expose_model_overrides"]
  const projectOverride = origin?.source === "project"
  const enabled =
    draft.exposeModelOverrides ??
    configuration.configuration.agents?.exposeModelOverrides ??
    false
  return (
    <>
      <div className="settings-group">
        <div className="settings-row">
          <div>
            <h4>{t("Subagent model selection")}</h4>
            <p id="subagent-model-selection-description">
              {t(
                "Let the agent choose a model across connected providers and its reasoning effort for subagents. When off, subagents inherit the parent’s model and reasoning effort.",
              )}
            </p>
          </div>
          <input
            type="checkbox"
            role="switch"
            aria-label={t("Subagent model selection")}
            aria-describedby="subagent-model-selection-description"
            aria-checked={enabled}
            className="settings-switch"
            checked={enabled}
            disabled={projectOverride}
            onChange={(event) => {
              update({ exposeModelOverrides: event.target.checked })
            }}
          />
        </div>
      </div>
      <p className="settings-hint">
        {projectOverride
          ? t(
              "This project overrides the setting in {0}. Edit that file to change it.",
              origin.path,
            )
          : t(
              "Saved to your user configuration. Changes apply at the next agent step.",
            )}
      </p>
      <WebSearchSettings
        value={draft.webSearch ?? configuration.configuration.plugins?.webSearch}
        onChange={(webSearch) => update({ webSearch })}
      />
      <XSearchSettings
        value={
          draft.xSearch ??
          configuration.configuration.plugins?.xSearch ?? { enabled: false }
        }
        onChange={(xSearch) => update({ xSearch })}
      />
      {writeState.pending ? (
        <p role="status" className="mt-3 text-xs text-muted-foreground">
          {t("Applying changes…")}
        </p>
      ) : null}
      {writeState.error ? (
        <div className="mt-3">
          <p role="alert" className="text-sm text-destructive">
            {writeState.error}
          </p>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              void getAppRpcClient(apiBase)
                .request("config/read", cwd === undefined ? {} : { cwd })
                .then(
                  (response) => {
                    snapshot.current = response
                    void writer.flush()
                  },
                  (cause: unknown) => {
                    if (mounted.current)
                      setWriteState({
                        pending: false,
                        error:
                          cause instanceof Error
                            ? cause.message
                            : t("Could not load runtime settings."),
                      })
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

const webSearchNames: Record<WebSearchProviderId, string> = {
  exa: "Exa",
  parallel: "Parallel",
  tavily: "Tavily",
  claude: "Claude Code",
}

const keylessProviders = ["exa", "parallel", "tavily"] as const

function WebSearchSettings({
  value,
  onChange,
}: Readonly<{
  value: WebSearchConfiguration | undefined
  onChange(value: WebSearchConfiguration): void
}>) {
  const { t } = useTranslation()
  const providers: readonly WebSearchProviderId[] = value?.providers ?? ["exa"]
  const options = [
    ...providers,
    ...webSearchProviders.filter((id) => !providers.includes(id)),
  ]
  const useEnvironmentKeys =
    value === undefined || value.useEnvironmentKeys === true
  const exaDefault =
    useEnvironmentKeys && providers.length === 1 && providers[0] === "exa"
  // The default and its preset opt into EXA_API_KEY alone. Adding a fallback
  // must not silently authorize another provider's key.
  const setProviders = (next: readonly WebSearchProviderId[]) =>
    onChange({
      providers: next,
      useEnvironmentKeys: useEnvironmentKeys && !exaDefault,
    })

  return (
    <section className="settings-group" aria-labelledby="web-search-heading">
      <div className="settings-row">
        <div className="w-full">
          <h4 id="web-search-heading">{t("Web search")}</h4>
          <p id="web-search-description">
            {t(
              "Choose at least one provider. If a provider is unavailable, Yakitori sends the same query to the next enabled provider in order.",
            )}
          </p>
          <div className="my-3 flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-auto min-h-8 max-w-full whitespace-normal"
              disabled={
                !useEnvironmentKeys &&
                providers.length === keylessProviders.length &&
                keylessProviders.every((id, index) => providers[index] === id)
              }
              onClick={() =>
                onChange({
                  providers: keylessProviders,
                  useEnvironmentKeys: false,
                })
              }
            >
              {t("Keyless · Exa → Parallel → Tavily")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-auto min-h-8 max-w-full whitespace-normal"
              disabled={exaDefault}
              aria-describedby="web-search-keys-description"
              onClick={() =>
                onChange({ providers: ["exa"], useEnvironmentKeys: true })
              }
            >
              {t("Exa only · EXA_API_KEY if set")}
            </Button>
          </div>
          <ul aria-describedby="web-search-description">
            {options.map((id, index) => {
              const name = webSearchNames[id]
              const enabled = index < providers.length
              const move = (to: number) =>
                setProviders(providers.toSpliced(index, 1).toSpliced(to, 0, id))
              return (
                <li key={id} className="flex min-h-9 items-center gap-3">
                  <span className="w-4 text-center text-xs text-muted-foreground tabular-nums">
                    {enabled ? index + 1 : null}
                  </span>
                  <div className="flex flex-1 flex-wrap items-baseline gap-x-2 text-[13px]">
                    <label htmlFor={`web-search-${id}`}>{name}</label>
                    {id === "claude" ? (
                      <span
                        id="web-search-claude-description"
                        className="text-xs text-muted-foreground"
                      >
                        {t(
                          "Requires a local Claude Code installation and sign-in. Uses your quota.",
                        )}
                      </span>
                    ) : null}
                  </div>
                  {enabled && providers.length > 1 ? (
                    <div className="flex">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t("Move {0} up", name)}
                        disabled={index === 0}
                        onClick={() => move(index - 1)}
                      >
                        <ArrowUp aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t("Move {0} down", name)}
                        disabled={index === providers.length - 1}
                        onClick={() => move(index + 1)}
                      >
                        <ArrowDown aria-hidden="true" />
                      </Button>
                    </div>
                  ) : null}
                  <input
                    id={`web-search-${id}`}
                    type="checkbox"
                    role="switch"
                    className="settings-switch"
                    aria-describedby={
                      id === "claude"
                        ? "web-search-claude-description"
                        : undefined
                    }
                    aria-checked={enabled}
                    checked={enabled}
                    disabled={enabled && providers.length === 1}
                    onChange={() =>
                      setProviders(
                        enabled
                          ? providers.toSpliced(index, 1)
                          : [...providers, id],
                      )
                    }
                  />
                </li>
              )
            })}
          </ul>
        </div>
      </div>
      <div className="settings-row">
        <div>
          <h4>{t("Use environment keys")}</h4>
          <p id="web-search-keys-description">
            {t(
              "Using EXA_API_KEY, PARALLEL_API_KEY or TAVILY_API_KEY may incur charges.",
            )}
            {exaDefault
              ? ` ${t("Adding a provider to Exa turns off key use.")}`
              : null}
          </p>
        </div>
        <input
          type="checkbox"
          role="switch"
          className="settings-switch"
          aria-label={t("Use environment keys")}
          aria-describedby="web-search-keys-description"
          aria-checked={useEnvironmentKeys}
          checked={useEnvironmentKeys}
          onChange={(event) =>
            onChange({ providers, useEnvironmentKeys: event.target.checked })
          }
        />
      </div>
    </section>
  )
}

function XSearchSettings({
  value,
  onChange,
}: Readonly<{
  value: XSearchConfiguration
  onChange(value: XSearchConfiguration): void
}>) {
  const { t } = useTranslation()
  const accounts = useProvidersStore((state) => state.accounts)
  // Use the account directory. Project overrides in config/read cannot
  // change which subscription is available to a user-level plugin.
  const connected = accounts.filter(
    (account) =>
      account.cliSubscription === "grok" && account.availability === "available",
  )
  const accountId =
    value.accountId ?? (connected.length === 1 ? connected[0]?.name : undefined)
  const selected = connected.some((account) => account.name === accountId)
  const model = value.model ?? defaultXSearchModel
  return (
    <div className="settings-group mt-6">
      <div className="settings-row">
        <div>
          <h4>{t("X search")}</h4>
          <p id="x-search-description">
            {t(
              "Let native sessions and subagents search public X posts. Queries go to Grok and may use subscription credits or incur extra charges.",
            )}
          </p>
        </div>
        <input
          type="checkbox"
          role="switch"
          aria-label={t("X search")}
          aria-describedby="x-search-description"
          aria-checked={value.enabled}
          className="settings-switch"
          checked={value.enabled}
          disabled={!selected && !value.enabled}
          onChange={(event) =>
            onChange({
              ...value,
              enabled: event.target.checked,
              ...(accountId ? { accountId } : {}),
            })
          }
        />
      </div>
      <div className="settings-row">
        <div>
          <h4>{t("Grok account")}</h4>
          {connected.length === 0 ? (
            <p>
              {t("Connect a Grok CLI account in Providers to enable X search.")}
            </p>
          ) : null}
        </div>
        <Select
          aria-label={t("Grok account")}
          value={accountId}
          disabled={connected.length === 0}
          placeholder={
            accountId ? t("Account unavailable") : t("Choose an account")
          }
          options={connected.map(({ name, displayName }) => {
            const duplicate = connected.some(
              (account) =>
                account.name !== name && account.displayName === displayName,
            )
            return {
              value: name,
              label:
                displayName && duplicate
                  ? `${displayName} · ${name.slice(-8)}`
                  : (displayName ?? name),
            }
          })}
          onValueChange={(accountId) => onChange({ ...value, accountId })}
        />
      </div>
      <div className="settings-row">
        <h4>{t("Search model")}</h4>
        <Select
          aria-label={t("Search model")}
          value={model}
          disabled={!selected}
          options={xSearchModels.map((id) => ({
            value: id,
            label: id.replace("grok-", "Grok "),
          }))}
          onValueChange={(model) => onChange({ ...value, model })}
        />
      </div>
    </div>
  )
}
