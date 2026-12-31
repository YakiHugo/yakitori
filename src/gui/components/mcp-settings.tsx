import {
  Info,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Search,
  Settings2,
  Undo2,
} from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { ApiErrorCode, type ApiProject } from "../../protocol/application.ts"
import type {
  ConfigLayerSnapshot,
  McpSettingsEntry,
} from "../../protocol/configuration.ts"
import type { McpServerSummary } from "../../protocol/connections.ts"
import type { McpRpcParams } from "../../protocol/rpc-mcp.ts"
import { translate, useTranslation } from "../i18n/use-translation.ts"
import { openUrlTarget } from "../lib/open-resource.ts"
import { ApiRequestError, getAppRpcClient } from "../lib/rpc-client.ts"
import { useSessionStore, useSidebarStore } from "../store/renderer-stores.ts"
import { spinActivityIcon } from "./activity-motion.ts"
import { ConfigFileButton } from "./config-file-button.tsx"
import { type McpEdit, McpEditor } from "./mcp-editor.tsx"
import {
  McpMarketplace,
  type McpMarketSearch,
  type McpPreset,
  presetForUrl,
} from "./mcp-marketplace.tsx"
import { mcpStatusLabel, mcpToolCount } from "./mcp-presentation.ts"
import { McpTools } from "./mcp-tools.tsx"
import { Badge } from "./ui/badge.tsx"
import { Button } from "./ui/button.tsx"
import "./mcp-settings.css"

type Scope = McpRpcParams["mcp/status"]
type Action = "login" | "logout" | "reconnect" | "check"

function useMcpStatus(apiBase: string, { sessionId, projectId, root }: Scope) {
  const [servers, setServers] = useState<readonly McpServerSummary[]>()
  const [error, setError] = useState<string>()
  const [revision, setRevision] = useState(0)
  const refresh = () => setRevision((n) => n + 1)
  useEffect(
    () =>
      getAppRpcClient(apiBase).subscribeToMcpStatusChanges((notification) => {
        if (!sessionId || notification.sessionId === sessionId)
          setRevision((n) => n + 1)
      }),
    [apiBase, sessionId],
  )
  // biome-ignore lint/correctness/useExhaustiveDependencies: A push or action invalidates in-flight reads.
  useEffect(() => {
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      let delay = 5000
      try {
        const response = await getAppRpcClient(apiBase).request(
          "mcp/status",
          sessionId
            ? { sessionId }
            : projectId && root
              ? { projectId, root }
              : {},
        )
        if (!current) return
        setServers(response.servers)
        setError(undefined)
        if (
          response.servers.some(
            (s) => s.loginState === "pending" || s.state === "connecting",
          )
        )
          delay = 2000
      } catch (cause) {
        if (current)
          setError(
            cause instanceof Error
              ? cause.message
              : translate("Could not refresh MCP servers."),
          )
      } finally {
        if (current) timer = setTimeout(() => void poll(), delay)
      }
    }
    void poll()
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [apiBase, sessionId, root, projectId, revision])
  return { servers, error, refresh }
}

export type McpEmbeddedControls = Readonly<{
  query: string
  setQuery(value: string): void
  browsing: boolean | undefined
  setBrowsing(show: boolean): void
  openAdd: boolean
  onAddHandled(): void
  onCountChange?(count: number | undefined): void
  onWritableChange?(writable: boolean): void
  onBrowsingChange?(browsing: boolean): void
}>

export function McpSettings({
  embedded,
}: Readonly<{ embedded?: McpEmbeddedControls }> = {}) {
  const apiBase = useSessionStore((s) => s.apiBase)
  const session = useSessionStore((s) => s.selectedSession)
  const project = useSidebarStore((s) =>
    s.projects.find((p) => p.id === (session?.projectId ?? s.currentProject)),
  )
  const cwd = session?.workingDirectory
  const root = project?.roots
    .filter((path) => !cwd || cwd === path || cwd.startsWith(`${path}/`))
    .sort((a, b) => b.length - a.length)[0]
  return (
    <McpPage
      key={`${apiBase}:${session?.id}:${project?.id}:${root}`}
      apiBase={apiBase}
      project={root ? project : undefined}
      root={root}
      sessionId={session?.id}
      cwd={cwd}
      embedded={embedded}
    />
  )
}

type PageProps = Readonly<{
  apiBase: string
  project: ApiProject | undefined
  root: string | undefined
  sessionId: string | undefined
  cwd: string | undefined
  embedded: McpEmbeddedControls | undefined
}>
function McpPage(props: PageProps) {
  const [local, setLocal] = useState(!!props.sessionId)
  const [localMarket, setLocalMarket] = useState<boolean>()
  const [search, setSearch] = useState<McpMarketSearch>({
    query: "",
    category: "All",
  })
  const market = props.embedded ? props.embedded.browsing : localMarket
  const setMarket = props.embedded ? props.embedded.setBrowsing : setLocalMarket
  return (
    <McpServerList
      key={String(local)}
      {...props}
      local={local}
      changeScope={setLocal}
      market={market}
      setMarket={setMarket}
      search={search}
      setSearch={(next) => {
        setMarket(true)
        setSearch(next)
      }}
    />
  )
}

function McpServerList({
  apiBase,
  project,
  root,
  sessionId,
  cwd,
  embedded,
  local,
  changeScope,
  market,
  setMarket,
  search,
  setSearch,
}: PageProps &
  Readonly<{
    local: boolean
    changeScope(local: boolean): void
    market: boolean | undefined
    setMarket(show: boolean): void
    search: McpMarketSearch
    setSearch(search: McpMarketSearch): void
  }>) {
  const { t } = useTranslation()
  // A nested session can override the root server's command or endpoint.
  // Discovery and authentication must target the definition being edited.
  const scope: Scope =
    local && sessionId && (!root || !cwd || cwd === root)
      ? { sessionId }
      : local && project && root
        ? { projectId: project.id, root }
        : {}
  const status = useMcpStatus(apiBase, scope)
  const [layers, setLayers] = useState<readonly ConfigLayerSnapshot[]>()
  const [error, setError] = useState<string>()
  const [confirmTrust, setConfirmTrust] = useState(false)
  const [pending, setPending] = useState<string>()
  const [edit, setEdit] = useState<McpEdit>()
  const [expanded, setExpanded] = useState<string>()
  const [localQuery, setLocalQuery] = useState("")
  const [signIn, setSignIn] = useState<{ name: string; url: string }>()
  const [revision, setRevision] = useState(0)
  const mounted = useRef(true)
  const query = embedded ? embedded.query : localQuery
  const setQuery = embedded ? embedded.setQuery : setLocalQuery
  const directory = local ? (root ?? cwd) : undefined
  // biome-ignore lint/correctness/useExhaustiveDependencies: Reload is explicit so drafts retain the version they were based on.
  useEffect(() => {
    let active = true
    mounted.current = true
    void getAppRpcClient(apiBase)
      .request("config/read", {
        includeMcp: true,
        ...(directory ? { cwd: directory } : {}),
      })
      .then(
        (result) => {
          if (active) setLayers(result.layers)
        },
        (cause) => {
          if (active)
            setError(
              cause instanceof Error
                ? cause.message
                : translate("Could not load configuration sources."),
            )
        },
      )
    return () => {
      active = false
      mounted.current = false
    }
  }, [apiBase, directory, revision])
  const user = layers?.find((layer) => layer.source === "user")
  const layer = local
    ? layers?.find((layer) => layer.source === "project")
    : user
  const writable =
    !!layer && !layer.disabledReason && (!local || !!(project && root && user))
  const inherited = new Map(
    Object.entries(local ? (user?.mcpServers ?? {}) : {}),
  )
  const entries = new Map(Object.entries(layer?.mcpServers ?? {}))
  const names = new Set([...inherited.keys(), ...entries.keys()])
  const list = layer?.mcpServers
    ? [...names]
    : status.servers?.map((s) => s.name)
  const browsing = market ?? (!!layer?.mcpServers && names.size === 0)
  const configured = new Map<string, McpSettingsEntry>(
    list?.map((name) => [
      name,
      { ...inherited.get(name), ...entries.get(name) },
    ]),
  )
  const byName = new Map(status.servers?.map((server) => [server.name, server]))
  const groups = Map.groupBy(
    (list ?? []).filter((name) =>
      name.toLowerCase().includes(query.trim().toLowerCase()),
    ),
    (name) =>
      configured.get(name)?.url || byName.get(name)?.transport === "http"
        ? "http"
        : "stdio",
  )
  const client = getAppRpcClient(apiBase)
  const clear = () => {
    setError(undefined)
    setConfirmTrust(false)
  }
  function showWriteError(cause: unknown, name?: string) {
    if (cause instanceof ApiRequestError) {
      if (cause.code === ApiErrorCode.Conflict) {
        setError(
          t(
            "Configuration changed elsewhere. Your changes were not saved. Reload settings before trying again.",
          ),
        )
        return
      }
      const data = cause.data
      if (
        name &&
        data &&
        typeof data === "object" &&
        "configurationError" in data &&
        data.configurationError === "dependent_override" &&
        "path" in data &&
        typeof data.path === "string"
      ) {
        setError(
          t(
            "Restore inheritance for {0} in {1} before deleting the global server.",
            name,
            data.path,
          ),
        )
        return
      }
    }
    setError(
      cause instanceof Error
        ? cause.message
        : t("Could not save MCP settings."),
    )
  }
  async function perform(
    name: string,
    action: Action,
    expectedUrl = configured.get(name)?.url,
  ) {
    setPending(`${action}:${name}`)
    clear()
    const params = { name, ...scope }
    try {
      if (action === "login") {
        const response = await client.request("mcp/login", {
          ...params,
          ...(expectedUrl ? { expectedUrl } : {}),
        })
        if (mounted.current) {
          setSignIn({ name, url: response.authorizationUrl })
          await openUrlTarget({ kind: "url", url: response.authorizationUrl })
        }
      } else if (action === "reconnect" && scope.sessionId)
        await client.request("mcp/reconnect", {
          name,
          sessionId: scope.sessionId,
        })
      else
        await client.request(
          action === "logout" ? "mcp/logout" : "mcp/check",
          params,
        )
    } catch (cause) {
      setError(
        `${name}: ${cause instanceof Error ? cause.message : t("Could not refresh MCP servers.")}`,
      )
    } finally {
      setPending(undefined)
      status.refresh()
    }
  }
  async function save(name: string, entry: McpSettingsEntry | undefined) {
    if (!writable || !layer || !user || pending) return
    clear()
    setPending("save")
    try {
      const result = await client.request("config/write", {
        keyPath: ["mcp_servers", name],
        ...(entry && Object.keys(entry).length
          ? { value: entry }
          : { remove: true }),
        expectedVersion: layer.version,
        ...(local && root && project
          ? {
              cwd: root,
              projectId: project.id,
              expectedUserVersion: user.version,
            }
          : {}),
      })
      setLayers(result.layers)
      if (edit) {
        if (!edit.name || !entry) {
          setQuery("")
          setExpanded(entry ? name : undefined)
        }
        setMarket(false)
      }
      setEdit(undefined)
      status.refresh()
      return true
    } catch (cause) {
      showWriteError(cause, name)
    } finally {
      setPending(undefined)
    }
  }
  function custom() {
    clear()
    setEdit({ name: "", entry: {} })
  }
  async function connect(preset: McpPreset) {
    setMarket(true)
    let name = preset.id
    for (let i = 2; names.has(name); i++) name = `${preset.id}-${i}`
    const saved = await save(name, { url: preset.url })
    if (saved && mounted.current && preset.signIn)
      await perform(name, "login", preset.url)
  }
  async function changeTrust() {
    if (!local || !root || !project || !user || !layer || pending) return
    setPending("trust")
    clear()
    try {
      await client.request("config/write", {
        keyPath: ["projects", root, "trust_level"],
        value: layer.disabledReason ? "trusted" : "untrusted",
        expectedVersion: user.version,
        cwd: root,
      })
      reload()
    } catch (cause) {
      showWriteError(cause)
    } finally {
      setPending(undefined)
    }
  }
  function reload() {
    clear()
    setLayers(undefined)
    setExpanded(undefined)
    setRevision((n) => n + 1)
    status.refresh()
  }
  const busy = pending !== undefined
  useEffect(() => {
    embedded?.onCountChange?.(list?.length)
  }, [embedded, list?.length])
  useEffect(() => {
    embedded?.onWritableChange?.(writable && !busy)
  }, [embedded, writable, busy])
  useEffect(() => {
    embedded?.onBrowsingChange?.(browsing)
  }, [embedded, browsing])
  // biome-ignore lint/correctness/useExhaustiveDependencies: Open custom server dialog once config layers resolve when requested by Extensions header.
  useEffect(() => {
    if (!embedded?.openAdd || layers === undefined) return
    if (writable && !busy) custom()
    embedded.onAddHandled()
  }, [embedded?.openAdd, layers, writable, busy])
  return (
    <>
      {!embedded && (
        <div className="mcp-line mb-6">
          <div>
            <h2 className="settings-title">{t("MCP servers")}</h2>
          </div>
          <div className="mcp-actions">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setMarket(!browsing)
                setQuery("")
              }}
            >
              {browsing ? t("My servers") : t("Service marketplace")}
            </Button>
            <Button size="sm" disabled={!writable || busy} onClick={custom}>
              <Plus />
              {t("Custom server")}
            </Button>
          </div>
        </div>
      )}
      <div className="mcp-line mb-4">
        <div className="mcp-tabs">
          <button
            type="button"
            disabled={busy}
            aria-pressed={!local}
            onClick={() => changeScope(false)}
          >
            {t("Global")}
            <span aria-hidden>
              {user?.mcpServers && Object.keys(user.mcpServers).length}
            </span>
          </button>
          {(project || sessionId) && (
            <button
              type="button"
              disabled={busy}
              aria-pressed={local}
              onClick={() => changeScope(true)}
            >
              {project?.name ?? t("Project")}
              {local && <span aria-hidden>{list?.length}</span>}
            </button>
          )}
        </div>
        {!embedded && !browsing && (
          <label className="mcp-market-search mcp-list-search">
            <Search size={15} />
            <input
              type="search"
              value={query}
              placeholder={t("Search MCP servers")}
              aria-label={t("Search MCP servers")}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
        )}
      </div>
      <div className="mcp-line">
        {local && root && project && layer && user ? (
          <button
            type="button"
            className="mcp-trust"
            data-trusted={writable}
            disabled={busy}
            aria-expanded={confirmTrust}
            onClick={() => setConfirmTrust(!confirmTrust)}
          >
            <ShieldCheck size={15} />
            {writable ? t("Trusted project") : t("Trust this project…")}
          </button>
        ) : (
          local && <small>{t("Project settings are read-only.")}</small>
        )}
        {error && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t("Reload settings")}
            disabled={busy}
            onClick={reload}
          >
            <RefreshCw />
          </Button>
        )}
      </div>
      {confirmTrust && root && (
        <div className="mcp-confirm mb-4 rounded-xl border p-4 text-sm">
          <strong>
            {writable
              ? t("Stop trusting this project?")
              : t("Trust this project?")}
          </strong>
          <code className="mcp-path">{root}</code>
          <p className="my-3">
            {writable
              ? t(
                  "Project settings will be ignored. Existing files and running processes will be kept.",
                )
              : t(
                  "Review the configuration first. Settings in this directory and its subdirectories can start local MCP processes and run approved hooks.",
                )}
          </p>
          <div className="flex justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setConfirmTrust(false)}
            >
              {t("Cancel")}
            </Button>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => void changeTrust()}
            >
              {writable ? t("Stop trusting") : t("Trust this project")}
            </Button>
          </div>
        </div>
      )}
      {layer?.disabledReason && !confirmTrust && (
        <p className="settings-hint mb-3">
          {t("This project is not trusted. Only global settings are active.")}
        </p>
      )}
      {local && root && cwd && root !== cwd && (
        <p className="settings-hint mb-3">
          {t(
            "Editing the project root. Nested settings may override it for this conversation.",
          )}
        </p>
      )}
      {status.error && (
        <p role="alert">
          {status.error} {status.servers && t("Showing the previous status.")}
        </p>
      )}
      {error && !edit && <p role="alert">{error}</p>}
      {signIn &&
        status.servers?.some(
          (s) => s.name === signIn.name && s.loginState === "pending",
        ) && (
          <Button
            size="sm"
            variant="link"
            onClick={() =>
              void openUrlTarget({ kind: "url", url: signIn.url }).catch(() =>
                setError(t("Could not open sign-in.")),
              )
            }
          >
            {t("Reopen sign-in for {0}", signIn.name)}
          </Button>
        )}
      {browsing && (
        <McpMarketplace
          search={search}
          setSearch={setSearch}
          entries={configured}
          servers={status.servers}
          writable={writable}
          pending={pending}
          connect={(preset) => void connect(preset)}
          manage={(name) => {
            setMarket(false)
            setExpanded(name)
          }}
          login={(name) => void perform(name, "login")}
          custom={custom}
        />
      )}
      {!browsing && !list && !status.error && (
        <p role="status">{t("Loading MCP servers…")}</p>
      )}
      {!browsing && list?.length === 0 && (
        <p className="settings-hint">{t("No MCP servers configured.")}</p>
      )}
      {!browsing && query && !groups.size && (
        <p className="settings-hint">{t("No matching servers")}</p>
      )}
      {!browsing &&
        (["stdio", "http"] as const).map((transport) => {
          const group = groups.get(transport)
          if (!group) return null
          const title =
            transport === "stdio" ? t("Local servers") : t("Remote servers")
          return (
            <section key={transport}>
              <h3 className="mcp-group">{title}</h3>
              <ul aria-label={title}>
                {group.map((name) => {
                  const current = byName.get(name)
                  const base = inherited.get(name)
                  const own = entries.get(name)
                  const entry = configured.get(name) ?? {}
                  const preset = presetForUrl(entry.url)
                  const enabled = layer?.mcpServers
                    ? entry.enabled !== false
                    : current?.enabled !== false
                  const http = transport === "http"
                  const allowed =
                    entry.enabled_tools &&
                    new Set(
                      entry.enabled_tools.filter(
                        (tool) => !entry.disabled_tools?.includes(tool),
                      ),
                    )
                  const check = current?.lastCheck
                  const details = [
                    current?.runningInstances && current.runningInstances > 1
                      ? t("{0} running instances", current.runningInstances)
                      : undefined,
                    current?.startupMs === undefined
                      ? undefined
                      : t("Started in {0} ms", current.startupMs),
                    current?.residentBytes
                      ? t(
                          "{0} MiB memory",
                          (current.residentBytes / 1048576).toFixed(1),
                        )
                      : undefined,
                    current?.catalog || current?.state === "ready"
                      ? mcpToolCount(
                          current.toolCount,
                          t,
                          current.estimatedTokens,
                        )
                      : allowed
                        ? t("{0} tools allowed", allowed.size)
                        : undefined,
                    current?.authenticated ? t("Signed in") : undefined,
                  ].filter(Boolean)
                  const show = expanded === name
                  const showDetails =
                    details.length > 0 &&
                    (current?.state === "idle" || current?.state === "ready")
                  const override = !!(base && own)
                  const loginPending = current?.loginState === "pending"
                  const authenticated = current?.authenticated === true
                  return (
                    <li className="mcp-server" key={name}>
                      <div className="mcp-line mcp-header">
                        <button
                          type="button"
                          className="mcp-name"
                          aria-expanded={show}
                          onClick={() => setExpanded(show ? undefined : name)}
                        >
                          <span className="min-w-0">
                            <span className="flex flex-wrap gap-2 items-center">
                              <strong title={name}>
                                {preset?.id === name ? preset.title : name}
                              </strong>
                              {local && layer?.mcpServers && (
                                <Badge
                                  variant={override ? "outline" : "secondary"}
                                >
                                  {override
                                    ? t("Project override")
                                    : base
                                      ? t("Inherited")
                                      : t("Project only")}
                                </Badge>
                              )}
                              {entry.required && (
                                <Badge variant="outline">{t("Required")}</Badge>
                              )}
                            </span>
                            {enabled && current && (showDetails || !show) && (
                              <span className="mcp-caption">
                                {showDetails
                                  ? details.join(" · ")
                                  : mcpStatusLabel(current, t)}
                              </span>
                            )}
                          </span>
                        </button>
                        <div className="mcp-actions">
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-expanded={show}
                            aria-label={t("Tools for {0}", name)}
                            onClick={() => setExpanded(show ? undefined : name)}
                          >
                            <Settings2 />
                          </Button>
                          <input
                            type="checkbox"
                            role="switch"
                            aria-checked={enabled}
                            aria-label={t("Enable {0}", name)}
                            disabled={busy || !writable}
                            className="settings-switch"
                            checked={enabled}
                            onChange={() => {
                              const next = { ...own }
                              if (base && !enabled === (base.enabled !== false))
                                delete next.enabled
                              else next.enabled = !enabled
                              void save(name, next)
                            }}
                          />
                        </div>
                      </div>
                      {show && (
                        <div className="mcp-line mcp-details">
                          <span className="mcp-caption">
                            {current && (
                              <span>{mcpStatusLabel(current, t)}</span>
                            )}
                            {current?.protocolVersion &&
                              ` · MCP ${current.protocolVersion}`}
                            {check && (
                              <small>
                                {check.error ?? t("Check passed")} ·{" "}
                                {new Date(check.at).toLocaleString()}
                                {check.protocolVersion &&
                                  ` · MCP ${check.protocolVersion}`}
                              </small>
                            )}
                          </span>
                          <div className="mcp-actions">
                            {http && preset?.signIn !== false && (
                              <Button
                                variant="outline"
                                size="sm"
                                aria-label={t(
                                  authenticated
                                    ? "Log out of {0}"
                                    : "Log in to {0}",
                                  name,
                                )}
                                disabled={
                                  busy ||
                                  (!authenticated && (!enabled || loginPending))
                                }
                                onClick={() =>
                                  void perform(
                                    name,
                                    authenticated ? "logout" : "login",
                                  )
                                }
                              >
                                {authenticated ? t("Log out") : t("Log in")}
                              </Button>
                            )}
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={
                                busy || !enabled || !!layer?.disabledReason
                              }
                              onClick={() => void perform(name, "check")}
                            >
                              {pending === `check:${name}`
                                ? t("Connecting…")
                                : t("Check connection")}
                            </Button>
                            {scope.sessionId && (
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label={t("Reconnect {0}", name)}
                                title={t("Reconnect")}
                                disabled={busy || !enabled}
                                onClick={() => void perform(name, "reconnect")}
                              >
                                <RefreshCw
                                  ref={
                                    pending === `reconnect:${name}`
                                      ? spinActivityIcon
                                      : undefined
                                  }
                                />
                              </Button>
                            )}
                            {writable && !base && own && (
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                disabled={busy}
                                aria-label={t("Edit {0}", name)}
                                onClick={() => {
                                  clear()
                                  setEdit({ name, entry: own })
                                }}
                              >
                                <Pencil />
                              </Button>
                            )}
                          </div>
                        </div>
                      )}
                      {loginPending && (
                        <p role="status">
                          {t("Waiting for sign-in in your browser…")}
                        </p>
                      )}
                      {current?.loginState === "failed" && (
                        <p role="alert">
                          {t("Sign-in failed. Try logging in again.")}
                        </p>
                      )}
                      {show && current?.error && (
                        <p role="alert">{current.error}</p>
                      )}
                      {show && (
                        <>
                          <McpTools
                            key={JSON.stringify([
                              entry.command,
                              entry.args,
                              entry.url,
                              entry.cwd,
                            ])}
                            entry={entry}
                            base={base}
                            own={own ?? {}}
                            catalog={current?.catalog}
                            saving={!writable || busy}
                            save={(next) => void save(name, next)}
                            discover={async () => {
                              try {
                                return (
                                  await client.request("mcp/discover", {
                                    name,
                                    ...scope,
                                  })
                                ).tools
                              } finally {
                                status.refresh()
                              }
                            }}
                          />
                          {override && writable && (
                            <div className="mcp-inherit">
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={busy}
                                onClick={() => void save(name, undefined)}
                              >
                                <Undo2 />
                                {t("Restore inheritance")}
                              </Button>
                            </div>
                          )}
                        </>
                      )}
                    </li>
                  )
                })}
              </ul>
            </section>
          )
        })}
      {!browsing && (
        <section>
          <h3 className="mcp-group">{t("Configuration file")}</h3>
          <div className="mcp-line py-3">
            <code className="mcp-path">{layer?.path}</code>
            <ConfigFileButton
              cwd={directory}
              projectId={local ? project?.id : undefined}
              disabled={busy || !layer || (local && !directory)}
              onSaved={reload}
            />
            {!error && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t("Reload settings")}
                disabled={busy}
                onClick={reload}
              >
                <RefreshCw />
              </Button>
            )}
          </div>
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer">
              {t("View configuration sources")}
            </summary>
            {layers?.map((item) => (
              <p key={item.path}>
                {t(
                  item.source === "user"
                    ? "User configuration"
                    : "Project configuration",
                )}{" "}
                {item.disabledReason && t("Disabled")}{" "}
                <code className="select-text">{item.path}</code>
              </p>
            ))}
          </details>
        </section>
      )}
      {!browsing && (
        <p className="mcp-note">
          <Info size={15} />
          {t(
            "Native sessions use changes at the next step. Running calls continue. Restart external sessions to apply changes.",
          )}
        </p>
      )}
      {edit && layer && (
        <McpEditor
          path={layer.path}
          projectName={local ? project?.name : undefined}
          existingNames={names}
          edit={edit}
          error={error}
          saving={busy}
          close={() => {
            clear()
            setEdit(undefined)
          }}
          save={(name, value) => void save(name, value)}
        />
      )}
    </>
  )
}
