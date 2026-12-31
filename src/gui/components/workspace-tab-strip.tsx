import {
  CircleAlert,
  Copy,
  LoaderCircle,
  Plus,
  SquareArrowOutUpLeft,
  Trash2,
  X,
} from "lucide-react"
import {
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { createPortal } from "react-dom"
import type { ApiSideChatSummary } from "../../protocol/application.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { writeClipboardText } from "../lib/clipboard.ts"
import { isUnmodifiedEscape } from "../lib/escape-key.ts"
import { useNoticeStore } from "../store/notice-store.ts"
import {
  hasUnreadReply,
  useSessionReadStore,
} from "../store/session-read-store.ts"
import type { WorkspaceTab } from "../store/workspace-store.ts"
import { spinActivityIcon } from "./activity-motion.ts"
import { UnreadDot } from "./session-status.tsx"
import { workspaceTabPresentation } from "./workspace-views.ts"

type TabMenuState = Readonly<{
  tabId: string
  anchor: Readonly<{ x: number; y: number }>
}>

type TabMenuItem = Readonly<{
  id: string
  label: string
  icon?: ReactNode
  destructive?: boolean
  disabled?: boolean
  separatorBefore?: boolean
  action(): void
}>

export function WorkspaceTabStrip({
  tabs,
  activeId,
  onActivate,
  onClose,
  onCloseOthers,
  onNewTab,
  sideChats = [],
  onManageChat,
}: Readonly<{
  tabs: readonly WorkspaceTab[]
  activeId: string
  onActivate: (id: string) => void
  onClose: (tab: WorkspaceTab) => void
  onCloseOthers?: (tab: WorkspaceTab) => void
  onNewTab?: (() => void) | undefined
  sideChats?: readonly ApiSideChatSummary[]
  onManageChat?(id: string, action: "promote" | "delete"): void
}>) {
  const { t } = useTranslation()
  const reads = useSessionReadStore((state) => state.readSeqs)
  const [menu, setMenu] = useState<TabMenuState>()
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

  const menuTab = menu ? tabs.find((tab) => tab.id === menu.tabId) : undefined

  useEffect(() => {
    if (menu && !menuTab) setMenu(undefined)
  }, [menu, menuTab])

  const closeMenu = (restoreFocus = false) => {
    const tabId = menu?.tabId
    setMenu(undefined)
    if (restoreFocus && tabId)
      document.getElementById(`workspace-tab-${tabId}`)?.focus()
  }

  const copyPath = (path: string) => {
    void writeClipboardText(path).then(
      () => {
        useNoticeStore.getState().push({
          message: t("Copied path"),
          tone: "neutral",
          key: "copy-tab-path",
          autoDismissMs: 2500,
        })
      },
      () => {
        useNoticeStore.getState().push({
          message: t("Could not copy. Select the text and copy it manually."),
          tone: "error",
          key: "copy-tab-path",
          autoDismissMs: 4000,
        })
      },
    )
  }

  const menuItems = menuTab
    ? buildTabMenuItems({
        tab: menuTab,
        tabCount: tabs.length,
        sideChats,
        t,
        onCopyPath: copyPath,
        onClose,
        ...(onCloseOthers ? { onCloseOthers } : {}),
        ...(onManageChat ? { onManageChat } : {}),
      })
    : []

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
          const running = Boolean(
            activity?.running || (tab.kind === "chat" && tab.running),
          )
          const failed = !running && activity?.lastTurnStatus === "failed"
          const unread = Boolean(
            activity && !running && !failed && hasUnreadReply(reads, activity),
          )
          const selected = id === activeId
          const leading = running ? (
            <span
              className="workspace-tab-leading text-muted-foreground"
              role="img"
              aria-label={t("Running")}
              title={t("Running")}
            >
              <LoaderCircle ref={spinActivityIcon} size={13} aria-hidden />
            </span>
          ) : failed ? (
            <span
              className="workspace-tab-leading text-destructive"
              role="img"
              aria-label={t("Failed")}
              title={t("Failed")}
            >
              <CircleAlert size={13} aria-hidden />
            </span>
          ) : unread ? (
            <span className="workspace-tab-leading">
              <UnreadDot />
            </span>
          ) : (
            <span className="workspace-tab-leading">
              <Icon size={14} aria-hidden="true" />
              {(tab.kind === "file" || tab.kind === "config") && tab.dirty && (
                <span
                  className="workspace-tab-dirty-badge"
                  role="status"
                  aria-label={t("Unsaved changes")}
                  title={t("Unsaved changes")}
                />
              )}
            </span>
          )
          const openContextMenu = (
            event: ReactMouseEvent<HTMLButtonElement>,
          ) => {
            event.preventDefault()
            const rect = event.currentTarget.getBoundingClientRect()
            const synthetic = event.clientX === 0 && event.clientY === 0
            setMenu({
              tabId: id,
              anchor: synthetic
                ? { x: rect.left, y: rect.bottom + 4 }
                : { x: event.clientX, y: event.clientY },
            })
          }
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
                onContextMenu={openContextMenu}
                onClick={() => {
                  setMenu(undefined)
                  onActivate(id)
                }}
                onKeyDown={(event) => {
                  if (
                    event.key === "ContextMenu" ||
                    (event.key === "F10" && event.shiftKey)
                  ) {
                    event.preventDefault()
                    const rect = event.currentTarget.getBoundingClientRect()
                    setMenu({
                      tabId: id,
                      anchor: { x: rect.left, y: rect.bottom + 4 },
                    })
                    return
                  }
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
                {leading}
                <span className="workspace-tab-label">{label}</span>
              </button>
              <button
                type="button"
                className="workspace-tab-close"
                aria-label={t("Close {0}", label)}
                tabIndex={selected ? 0 : -1}
                onContextMenu={openContextMenu}
                onClick={() => onClose(tab)}
              >
                <X size={13} />
              </button>
            </div>
          )
        })}
      </div>
      {onNewTab && (tabs.length > 1 || !launcherActive) && (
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
      {menu && menuTab && (
        <TabContextMenu
          label={t("Tab actions")}
          anchor={menu.anchor}
          items={menuItems}
          onClose={closeMenu}
        />
      )}
    </div>
  )
}

function buildTabMenuItems({
  tab,
  tabCount,
  sideChats,
  t,
  onCopyPath,
  onClose,
  onCloseOthers,
  onManageChat,
}: Readonly<{
  tab: WorkspaceTab
  tabCount: number
  sideChats: readonly ApiSideChatSummary[]
  t: ReturnType<typeof useTranslation>["t"]
  onCopyPath: (path: string) => void
  onClose: (tab: WorkspaceTab) => void
  onCloseOthers?: (tab: WorkspaceTab) => void
  onManageChat?: (id: string, action: "promote" | "delete") => void
}>): TabMenuItem[] {
  const items: TabMenuItem[] = []
  const child =
    tab.kind === "chat" && tab.sourceSessionId ? tab.sessionId : undefined
  if (child) {
    const activity = sideChats.find((item) => item.id === child)
    const running = Boolean(
      activity?.running || (tab.kind === "chat" && tab.running),
    )
    items.push(
      {
        id: "promote",
        label: t("Move to main conversations"),
        icon: <SquareArrowOutUpLeft size={15} aria-hidden="true" />,
        action: () => onManageChat?.(child, "promote"),
      },
      {
        id: "delete",
        label: t("Delete"),
        icon: <Trash2 size={15} aria-hidden="true" />,
        destructive: true,
        disabled: running,
        action: () => onManageChat?.(child, "delete"),
      },
    )
  } else if (tab.kind === "file" || tab.kind === "skill") {
    const path = tab.path
    items.push({
      id: "copy-path",
      label: t("Copy path"),
      icon: <Copy size={15} aria-hidden="true" />,
      action: () => onCopyPath(path),
    })
  }
  const hasSpecific = items.length > 0
  items.push(
    {
      id: "close",
      label: t("Close"),
      icon: <X size={15} aria-hidden="true" />,
      separatorBefore: hasSpecific,
      action: () => onClose(tab),
    },
    {
      id: "close-others",
      label: t("Close other tabs"),
      disabled: tabCount <= 1 || !onCloseOthers,
      action: () => onCloseOthers?.(tab),
    },
  )
  return items
}

function TabContextMenu({
  label,
  anchor,
  items,
  onClose,
}: Readonly<{
  label: string
  anchor: Readonly<{ x: number; y: number }>
  items: readonly TabMenuItem[]
  onClose(restoreFocus?: boolean): void
}>) {
  const ref = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  // biome-ignore lint/correctness/useExhaustiveDependencies: items changes the measured menu dimensions.
  useLayoutEffect(() => {
    const panel = ref.current
    if (!panel) return
    const rect = panel.getBoundingClientRect()
    panel.style.left = `${Math.max(8, Math.min(anchor.x, window.innerWidth - rect.width - 8))}px`
    panel.style.top = `${Math.max(8, Math.min(anchor.y, window.innerHeight - rect.height - 8))}px`
  }, [anchor.x, anchor.y, items])

  useLayoutEffect(() => {
    ref.current
      ?.querySelector<HTMLButtonElement>("button:not(:disabled)")
      ?.focus()
  }, [])

  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (
        !(event.target instanceof Node) ||
        !ref.current?.contains(event.target)
      )
        onCloseRef.current(false)
    }
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && ref.current?.contains(event.target))
        return
      onCloseRef.current(false)
    }
    document.addEventListener("pointerdown", outside)
    window.addEventListener("resize", dismiss)
    window.addEventListener("scroll", dismiss, true)
    return () => {
      document.removeEventListener("pointerdown", outside)
      window.removeEventListener("resize", dismiss)
      window.removeEventListener("scroll", dismiss, true)
    }
  }, [])

  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label={label}
      className="sidebar-menu"
      style={{ left: anchor.x, top: anchor.y }}
      onKeyDown={(event) => {
        if (isUnmodifiedEscape(event.nativeEvent) || event.key === "Tab") {
          event.preventDefault()
          onClose(true)
          return
        }
        const buttons = [
          ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
            "button:not(:disabled)",
          ),
        ]
        if (buttons.length === 0) return
        const index = buttons.indexOf(
          document.activeElement as HTMLButtonElement,
        )
        const next =
          event.key === "ArrowDown"
            ? (index + 1) % buttons.length
            : event.key === "ArrowUp"
              ? (index - 1 + buttons.length) % buttons.length
              : event.key === "Home"
                ? 0
                : event.key === "End"
                  ? buttons.length - 1
                  : undefined
        if (next !== undefined) {
          event.preventDefault()
          buttons[next]?.focus()
        }
      }}
    >
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="menuitem"
          disabled={item.disabled}
          data-destructive={item.destructive}
          data-separator-before={item.separatorBefore}
          onClick={() => {
            if (item.disabled) return
            onClose(false)
            item.action()
          }}
        >
          <span className="sidebar-menu-icon">{item.icon}</span>
          <span className="flex-1">{item.label}</span>
        </button>
      ))}
    </div>,
    document.body,
  )
}
