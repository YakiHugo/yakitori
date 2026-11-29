import { Search } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import type { ApiSearchSessionsResponse } from "../../protocol/application.ts"
import type { EngineSessionSearchResult } from "../../protocol/engine.ts"
import { translate, useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { selectEngineSession, useEngineStore } from "../store/engine-store.ts"
import { useSessionStore, useSidebarStore } from "../store/renderer-stores.ts"
import { SidebarDialog } from "./sidebar-surfaces.tsx"

export function SessionSearch({ onClose }: Readonly<{ onClose(): void }>) {
  const { t } = useTranslation()
  const apiBase = useSessionStore((state) => state.apiBase)
  const selectSession = useSessionStore((state) => state.selectSession)
  const projects = useSidebarStore((state) => state.projects)
  const engines = useEngineStore((state) => state.engines)
  const observedAvailable = useEngineStore((state) => state.sessions.length > 0)
  const [query, setQuery] = useState("")
  const [archived, setArchived] = useState(false)
  const [result, setResult] = useState<ApiSearchSessionsResponse>()
  const [observed, setObserved] = useState<EngineSessionSearchResult>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>()
  const [active, setActive] = useState(0)
  const revision = useRef(0)
  const list = useRef<HTMLElement>(null)
  const term = query.trim()
  const fetchPage = useCallback(
    async (
      requestRevision: number,
      page?: { native?: string; observed?: number },
    ) => {
      setLoading(true)
      setError(undefined)
      try {
        const rpc = getAppRpcClient(apiBase)
        const [response, engineResponse] = await Promise.all([
          page === undefined || page.native !== undefined
            ? rpc.request("session/search", {
                searchTerm: term,
                archived,
                ...(page?.native === undefined ? {} : { cursor: page.native }),
              })
            : undefined,
          observedAvailable &&
          !archived &&
          (page === undefined || page.observed !== undefined)
            ? rpc.request("engineSession/search", {
                term,
                ...(page?.observed === undefined
                  ? {}
                  : { offset: page.observed }),
              })
            : undefined,
        ])
        if (revision.current !== requestRevision) return
        if (page === undefined) setActive(0)
        if (response !== undefined)
          setResult((previous) => ({
            ...response,
            data:
              page === undefined
                ? response.data
                : [...(previous?.data ?? []), ...response.data],
          }))
        if (engineResponse !== undefined)
          setObserved((previous) => ({
            ...engineResponse,
            matches:
              page === undefined
                ? engineResponse.matches
                : [
                    ...(previous?.matches ?? []),
                    ...engineResponse.matches.filter(
                      (match) =>
                        !previous?.matches.some(
                          (prior) =>
                            prior.engineSession.id === match.engineSession.id,
                        ),
                    ),
                  ],
          }))
      } catch (cause) {
        if (revision.current === requestRevision)
          setError(
            cause instanceof Error
              ? cause.message
              : translate("Search failed."),
          )
      } finally {
        if (revision.current === requestRevision) setLoading(false)
      }
    },
    [apiBase, term, archived, observedAvailable],
  )
  useEffect(() => {
    const requestRevision = ++revision.current
    setResult(undefined)
    setObserved(undefined)
    setActive(0)
    setError(undefined)
    setLoading(term !== "")
    if (term === "") return
    const timer = window.setTimeout(() => void fetchPage(requestRevision), 180)
    return () => {
      window.clearTimeout(timer)
      revision.current += 1
    }
  }, [term, fetchPage])
  const results = [...(result?.data ?? []), ...(observed?.matches ?? [])]
  const open = (index: number) => {
    const match = results[index]
    if (!match) return
    if ("engineSession" in match) {
      onClose()
      void selectEngineSession(match.engineSession)
      return
    }
    const { session, location } = match
    onClose()
    if (location === undefined) void selectSession(session.id, session)
    else
      useSessionStore.setState({
        historyMatch: {
          sessionId: session.id,
          location,
          ...(session.title === undefined ? {} : { title: session.title }),
          summary: session,
        },
      })
  }
  return (
    <SidebarDialog title={t("Search sessions")} onClose={onClose}>
      <div className="mb-3 flex items-center gap-2 rounded-lg border px-3">
        <Search size={16} className="text-muted-foreground" />
        <input
          aria-label={t("Search sessions")}
          data-autofocus
          placeholder={t("Search titles and messages")}
          value={query}
          onChange={(event) => {
            if (event.target.value.trim() !== term) revision.current += 1
            setQuery(event.target.value)
          }}
          className="h-10 min-w-0 flex-1 bg-transparent text-sm outline-none"
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === "Enter") {
              event.preventDefault()
              open(active)
            }
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault()
              const index = Math.max(
                0,
                Math.min(
                  results.length - 1,
                  active + (event.key === "ArrowDown" ? 1 : -1),
                ),
              )
              setActive(index)
              list.current?.children[index]?.scrollIntoView({
                block: "nearest",
              })
            }
          }}
        />
      </div>
      <label className="mb-3 flex items-center gap-2 text-xs text-muted-foreground">
        <input
          type="checkbox"
          checked={archived}
          onChange={(event) => {
            revision.current += 1
            setArchived(event.target.checked)
          }}
        />
        {t("Search archived conversations")}
      </label>
      <section
        ref={list}
        className="max-h-[50vh] overflow-y-auto"
        aria-label={t("Search results")}
      >
        {results.map((match, index) => {
          const session =
            "engineSession" in match ? match.engineSession : match.session
          return (
            <button
              type="button"
              key={session.id}
              data-active={index === active}
              onMouseEnter={() => setActive(index)}
              onClick={() => open(index)}
              className="search-result"
            >
              <span className="block truncate font-medium">
                {session.title ?? t("Untitled session")}
              </span>
              <span className="mt-1 block truncate text-xs text-muted-foreground">
                {match.snippet}
              </span>
              <span className="mt-1 block text-[11px] text-muted-foreground">
                {"engineSession" in match
                  ? (engines.find(
                      (engine) => engine.id === match.engineSession.engineId,
                    )?.label ?? t("External engine"))
                  : (projects.find(
                      (project) => project.id === session.projectId,
                    )?.name ?? t("No project"))}
              </span>
            </button>
          )
        })}
      </section>
      <p role="status" className="mt-3 text-xs text-muted-foreground">
        {loading
          ? t("Searching…")
          : (error ??
            (term === ""
              ? t(
                  "Find a session by its title or a phrase from the conversation.",
                )
              : results.length === 0
                ? observed?.nextOffset === undefined
                  ? t("No matching sessions")
                  : t("Search more sessions")
                : t("↑ ↓ to navigate · Enter to open")))}
      </p>
      {result?.unavailableSessionCount ? (
        <p className="mt-2 text-xs text-muted-foreground">
          {result.unavailableSessionCount === 1
            ? t(
                "Partial results · 1 conversation could not be searched because saved history could not be read.",
              )
            : t(
                "Partial results · {0} conversations could not be searched because saved history could not be read.",
                result.unavailableSessionCount,
              )}
        </p>
      ) : null}
      {error && (
        <button
          type="button"
          className="sidebar-row mt-2"
          onClick={() => void fetchPage(++revision.current)}
        >
          {t("Retry search")}
        </button>
      )}
      {(result?.nextCursor || observed?.nextOffset !== undefined) && (
        <button
          type="button"
          disabled={loading}
          className="sidebar-row mt-2"
          onClick={() =>
            void fetchPage(revision.current, {
              ...(result?.nextCursor === undefined
                ? {}
                : { native: result.nextCursor }),
              ...(observed?.nextOffset === undefined
                ? {}
                : { observed: observed.nextOffset }),
            })
          }
        >
          {t("Show more results")}
        </button>
      )}
    </SidebarDialog>
  )
}
