import { CircleAlert, Ellipsis, LoaderCircle, Plus, X } from "lucide-react"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import type { ApiSideChatSummary } from "../../protocol/application.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import {
  hasUnreadReply,
  useSessionReadStore,
} from "../store/session-read-store.ts"
import type { WorkspaceTab } from "../store/workspace-store.ts"
import { spinActivityIcon } from "./activity-motion.ts"
import { UnreadDot } from "./session-status.tsx"
import { workspaceTabPresentation } from "./workspace-views.ts"

export function WorkspaceTabStrip({
  tabs,
  activeId,
  onActivate,
  onClose,
  onNewTab,
  sideChats = [],
  onManageChat,
}: Readonly<{
  tabs: readonly WorkspaceTab[]
  activeId: string
  onActivate: (id: string) => void
  onClose: (tab: WorkspaceTab) => void
  onNewTab: () => void
  sideChats?: readonly ApiSideChatSummary[]
  onManageChat?(id: string, action: "promote" | "delete"): void
}>) {
  const { t } = useTranslation()
  const apiBase = useSessionStore((state) => state.apiBase)
  const reads = useSessionReadStore((state) => state.readSeqs)
  const [menu, setMenu] = useState<string>()
  const actions = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!menu) return
    actions.current?.querySelector("button")?.focus()
    const close = (event: PointerEvent) => {
      if (
        event.target instanceof Element &&
        !event.target.closest("[data-side-chat-actions]")
      )
        setMenu(undefined)
    }
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        setMenu(undefined)
        document.getElementById(`workspace-tab-${menu}`)?.focus()
      }
    }
    document.addEventListener("pointerdown", close)
    document.addEventListener("keydown", dismissOnEscape)
    return () => {
      document.removeEventListener("pointerdown", close)
      document.removeEventListener("keydown", dismissOnEscape)
    }
  }, [menu])
  const selectedTab = useRef<HTMLDivElement>(null)
  const launcherActive = tabs.some(
    (tab) => tab.id === activeId && tab.kind === "launcher",
  )

  useLayoutEffect(() => {
    const tab = selectedTab.current
    const strip = tab?.parentElement
    if (!activeId || !tab || !strip) return
    const reveal = () =>
      tab.scrollIntoView({ block: "nearest", inline: "nearest" })
    reveal()
    const resize = new ResizeObserver(reveal)
    resize.observe(strip)
    return () => resize.disconnect()
  }, [activeId])

  return (
    <div className="workspace-tab-strip">
      <div
        className="workspace-tabs"
        role="tablist"
        aria-label={t("Workspace views")}
      >
        {tabs.map((tab, index) => {
          const { id } = tab
          const {
            label: fallback,
            icon: Icon,
            title,
          } = workspaceTabPresentation(tab, t)
          const child =
            tab.kind === "chat" && tab.sourceSessionId
              ? tab.sessionId
              : undefined
          const activity = child
            ? sideChats.find((item) => item.id === child)
            : undefined
          const label = activity?.title ?? fallback
          const running =
            activity?.running || (tab.kind === "chat" && tab.running)
          const status = running
            ? t("Running")
            : activity?.lastTurnStatus === "failed"
              ? t("Failed")
              : undefined
          const unread =
            activity && !status && hasUnreadReply(reads, apiBase, activity)
          const selected = id === activeId
          return (
            <div
              key={id}
              ref={selected ? selectedTab : undefined}
              className="workspace-tab"
              data-active={selected}
            >
              <button
                id={`workspace-tab-${id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`workspace-content-${id}`}
                tabIndex={selected ? 0 : -1}
                title={title ?? label}
                onContextMenu={(event) => {
                  if (child) {
                    event.preventDefault()
                    setMenu(id)
                  }
                }}
                onClick={() => {
                  setMenu(undefined)
                  onActivate(id)
                }}
                onKeyDown={(event) => {
                  const next =
                    event.key === "ArrowRight"
                      ? (index + 1) % tabs.length
                      : event.key === "ArrowLeft"
                        ? (index + tabs.length - 1) % tabs.length
                        : event.key === "Home"
                          ? 0
                          : event.key === "End"
                            ? tabs.length - 1
                            : undefined
                  const entry = next === undefined ? undefined : tabs[next]
                  if (!entry) return
                  event.preventDefault()
                  onActivate(entry.id)
                  document.getElementById(`workspace-tab-${entry.id}`)?.focus()
                }}
              >
                <Icon size={14} aria-hidden="true" />
                {unread && <UnreadDot />}
                {status && (
                  <span
                    className={
                      running ? "text-muted-foreground" : "text-destructive"
                    }
                    role="img"
                    aria-label={status}
                    title={status}
                  >
                    {running ? (
                      <LoaderCircle
                        ref={spinActivityIcon}
                        size={13}
                        aria-hidden
                      />
                    ) : (
                      <CircleAlert size={13} aria-hidden />
                    )}
                  </span>
                )}
                <span>
                  {label}
                  {tab.kind === "file" && tab.dirty ? " •" : ""}
                </span>
              </button>
              {child && selected && (
                <button
                  type="button"
                  data-side-chat-actions
                  aria-label={t("Side chat actions")}
                  aria-expanded={menu === id}
                  onClick={() => setMenu(menu === id ? undefined : id)}
                >
                  <Ellipsis size={13} />
                </button>
              )}
              {child && menu === id && (
                <div
                  ref={actions}
                  data-side-chat-actions
                  className="side-chat-tab-menu"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setMenu(undefined)
                      onManageChat?.(child, "promote")
                    }}
                  >
                    {t("Move to main conversations")}
                  </button>
                  <button
                    type="button"
                    disabled={
                      !!activity?.running ||
                      (tab.kind === "chat" && !!tab.running)
                    }
                    onClick={() => {
                      setMenu(undefined)
                      onManageChat?.(child, "delete")
                    }}
                  >
                    {t("Delete")}
                  </button>
                </div>
              )}
              <button
                type="button"
                className="workspace-tab-close"
                aria-label={t("Close {0}", label)}
                tabIndex={selected ? 0 : -1}
                onClick={() => onClose(tab)}
              >
                <X size={13} />
              </button>
            </div>
          )
        })}
      </div>
      {(tabs.length > 1 || !launcherActive) && (
        <button
          type="button"
          className="sidebar-icon workspace-add-tab"
          aria-label={t("Add workspace tab")}
          title={t("New tab")}
          onClick={onNewTab}
        >
          <Plus size={17} />
        </button>
      )}
    </div>
  )
}
