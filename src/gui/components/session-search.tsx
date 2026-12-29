import { Search } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import type { RpcMethodResponses } from "../../protocol/rpc-methods.ts"
import { translate, useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { selectEngineSession, useEngineStore } from "../store/engine-store.ts"
import { useSessionStore, useSidebarStore } from "../store/renderer-stores.ts"
import { EngineIcon, sessionEngineIdentity } from "./engine-icon.tsx"
import { SidebarDialog } from "./sidebar-surfaces.tsx"

export function SessionSearch({ onClose }: Readonly<{ onClose(): void }>) {
  const { t } = useTranslation()
  const apiBase = useSessionStore((state) => state.apiBase)
  const selectSession = useSessionStore((state) => state.selectSession)
  const projects = useSidebarStore((state) => state.projects)
  const engines = useEngineStore((state) => state.engines)
  const [query, setQuery] = useState("")
  const [archived, setArchived] = useState(false)
  const [result, setResult] = useState<RpcMethodResponses["workbench/search"]>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>()
  const [active, setActive] = useState(0)
  const revision = useRef(0)
  const list = useRef<HTMLElement>(null)
  const term = query.trim()
  const fetchPage = useCallback(
    async (requestRevision: number, cursor?: string) => {
      setLoading(true)
      setError(undefined)
      try {
        const response = await getAppRpcClient(apiBase).request(
          "workbench/search",
          {
            searchTerm: term,
            archived,
            ...(cursor === undefined ? {} : { cursor }),
          },
        )
        if (revision.current !== requestRevision) return
        if (cursor === undefined) setActive(0)
        setResult((previous) => ({
          ...response,
          data:
            cursor === undefined
              ? response.data
              : [
                  ...new Map(
                    [...(previous?.data ?? []), ...response.data].map(
                      (match) => [match.session.id, match],
                    ),
                  ).values(),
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
    [apiBase, term, archived],
  )
  useEffect(() => {
    const requestRevision = ++revision.current
    setResult(undefined)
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
  const results = result?.data ?? []
  const open = (index: number) => {
    const match = results[index]
    if (!match) return
    if ("engineId" in match.session) {
      onClose()
      useSidebarStore.getState().revealSession(match.session)
      void selectEngineSession(match.session)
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
        {t("Include archived sessions")}
      </label>
      <section
        ref={list}
        className="max-h-[50vh] overflow-y-auto"
        aria-label={t("Search results")}
      >
        {results.map((match, index) => {
          const session = match.session
          const engine = sessionEngineIdentity(session, engines)
          return (
            <button
              type="button"
              key={session.id}
              data-active={index === active}
              onMouseEnter={() => setActive(index)}
              onClick={() => open(index)}
              className="search-result"
            >
              <span className="flex items-center gap-1.5">
                <span className="min-w-0 flex-1 truncate font-medium">
                  {session.title ?? t("Untitled session")}
                </span>
                <EngineIcon engine={engine} title={engine.label} />
              </span>
              <span className="mt-1 block truncate text-xs text-muted-foreground">
                {match.snippet}
              </span>
              <span className="mt-1 block text-[11px] text-muted-foreground">
                {projects.find((project) => project.id === session.projectId)
                  ?.name ?? t("No project")}
                {"engineId" in session && ` · ${engine.label}`}
              </span>
            </button>
          )
        })}
      </section>
      {loading || error || term !== "" ? (
        <p
          role="status"
          className={
            !loading && !error && results.length > 0
              ? "mt-3 text-[11px] text-muted-foreground/80"
              : "mt-3 text-xs text-muted-foreground"
          }
        >
          {loading
            ? t("Searching…")
            : (error ??
              (results.length === 0
                ? t("No matching sessions")
                : t("↑↓ Navigate · ⏎ Open")))}
        </p>
      ) : null}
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
      {result?.nextCursor && (
        <button
          type="button"
          disabled={loading}
          className="sidebar-row mt-2"
          onClick={() => void fetchPage(revision.current, result.nextCursor)}
        >
          {t("Show more results")}
        </button>
      )}
    </SidebarDialog>
  )
}
