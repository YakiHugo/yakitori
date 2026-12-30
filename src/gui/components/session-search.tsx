import {
  ListFilter,
  Loader2,
  Search,
  Settings,
  SquarePen,
  X,
} from "lucide-react"
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import type { RpcMethodResponses } from "../../protocol/rpc-methods.ts"
import type { WorkbenchSession } from "../../protocol/workbench.ts"
import { literalMatches } from "../../shared/literal-matches.ts"
import { compareRecentSessions } from "../../shared/session-order.ts"
import type { Message } from "../i18n/messages.ts"
import { translate, useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import {
  selectEngineSession,
  startNewEngineSession,
  useEngineStore,
} from "../store/engine-store.ts"
import {
  useSessionStore,
  useSidebarStore,
  useUiOverlayStore,
} from "../store/renderer-stores.ts"
import { EngineIcon, sessionEngineIdentity } from "./engine-icon.tsx"
import { SidebarDialog } from "./sidebar-surfaces.tsx"

const recentSessionLimit = 8

type SearchScope = "all" | "chats" | "tools" | "actions"

const scopes: readonly Readonly<{ id: SearchScope; label: Message }>[] = [
  { id: "all", label: "All" },
  { id: "chats", label: "Chats" },
  { id: "tools", label: "Tools" },
  { id: "actions", label: "Actions" },
]

type SessionEntry =
  | RpcMethodResponses["workbench/search"]["data"][number]
  | Readonly<{ session: WorkbenchSession }>

type QuickAction = Readonly<{
  id: string
  label: string
  keywords: string
  shortcut: string
  icon: ReactNode
  run(): void
}>

type PaletteItem =
  | Readonly<{ kind: "action"; action: QuickAction }>
  | Readonly<{ kind: "session"; entry: SessionEntry }>

function HighlightedText({
  text,
  term,
}: Readonly<{ text: string; term: string }>) {
  if (!term) return text
  const ranges = literalMatches(text, term, 8)
  if (ranges.length === 0) return text
  const parts: ReactNode[] = []
  let cursor = 0
  for (const range of ranges) {
    if (range.start > cursor) parts.push(text.slice(cursor, range.start))
    parts.push(
      <mark key={range.start} className="search-result-mark">
        {text.slice(range.start, range.end)}
      </mark>,
    )
    cursor = range.end
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return parts
}

export function SessionSearch({
  onClose,
  onOpenActivity,
}: Readonly<{ onClose(): void; onOpenActivity?(): void }>) {
  const { t } = useTranslation()
  const apiBase = useSessionStore((state) => state.apiBase)
  const selectSession = useSessionStore((state) => state.selectSession)
  const projects = useSidebarStore((state) => state.projects)
  const sessionsById = useSidebarStore((state) => state.sessionsById)
  const engines = useEngineStore((state) => state.engines)
  const [query, setQuery] = useState("")
  const [scope, setScope] = useState<SearchScope>("all")
  const [result, setResult] = useState<RpcMethodResponses["workbench/search"]>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>()
  const [active, setActive] = useState(0)
  const revision = useRef(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLElement>(null)
  const term = query.trim()
  const toolActivity = scope === "tools"
  const needsSearch = term !== "" && scope !== "actions"

  const quickActions = useMemo<readonly QuickAction[]>(
    () => [
      {
        id: "new-session",
        label: t("New session"),
        keywords: "new session chat 新建会话 新聊天",
        shortcut: "⌘N",
        icon: <SquarePen size={15} />,
        run: () => startNewEngineSession(),
      },
      {
        id: "activity-view",
        label: t("Activity view"),
        keywords: "activity view filter 活动视图",
        shortcut: "⌥⌘U",
        icon: <ListFilter size={15} />,
        run: () => {
          if (onOpenActivity) onOpenActivity()
          else useSidebarStore.getState().toggleActivityView()
        },
      },
      {
        id: "settings",
        label: t("Settings"),
        keywords: "settings preferences 设置 偏好",
        shortcut: "⌘,",
        icon: <Settings size={15} />,
        run: () => useUiOverlayStore.getState().openSettings(),
      },
    ],
    [t, onOpenActivity],
  )

  const visibleActions = useMemo(() => {
    if (scope !== "all" && scope !== "actions") return []
    if (term === "") return quickActions
    return quickActions.filter(
      (action) =>
        literalMatches(action.label, term, 1).length > 0 ||
        literalMatches(action.keywords, term, 1).length > 0,
    )
  }, [quickActions, scope, term])

  const recentEntries = useMemo<readonly SessionEntry[]>(
    () =>
      [...sessionsById.values()]
        .filter((session) => !session.archived)
        .sort(compareRecentSessions)
        .slice(0, recentSessionLimit)
        .map((session) => ({ session })),
    [sessionsById],
  )

  const fetchPage = useCallback(
    async (requestRevision: number, cursor?: string) => {
      setLoading(true)
      setError(undefined)
      try {
        const response = await getAppRpcClient(apiBase).request(
          "workbench/search",
          {
            searchTerm: term,
            ...(toolActivity ? { toolActivity: true } : {}),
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
    [apiBase, term, toolActivity],
  )

  useEffect(() => {
    const requestRevision = ++revision.current
    setResult(undefined)
    setActive(0)
    setError(undefined)
    setLoading(needsSearch)
    if (!needsSearch) return
    const timer = window.setTimeout(() => void fetchPage(requestRevision), 180)
    return () => {
      window.clearTimeout(timer)
      revision.current += 1
    }
  }, [needsSearch, fetchPage])

  const sessionEntries: readonly SessionEntry[] =
    scope === "actions"
      ? []
      : term === ""
        ? scope === "tools"
          ? []
          : recentEntries
        : (result?.data ?? [])

  const items = useMemo<readonly PaletteItem[]>(
    () => [
      ...visibleActions.map(
        (action): PaletteItem => ({ kind: "action", action }),
      ),
      ...sessionEntries.map(
        (entry): PaletteItem => ({ kind: "session", entry }),
      ),
    ],
    [visibleActions, sessionEntries],
  )

  const activeIndex = items.length === 0 ? 0 : Math.min(active, items.length - 1)

  const open = (index: number) => {
    const item = items[index]
    if (!item) return
    if (item.kind === "action") {
      onClose()
      item.action.run()
      return
    }
    const match = item.entry
    if ("engineId" in match.session) {
      onClose()
      useSidebarStore.getState().revealSession(match.session)
      void selectEngineSession(match.session)
      return
    }
    const { session } = match
    const location = "location" in match ? match.location : undefined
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

  const selectScope = (nextScope: SearchScope) => {
    if ((nextScope === "tools") !== toolActivity) revision.current += 1
    setScope(nextScope)
    setActive(0)
    inputRef.current?.focus()
  }

  const showNoSessionMatches =
    needsSearch && !loading && !error && sessionEntries.length === 0

  return (
    <SidebarDialog
      title={t("Search sessions")}
      onClose={onClose}
      showHeader={false}
      className="search-palette"
    >
      <div className="search-palette-input-bar">
        {loading ? (
          <Loader2
            size={16}
            className="shrink-0 animate-spin text-muted-foreground"
            aria-hidden="true"
          />
        ) : (
          <Search
            size={16}
            className="shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
        )}
        <input
          ref={inputRef}
          aria-label={t("Search sessions")}
          data-autofocus
          placeholder={t("Search titles, messages, and actions")}
          value={query}
          onChange={(event) => {
            if (event.target.value.trim() !== term) revision.current += 1
            setQuery(event.target.value)
          }}
          className="search-palette-input"
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === "Tab") {
              event.preventDefault()
              const currentIndex = scopes.findIndex((item) => item.id === scope)
              const delta = event.shiftKey ? -1 : 1
              const next =
                scopes[(currentIndex + delta + scopes.length) % scopes.length]
              if (next) selectScope(next.id)
              return
            }
            if (event.key === "Enter") {
              event.preventDefault()
              open(activeIndex)
              return
            }
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              if (items.length === 0) return
              event.preventDefault()
              const index = Math.max(
                0,
                Math.min(
                  items.length - 1,
                  activeIndex + (event.key === "ArrowDown" ? 1 : -1),
                ),
              )
              setActive(index)
              listRef.current
                ?.querySelector<HTMLElement>(`[data-palette-index="${index}"]`)
                ?.scrollIntoView({ block: "nearest" })
            }
          }}
        />
        {query !== "" ? (
          <button
            type="button"
            aria-label={t("Clear search")}
            className="search-palette-clear"
            onClick={() => {
              revision.current += 1
              setQuery("")
              inputRef.current?.focus()
            }}
          >
            <X size={14} />
          </button>
        ) : (
          <kbd className="search-palette-kbd">Esc</kbd>
        )}
      </div>

      <section
        ref={listRef}
        className="search-palette-body"
        aria-label={t("Search results")}
      >
        {visibleActions.length > 0 ? (
          <div className="search-palette-group">
            <p className="search-palette-heading">{t("Quick actions")}</p>
            {visibleActions.map((action, index) => (
              <button
                type="button"
                key={action.id}
                data-palette-index={index}
                data-active={index === activeIndex}
                onMouseEnter={() => setActive(index)}
                onClick={() => open(index)}
                className="search-result"
              >
                <span className="search-result-line">
                  <span className="search-result-leading" aria-hidden="true">
                    {action.icon}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-medium">
                    <HighlightedText text={action.label} term={term} />
                  </span>
                  <kbd className="search-palette-kbd">{action.shortcut}</kbd>
                </span>
              </button>
            ))}
          </div>
        ) : null}

        {sessionEntries.length > 0 ? (
          <div className="search-palette-group">
            <p className="search-palette-heading">
              {term === ""
                ? t("Recent sessions")
                : scope === "tools"
                  ? t("Tools")
                  : t("Chats")}
            </p>
            {sessionEntries.map((match, offset) => {
              const index = visibleActions.length + offset
              const session = match.session
              const engine = sessionEngineIdentity(session, engines)
              const title = session.title ?? t("Untitled session")
              const snippet = "snippet" in match ? match.snippet : undefined
              const location = "location" in match ? match.location : undefined
              const showSnippet =
                snippet !== undefined &&
                snippet !== "" &&
                (location !== undefined ||
                  scope === "tools" ||
                  snippet.trim() !== title.trim())
              const projectName = projects.find(
                (project) => project.id === session.projectId,
              )?.name
              return (
                <button
                  type="button"
                  key={session.id}
                  data-palette-index={index}
                  data-active={index === activeIndex}
                  onMouseEnter={() => setActive(index)}
                  onClick={() => open(index)}
                  className="search-result"
                >
                  <span className="search-result-line">
                    <span className="search-result-leading">
                      <EngineIcon engine={engine} title={engine.label} />
                    </span>
                    <span className="min-w-0 flex-1 truncate font-medium">
                      <HighlightedText text={title} term={term} />
                    </span>
                    {session.archived ? (
                      <span className="search-result-badge">
                        {t("Archived")}
                      </span>
                    ) : null}
                    {projectName ? (
                      <span className="search-result-project">
                        {projectName}
                      </span>
                    ) : null}
                  </span>
                  {showSnippet ? (
                    <span className="search-result-snippet">
                      <HighlightedText text={snippet} term={term} />
                    </span>
                  ) : null}
                </button>
              )
            })}
          </div>
        ) : null}

        {loading && sessionEntries.length === 0 ? (
          <p role="status" className="search-palette-status">
            {t("Searching…")}
          </p>
        ) : error ? (
          <div className="search-palette-empty">
            <p role="status" className="search-palette-status">
              {error}
            </p>
            <button
              type="button"
              className="sidebar-row mt-1.5"
              onClick={() => void fetchPage(++revision.current)}
            >
              {t("Retry search")}
            </button>
          </div>
        ) : showNoSessionMatches ? (
          <p role="status" className="search-palette-status">
            {t("No matching sessions")}
          </p>
        ) : scope === "actions" &&
          term !== "" &&
          visibleActions.length === 0 ? (
          <p role="status" className="search-palette-status">
            {t("No matching actions")}
          </p>
        ) : null}

        {result?.unavailableSessionCount ? (
          <p className="search-palette-note">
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

        {result?.nextCursor && scope !== "actions" ? (
          <div className="px-2 pb-1">
            <button
              type="button"
              disabled={loading}
              className="sidebar-row w-full justify-center text-xs text-muted-foreground"
              onClick={() =>
                void fetchPage(revision.current, result.nextCursor)
              }
            >
              {t("Show more results")}
            </button>
          </div>
        ) : null}
      </section>

      <footer className="search-palette-footer">
        <div
          role="tablist"
          aria-label={t("Search sessions")}
          className="search-palette-tabs"
        >
          {scopes.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={scope === item.id}
              data-active={scope === item.id}
              className="search-palette-tab"
              onClick={() => selectScope(item.id)}
            >
              {t(item.label)}
            </button>
          ))}
        </div>
        <div className="search-palette-hints" aria-hidden="true">
          <span className="search-palette-hint">
            <kbd className="search-palette-kbd">↑↓</kbd>
            {t("Navigate")}
          </span>
          <span className="search-palette-hint">
            <kbd className="search-palette-kbd">⏎</kbd>
            {t("Open")}
          </span>
        </div>
      </footer>
    </SidebarDialog>
  )
}
