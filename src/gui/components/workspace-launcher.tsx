import {
  ArrowUpRight,
  CircleAlert,
  Globe,
  LoaderCircle,
  Search,
  SquareArrowOutUpLeft,
  Trash2,
} from "lucide-react"
import { type Ref, useEffect, useState } from "react"
import type { ApiSideChatSummary } from "../../protocol/application.ts"
import { normalizeBrowserUrl } from "../../protocol/workspace-browser-url.ts"
import { translate, useTranslation } from "../i18n/use-translation.ts"
import { isUnmodifiedEscape } from "../lib/escape-key.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import {
  hasUnreadReply,
  useSessionReadStore,
} from "../store/session-read-store.ts"
import type { WorkspaceView } from "../store/workspace-store.ts"
import { spinActivityIcon } from "./activity-motion.ts"
import { FileGlyph } from "./file-glyph.tsx"
import { UnreadDot } from "./session-status.tsx"
import { useDeveloperPlugins, workspaceViews } from "./workspace-views.ts"
import "./workspace-launcher.css"

function addressCandidate(value: string) {
  const explicit =
    /^[a-z][a-z\d+.-]*:/i.test(value) ||
    /^(?:localhost|\[::1\]|\d+(?:\.\d+){3})(?::\d+)?(?:[/?#]|$)/i.test(value)
  const domain = /^[a-z\d-]+(?:\.[a-z\d-]+)+(?:[/?#]|$)/i.test(value)
  if (!explicit && !domain) return { explicit }
  try {
    return { explicit, url: normalizeBrowserUrl(value) }
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    return { explicit, addressError: explicit ? error.message : undefined }
  }
}

export function WorkspaceLauncher({
  active,
  apiBase,
  cwd,
  external,
  sideChats = [],
  onOpenChat,
  onManageChat,
  inputRef,
  onOpenView,
  onOpenFile,
  onOpenUrl,
}: Readonly<{
  active: boolean
  apiBase: string
  cwd: string | undefined
  external: boolean
  sideChats?: readonly ApiSideChatSummary[]
  onOpenChat?(chat: ApiSideChatSummary): void
  onManageChat?(id: string, action: "promote" | "delete"): void
  inputRef: Ref<HTMLInputElement> | undefined
  onOpenView: (view: WorkspaceView) => void
  onOpenFile: (path: string, cwd: string) => void
  onOpenUrl: (url: string) => void
}>) {
  const { t } = useTranslation()
  const plugins = useDeveloperPlugins()
  const canSearch = Boolean(plugins && cwd)
  const inputLabel = canSearch
    ? t("Search files or enter a URL")
    : t("Enter a URL")
  const readSeqs = useSessionReadStore((state) => state.readSeqs)
  const [query, setQuery] = useState("")
  const [search, setSearch] = useState<{
    term: string
    paths?: string[]
    error?: string
  }>()
  const term = query.trim()
  const { explicit, url, addressError } = addressCandidate(term)
  const searchTerm = canSearch && !explicit ? term : ""
  const result = search?.term === searchTerm ? search : undefined
  const searching = Boolean(searchTerm && !result)

  useEffect(() => {
    setSearch(undefined)
    if (!active || !cwd || !searchTerm) return
    let current = true
    const timer = window.setTimeout(() => {
      void getAppRpcClient(apiBase)
        .request("workspace/findFiles", { cwd, query: searchTerm, limit: 8 })
        .then(
          ({ paths }) => {
            if (current) setSearch({ term: searchTerm, paths })
          },
          (error: unknown) => {
            if (current)
              setSearch({
                term: searchTerm,
                error:
                  error instanceof Error
                    ? error.message
                    : translate("File search failed."),
              })
          },
        )
    }, 180)
    return () => {
      current = false
      window.clearTimeout(timer)
    }
  }, [active, apiBase, cwd, searchTerm])

  return (
    <div className="workspace-launcher">
      <form
        aria-label={canSearch ? t("Find files or open a URL") : inputLabel}
        onSubmit={(event) => {
          event.preventDefault()
          if (searching) return
          const path = result?.paths?.[0]
          if (path && cwd) onOpenFile(path, cwd)
          else if (url && !result?.error) onOpenUrl(url)
        }}
      >
        <label className="workspace-launcher-search">
          <Search size={16} aria-hidden="true" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (query && isUnmodifiedEscape(event.nativeEvent)) {
                event.preventDefault()
                setQuery("")
              }
            }}
            aria-label={inputLabel}
            placeholder={inputLabel}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        {term && (
          <div className="workspace-launcher-results">
            {searching && <p role="status">{t("Finding files…")}</p>}
            {(addressError || result?.error) && (
              <p role="alert">{addressError || result?.error}</p>
            )}
            {plugins &&
              !searching &&
              !addressError &&
              !result?.error &&
              !result?.paths?.length &&
              !url && (
                <p role="status">
                  {cwd
                    ? t("No matching files")
                    : t("Select a project to search files")}
                </p>
              )}
            {cwd &&
              result?.paths?.map((path) => (
                <button
                  key={path}
                  type="button"
                  title={path}
                  onClick={() => onOpenFile(path, cwd)}
                >
                  <FileGlyph path={path} />
                  <span>{path}</span>
                </button>
              ))}
            {url && (
              <button type="button" title={url} onClick={() => onOpenUrl(url)}>
                <Globe size={15} aria-hidden="true" />
                <span>{url}</span>
                <ArrowUpRight size={14} aria-hidden="true" />
              </button>
            )}
          </div>
        )}
      </form>
      {!term && (
        <section
          className="workspace-launcher-actions"
          aria-label={t("Open in workspace")}
        >
          {(["chat", "browser", "computer", "agents"] as const).map((view) => {
            const option = workspaceViews[view]
            if (external && "nativeOnly" in option) return null
            const Icon = option.icon
            return (
              <button
                key={view}
                type="button"
                onClick={() => onOpenView(view)}
              >
                <Icon size={18} aria-hidden="true" />
                <span>{t(option.label)}</span>
              </button>
            )
          })}
        </section>
      )}
      {!term && plugins && (
        <section
          className="workspace-launcher-plugins"
          aria-label={t("Developer tools")}
        >
          <h3>{t("Developer tools")}</h3>
          {Object.values(plugins).map(({ kind, action, icon: Icon }) => (
            <button
              key={kind}
              type="button"
              aria-label={t(action)}
              aria-keyshortcuts={kind === "files" ? "Meta+P Control+P" : undefined}
              disabled={!cwd}
              title={!cwd ? t("Select a project first") : undefined}
              onClick={() => onOpenView(kind)}
            >
              <Icon size={16} aria-hidden="true" />
              <span>{t(action)}</span>
              {kind === "files" && (
                <kbd>
                  {navigator.platform.startsWith("Mac") ? "⌘ P" : "Ctrl P"}
                </kbd>
              )}
            </button>
          ))}
        </section>
      )}
      {!term && sideChats.length > 0 && (
        <section
          className="side-chat-history"
          aria-label={t("Side chat history")}
        >
          <h3>{t("Side chat history")}</h3>
          {sideChats.map((chat) => {
            const title = chat.title ?? t("Side chat")
            const unread =
              !chat.running &&
              chat.lastTurnStatus !== "failed" &&
              hasUnreadReply(readSeqs, chat)
            return (
              <fieldset key={chat.id} aria-label={title}>
                <button
                  className="side-chat-history-title"
                  type="button"
                  title={title}
                  aria-label={title}
                  onClick={() => onOpenChat?.(chat)}
                >
                  {chat.running ? (
                    <span
                      className="side-chat-history-leading text-muted-foreground"
                      role="img"
                      aria-label={t("Running")}
                      title={t("Running")}
                    >
                      <LoaderCircle
                        ref={spinActivityIcon}
                        size={13}
                        aria-hidden="true"
                      />
                    </span>
                  ) : chat.lastTurnStatus === "failed" ? (
                    <span
                      className="side-chat-history-leading text-destructive"
                      role="img"
                      aria-label={t("Failed")}
                      title={t("Failed")}
                    >
                      <CircleAlert size={13} aria-hidden="true" />
                    </span>
                  ) : unread ? (
                    <span className="side-chat-history-leading">
                      <UnreadDot />
                    </span>
                  ) : null}
                  {title}
                </button>
                <button
                  type="button"
                  className="sidebar-icon"
                  title={t("Move to main conversations")}
                  aria-label={t("Move to main conversations")}
                  onClick={() => onManageChat?.(chat.id, "promote")}
                >
                  <SquareArrowOutUpLeft size={15} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="sidebar-icon side-chat-history-delete"
                  title={t("Delete")}
                  aria-label={t("Delete")}
                  disabled={chat.running}
                  onClick={() => onManageChat?.(chat.id, "delete")}
                >
                  <Trash2 size={15} aria-hidden="true" />
                </button>
              </fieldset>
            )
          })}
        </section>
      )}
    </div>
  )
}
