import { ArrowLeft, ArrowRight, House, PanelLeft, Settings } from "lucide-react"
import { type ReactNode, type Ref, useEffect } from "react"
import { useNavigationHistory } from "../hooks/use-navigation-history.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { useUiOverlayStore } from "../store/renderer-stores.ts"
import { AppUpdate } from "./app-update.tsx"
import { SidebarAccountUsage } from "./sidebar-account-usage.tsx"

export function WindowChrome({
  sidebarOpen,
  sidebarToggle,
  onToggleSidebar,
  heading,
  workspaceToolbar,
  usageAccountId,
}: Readonly<{
  sidebarOpen: boolean
  sidebarToggle: Ref<HTMLButtonElement>
  onToggleSidebar(): void
  heading?: ReactNode
  workspaceToolbar?: ReactNode
  usageAccountId?: string | undefined
}>) {
  const { t } = useTranslation()
  const settingsOpen = useUiOverlayStore(
    (state) => state.settingsSection !== undefined,
  )
  const openSettings = useUiOverlayStore((state) => state.openSettings)
  const closeSettings = useUiOverlayStore((state) => state.closeSettings)
  const history = useNavigationHistory()
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (
        event.isComposing ||
        event.shiftKey ||
        document.querySelector(
          "dialog[open], [role=dialog]:not([popover]), [popover]:popover-open",
        )
      )
        return
      const command = (event.metaKey || event.ctrlKey) && !event.altKey
      if (command && event.key === ",") {
        event.preventDefault()
        openSettings()
        return
      }
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("input, textarea, [contenteditable=true]")
      )
        return
      const back =
        (command && event.key === "[") ||
        (event.altKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          event.key === "ArrowLeft")
      const forward =
        (command && event.key === "]") ||
        (event.altKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          event.key === "ArrowRight")
      if (back || forward) {
        event.preventDefault()
        if (back) history.back()
        else history.forward()
      }
    }
    window.addEventListener("keydown", keydown)
    return () => window.removeEventListener("keydown", keydown)
  }, [history, openSettings])
  return (
    <>
      <header className="window-titlebar" data-sidebar-open={sidebarOpen}>
        <nav
          className="window-navigation"
          aria-label={t("History and sidebar")}
        >
          <button
            type="button"
            className="sidebar-icon"
            aria-label={t("Go back")}
            title={t("Go back (⌘[)")}
            disabled={!history.canGoBack}
            onClick={history.back}
          >
            <ArrowLeft size={16} />
          </button>
          <button
            type="button"
            className="sidebar-icon"
            aria-label={t("Go forward")}
            title={t("Go forward (⌘])")}
            disabled={!history.canGoForward}
            onClick={history.forward}
          >
            <ArrowRight size={16} />
          </button>
          <button
            ref={sidebarToggle}
            type="button"
            className="sidebar-icon"
            aria-label={sidebarOpen ? t("Hide sidebar") : t("Show sidebar")}
            title={
              sidebarOpen ? t("Hide sidebar (⌘B)") : t("Show sidebar (⌘B)")
            }
            aria-expanded={sidebarOpen}
            onClick={onToggleSidebar}
            disabled={settingsOpen}
          >
            <PanelLeft size={16} />
          </button>
        </nav>
        <div className="window-heading">{heading}</div>
        {workspaceToolbar}
      </header>
      <nav className="window-rail" aria-label={t("App navigation")}>
        <button
          type="button"
          className="window-rail-button"
          aria-label={t("Chats")}
          title={t("Chats")}
          aria-current={!settingsOpen ? "page" : undefined}
          onClick={closeSettings}
        >
          <House size={20} />
        </button>
        <div className="window-rail-settings app-update-rail">
          <AppUpdate />
          <SidebarAccountUsage currentAccountId={usageAccountId} />
          <button
            type="button"
            className="window-rail-button"
            aria-label={t("Settings")}
            title={t("Settings")}
            aria-current={settingsOpen ? "page" : undefined}
            onClick={() => openSettings()}
          >
            <Settings size={19} />
          </button>
        </div>
      </nav>
    </>
  )
}
