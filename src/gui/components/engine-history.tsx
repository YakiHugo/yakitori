import { Eye, History, RefreshCw } from "lucide-react"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import type {
  EngineHistoryAccess,
  EngineHistoryPage,
  EngineHistorySession,
} from "../../protocol/engine.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { selectEngineSession, useEngineStore } from "../store/engine-store.ts"
import { useSessionStore, useSidebarStore } from "../store/renderer-stores.ts"
import { SidebarDialog } from "./sidebar-surfaces.tsx"
import { Button } from "./ui/button.tsx"

export function EngineHistory({ engineId }: Readonly<{ engineId: string }>) {
  const { t } = useTranslation()
  const apiBase = useSessionStore((state) => state.apiBase)
  const engine = useEngineStore((state) =>
    state.engines.find((entry) => entry.id === engineId),
  )
  const [open, setOpen] = useState(false)
  const supportsHistory =
    engine?.catalog?.capabilities.list ??
    (engine?.kind === "acp" || engine?.capabilities.list)
  const available =
    engine !== undefined &&
    engine.kind !== "native" &&
    engine.available &&
    supportsHistory
  if (!available && !open) return null
  const label = engine?.label ?? engineId
  return (
    <>
      {available && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-haspopup="dialog"
          aria-label={t("Session history for {0}", label)}
          onClick={() => setOpen(true)}
        >
          <History aria-hidden="true" />
          {t("Session history")}
        </Button>
      )}
      {open && (
        <SidebarDialog
          title={t("{0} session history", label)}
          onClose={() => setOpen(false)}
          dismissImmediately
        >
          {available ? (
            <HistorySessions
              key={JSON.stringify([apiBase, engine.id])}
              apiBase={apiBase}
              engineId={engine.id}
              manualRefresh={engine.googleSignIn === true}
              onOpen={() => setOpen(false)}
            />
          ) : (
            <p role="status" className="text-sm text-muted-foreground">
              {t(
                engine?.available && !supportsHistory
                  ? "This engine does not support listing history."
                  : "This engine is unavailable.",
              )}
            </p>
          )}
        </SidebarDialog>
      )}
    </>
  )
}

function HistorySessions({
  apiBase,
  engineId,
  manualRefresh,
  onOpen,
}: Readonly<{
  apiBase: string
  engineId: string
  manualRefresh: boolean
  onOpen(): void
}>) {
  const { t, locale } = useTranslation()
  const [result, setResult] = useState<
    Omit<EngineHistoryPage, "sessions"> & {
      sessions: (EngineHistorySession & {
        historyAccess: EngineHistoryAccess
      })[]
      repeatedCursor: boolean
    }
  >()
  const [page, setPage] = useState<{ cursor?: string; refresh?: true }>({})
  const visitedCursors = useRef(new Set<string>())
  const [loading, setLoading] = useState(true)
  const [listError, setListError] = useState<string>()
  const [openError, setOpenError] = useState<string>()
  const [opening, setOpening] = useState<string>()
  const openRequest = useRef<string | undefined>(undefined)
  useLayoutEffect(
    () => () => {
      openRequest.current = undefined
    },
    [],
  )
  useEffect(() => {
    let current = true
    void getAppRpcClient(apiBase)
      .request("engineHistory/list", { engineId, ...page })
      .then(
        (response) => {
          if (!current) return
          if (page.cursor !== undefined) visitedCursors.current.add(page.cursor)
          const repeatedCursor =
            response.nextCursor !== undefined &&
            visitedCursors.current.has(response.nextCursor)
          setResult((previous) => {
            const prior =
              page.cursor === undefined ? [] : (previous?.sessions ?? [])
            const sessions = new Map(prior.map((row) => [row.historyId, row]))
            for (const row of response.sessions)
              sessions.set(row.historyId, {
                ...row,
                historyAccess: response.historyAccess,
              })
            return {
              ...response,
              sessions: [...sessions.values()],
              repeatedCursor,
            }
          })
          setLoading(false)
        },
        (cause: unknown) => {
          if (!current) return
          setListError(cause instanceof Error ? cause.message : String(cause))
          setLoading(false)
        },
      )
    return () => {
      current = false
    }
  }, [engineId, apiBase, page])
  function load(cursor?: string) {
    if (cursor === undefined) {
      setResult(undefined)
      visitedCursors.current.clear()
    }
    setListError(undefined)
    setOpenError(undefined)
    setLoading(true)
    setPage({
      ...(cursor === undefined ? {} : { cursor }),
      ...(manualRefresh ? { refresh: true } : {}),
    })
  }
  async function open(historyId: string) {
    if (openRequest.current !== undefined) return
    openRequest.current = historyId
    setOpening(historyId)
    setOpenError(undefined)
    try {
      const session = await getAppRpcClient(apiBase).request(
        "engineHistory/open",
        { engineId, historyId },
      )
      if (openRequest.current !== historyId) return
      useSidebarStore.getState().applyEngineSummary(session)
      onOpen()
      void selectEngineSession(session)
    } catch (cause) {
      if (openRequest.current === historyId)
        setOpenError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (openRequest.current === historyId) {
        openRequest.current = undefined
        setOpening(undefined)
      }
    }
  }
  const error =
    listError ??
    openError ??
    (result?.repeatedCursor
      ? t("The engine repeated a history page.")
      : undefined)
  const commonAccess =
    result?.sessions[0]?.historyAccess ?? result?.historyAccess
  const mixedAccess = result?.sessions.some(
    (row) => row.historyAccess !== commonAccess,
  )
  const resumeHint = t(
    "The engine resumes its context. Earlier messages appear if the engine sends them.",
  )
  return (
    <>
      {result?.needsRefresh && (
        <div
          role="status"
          className="mb-2 flex items-center justify-between gap-2 text-sm text-muted-foreground"
        >
          <span>{t("History not fetched yet")}</span>
          <Button
            variant="outline"
            size="sm"
            disabled={loading || opening !== undefined}
            onClick={() => load()}
          >
            <RefreshCw size={13} aria-hidden="true" />
            {t("Refresh")}
          </Button>
        </div>
      )}
      {!result?.needsRefresh && !mixedAccess && commonAccess === "list" && (
        <div className="mb-2">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-0.5 text-xs text-muted-foreground">
            <Eye size={12} aria-hidden="true" />
            {t("Browse only")}
          </span>
        </div>
      )}
      {!mixedAccess && commonAccess === "resume" && (
        <p className="mb-2 text-sm text-muted-foreground">{resumeHint}</p>
      )}
      {result && (
        <ul
          aria-label={t("Available conversations")}
          className="max-h-[50vh] overflow-y-auto"
        >
          {result.sessions.map((row) => {
            const title = row.title?.trim() || t("Untitled session")
            const browseOnly =
              row.historyAccess === "list" && !row.localSessionId
            const accessHint =
              mixedAccess &&
              (row.historyAccess === "resume"
                ? resumeHint
                : browseOnly && t("Browse only"))
            const updated =
              row.updatedAt &&
              new Date(row.updatedAt).toLocaleString(locale, {
                dateStyle: "medium",
                timeStyle: "short",
              })
            return (
              <li key={row.historyId}>
                <button
                  type="button"
                  aria-label={title}
                  aria-description={[
                    row.cwd,
                    updated,
                    row.localSessionId && t("In workbench"),
                    accessHint,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  className="search-result disabled:opacity-60"
                  disabled={opening !== undefined || browseOnly}
                  onClick={() => void open(row.historyId)}
                >
                  <span className="flex items-baseline justify-between gap-3">
                    <span className="truncate font-medium" title={title}>
                      {title}
                    </span>
                    {row.localSessionId && (
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {t("In workbench")}
                      </span>
                    )}
                  </span>
                  <span
                    className="mt-1 block truncate text-xs text-muted-foreground"
                    title={row.cwd}
                  >
                    {row.cwd}
                  </span>
                  {row.updatedAt && (
                    <time
                      dateTime={row.updatedAt}
                      className="block text-xs text-muted-foreground"
                    >
                      {updated}
                    </time>
                  )}
                  {accessHint && (
                    <span className="block text-xs text-muted-foreground">
                      {accessHint}
                    </span>
                  )}
                </button>
              </li>
            )
          })}
        </ul>
      )}
      {!loading &&
        !listError &&
        !result?.needsRefresh &&
        result?.sessions.length === 0 &&
        result.nextCursor === undefined && (
          <p role="status" className="text-sm text-muted-foreground">
            {t("No conversations in this engine.")}
          </p>
        )}
      {(loading || opening) && (
        <p role="status" className="py-2 text-sm text-muted-foreground">
          {opening ? t("Opening conversation…") : t("Loading sessions…")}
        </p>
      )}
      {error && (
        <p role="alert" className="py-2 text-sm text-destructive">
          {error}
        </p>
      )}
      {listError ? (
        <Button variant="outline" size="sm" onClick={() => load(page.cursor)}>
          {t("Retry")}
        </Button>
      ) : openError || result?.repeatedCursor || (manualRefresh && !loading) ? (
        <Button
          variant="outline"
          size="sm"
          disabled={opening !== undefined}
          onClick={() => load()}
        >
          {t("Refresh history")}
        </Button>
      ) : null}
      {!error && result?.nextCursor !== undefined && !loading && (
        <Button
          variant="outline"
          size="sm"
          disabled={opening !== undefined}
          onClick={() => load(result.nextCursor)}
        >
          {t(
            manualRefresh
              ? "Fetch more from engine"
              : "Load more conversations",
          )}
        </Button>
      )}
    </>
  )
}
