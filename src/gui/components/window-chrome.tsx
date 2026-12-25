import { ChevronLeft, ChevronRight, PanelLeft } from "lucide-react"
import { type ReactNode, type Ref, useEffect } from "react"
import { useNavigationHistory } from "../hooks/use-navigation-history.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import type { UsageTarget } from "../lib/subscription-usage.ts"
import { useUiOverlayStore } from "../store/renderer-stores.ts"
import { AppUpdate } from "./app-update.tsx"
import { SidebarAccountUsage } from "./sidebar-account-usage.tsx"

export function WindowChrome({
  sidebarOpen,
  sidebarToggle,
  onToggleSidebar,
  heading,
  workspaceToolbar,
  usageTarget,
  updateSlot,
}: Readonly<{
  sidebarOpen: boolean
  sidebarToggle: Ref<HTMLButtonElement>
  onToggleSidebar(): void
  heading?: ReactNode
  workspaceToolbar?: ReactNode
  usageTarget?: UsageTarget | undefined
  updateSlot: HTMLSpanElement | null
}>) {
  const { t } = useTranslation()
  const settingsOpen = useUiOverlayStore(
    (state) => state.settingsSection !== undefined,
  )
  const openSettings = useUiOverlayStore((state) => state.openSettings)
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
    <header
      className="window-titlebar"
      data-sidebar-open={sidebarOpen && !settingsOpen}
      data-settings-open={settingsOpen}
    >
      <nav className="window-navigation" aria-label={t("History and sidebar")}>
        {!settingsOpen && (
          <button
            ref={sidebarToggle}
            type="button"
            className="sidebar-icon sidebar-toggle"
            aria-label={sidebarOpen ? t("Hide sidebar") : t("Show sidebar")}
            title={
              sidebarOpen ? t("Hide sidebar (⌘B)") : t("Show sidebar (⌘B)")
            }
            aria-expanded={sidebarOpen}
            onClick={onToggleSidebar}
          >
            <PanelLeft size={16} />
          </button>
        )}
        <button
          type="button"
          className="sidebar-icon"
          aria-label={t("Go back")}
          title={t("Go back (⌘[)")}
          disabled={!history.canGoBack}
          onClick={history.back}
        >
          <ChevronLeft size={17} />
        </button>
        <button
          type="button"
          className="sidebar-icon"
          aria-label={t("Go forward")}
          title={t("Go forward (⌘])")}
          disabled={!history.canGoForward}
          onClick={history.forward}
        >
          <ChevronRight size={17} />
        </button>
      </nav>
      <div className="window-heading">{heading}</div>
      <AppUpdate sidebarTarget={updateSlot} />
      {settingsOpen && (
        <SidebarAccountUsage target={usageTarget} placement="titlebar" />
      )}
      {workspaceToolbar}
    </header>
  )
}
