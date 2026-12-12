import { useEffect, useRef, useState } from "react"
import type { RpcMethodResponses } from "../../protocol/rpc-methods.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { openUrlTarget } from "../lib/open-resource.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import { mcpStatusLabel, mcpToolCount } from "./mcp-presentation.ts"
import { Badge } from "./ui/badge.tsx"
import { Button } from "./ui/button.tsx"

type McpServers = RpcMethodResponses["mcp/status"]["servers"]
type McpAction = "login" | "logout" | "reconnect"

function ConfigurationSources({ apiBase }: Readonly<{ apiBase: string }>) {
  const { t } = useTranslation()
  const cwd = useSessionStore(
    (state) => state.selectedSession?.workingDirectory,
  )
  const [expanded, setExpanded] = useState(false)
  const [layers, setLayers] =
    useState<RpcMethodResponses["config/read"]["layers"]>()
  const [error, setError] = useState<string>()
  useEffect(() => {
    if (!expanded) return
    let current = true
    setLayers(undefined)
    setError(undefined)
    void getAppRpcClient(apiBase)
      .request("config/read", cwd ? { cwd } : {})
      .then(
        ({ layers }) => {
          if (current) setLayers(layers)
        },
        (cause: unknown) => {
          if (current) setError(cause instanceof Error ? cause.message : "")
        },
      )
    return () => {
      current = false
    }
  }, [apiBase, cwd, expanded])
  return (
    <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary className="cursor-pointer text-foreground">
        {t("View configuration sources")}
      </summary>
      <p className="mt-2">
        {t("MCP servers are defined in the mcp_servers table in config.toml.")}
      </p>
      {error !== undefined ? (
        <p role="alert">
          {t("Could not load configuration sources.")} {error}
        </p>
      ) : !layers ? (
        <p role="status">{t("Locating configuration…")}</p>
      ) : layers.length === 0 ? (
        <p>{t("No configuration files found.")}</p>
      ) : (
        <ul>
          {layers.map((layer) => (
            <li key={layer.path} className="mt-2">
              {t(
                layer.source === "user"
                  ? "User configuration"
                  : "Project configuration",
              )}
              {layer.disabledReason &&
                ` · ${t("Disabled")} · ${layer.disabledReason}`}
              <code className="block select-text">{layer.path}</code>
            </li>
          ))}
        </ul>
      )}
    </details>
  )
}

export function McpSettings() {
  const apiBase = useSessionStore((state) => state.apiBase)
  const sessionId = useSessionStore((state) => state.selectedSession?.id)
  return (
    <McpServerList
      key={`${apiBase}:${sessionId ?? ""}`}
      apiBase={apiBase}
      sessionId={sessionId}
    />
  )
}

function McpServerList({
  apiBase,
  sessionId,
}: Readonly<{ apiBase: string; sessionId: string | undefined }>) {
  const { t } = useTranslation()
  const [servers, setServers] = useState<McpServers>()
  const [statusError, setStatusError] = useState<string>()
  const [actionError, setActionError] = useState<string>()
  const [refreshRevision, setRefreshRevision] = useState(0)
  const [pendingAction, setPendingAction] = useState<{
    name: string
    action: McpAction
  }>()
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh invalidates in-flight reads after user actions.
  useEffect(() => {
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      let delay = 5_000
      try {
        const response = await getAppRpcClient(apiBase).request(
          "mcp/status",
          sessionId === undefined ? {} : { sessionId },
        )
        if (!current) return
        setServers(response.servers)
        setStatusError(undefined)
        if (
          response.servers.some(
            (server) =>
              server.loginState === "pending" || server.state === "connecting",
          )
        )
          delay = 2_000
      } catch (error) {
        if (!current) return
        setStatusError(
          error instanceof Error
            ? error.message
            : t("Could not refresh MCP servers."),
        )
      } finally {
        if (current) {
          // Schedule after completion so a slow server cannot stack requests.
          timer = setTimeout(() => void refresh(), delay)
        }
      }
    }
    void refresh()
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [apiBase, sessionId, refreshRevision])

  // The server pushes connection-state changes; polling above stays as a
  // backstop for missed notifications.
  useEffect(() => {
    return getAppRpcClient(apiBase).subscribeToMcpStatusChanges(
      (notification) => {
        if (sessionId === undefined || notification.sessionId === sessionId) {
          setRefreshRevision((revision) => revision + 1)
        }
      },
    )
  }, [apiBase, sessionId])

  const perform = async (name: string, action: McpAction) => {
    setPendingAction({ name, action })
    setActionError(undefined)
    const params = { name, ...(sessionId === undefined ? {} : { sessionId }) }
    try {
      const client = getAppRpcClient(apiBase)
      if (action === "login") {
        const response = await client.request("mcp/login", params)
        if (!mounted.current) return
        await openUrlTarget({ kind: "url", url: response.authorizationUrl })
      } else {
        await client.request(
          action === "logout" ? "mcp/logout" : "mcp/reconnect",
          params,
        )
      }
    } catch (error) {
      if (mounted.current)
        setActionError(
          `${name}: ${error instanceof Error ? error.message : `Could not ${action}.`}`,
        )
    } finally {
      if (mounted.current) {
        setPendingAction(undefined)
        setRefreshRevision((revision) => revision + 1)
      }
    }
  }

  return (
    <>
      <p className="mb-4 text-xs text-muted-foreground">
        {sessionId === undefined
          ? t("Tool connections from your global configuration.")
          : t("Tool connections configured for the current conversation.")}
      </p>
      {statusError ? (
        <p role="alert" className="mb-3 text-sm text-destructive">
          {statusError}
          {servers === undefined ? "" : t("Showing the previous status.")}
        </p>
      ) : null}
      {actionError ? (
        <p role="alert" className="mb-3 text-sm text-destructive">
          {actionError}
        </p>
      ) : null}
      {servers === undefined ? (
        statusError ? null : (
          <p role="status">{t("Loading MCP servers…")}</p>
        )
      ) : servers.length === 0 ? (
        <div className="settings-hint flex-col">
          <p>{t("No MCP servers configured.")}</p>
          <ConfigurationSources apiBase={apiBase} />
        </div>
      ) : (
        <ul
          className="settings-group flex flex-col"
          aria-label={t("Configured MCP servers")}
        >
          {servers.map((server) => (
            <li key={server.name} className="settings-row flex-wrap">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h4 className="break-all">{server.name}</h4>
                  <Badge
                    variant={
                      server.state === "failed" ? "destructive" : "secondary"
                    }
                  >
                    {mcpStatusLabel(server, t)}
                  </Badge>
                  {server.required ? (
                    <Badge variant="outline">{t("Required")}</Badge>
                  ) : null}
                </div>
                <p>
                  {server.transport === "http" ? "HTTP" : t("Local process")} ·{" "}
                  {mcpToolCount(server.toolCount, t)}
                  {server.authenticated ? ` ${t("· Signed in")}` : ""}
                </p>
                {server.loginState === "pending" ? (
                  <p role="status">
                    {t("Waiting for sign-in in your browser…")}
                  </p>
                ) : server.loginState === "failed" ? (
                  <p role="alert">
                    {t("Sign-in failed. Try logging in again.")}
                  </p>
                ) : null}
                {server.error ? <p role="alert">{server.error}</p> : null}
              </div>
              <div className="flex flex-wrap gap-2">
                {server.transport === "http" ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={t(
                      server.authenticated ? "Log out of {0}" : "Log in to {0}",
                      server.name,
                    )}
                    disabled={
                      pendingAction !== undefined ||
                      (!server.authenticated &&
                        (!server.enabled || server.loginState === "pending"))
                    }
                    onClick={() =>
                      void perform(
                        server.name,
                        server.authenticated ? "logout" : "login",
                      )
                    }
                  >
                    {pendingAction?.name === server.name &&
                    pendingAction.action !== "reconnect"
                      ? t("Please wait…")
                      : server.authenticated
                        ? t("Log out")
                        : t("Log in")}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label={t("Reconnect {0}", server.name)}
                  disabled={!server.enabled || pendingAction !== undefined}
                  onClick={() => void perform(server.name, "reconnect")}
                >
                  {pendingAction?.name === server.name &&
                  pendingAction.action === "reconnect"
                    ? t("Connecting…")
                    : t("Reconnect")}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}
