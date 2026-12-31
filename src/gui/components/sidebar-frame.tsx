import { Settings } from "lucide-react"
import {
  type CSSProperties,
  type Ref,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { useTranslation } from "../i18n/use-translation.ts"
import {
  getClientState,
  setClientState,
  subscribeClientState,
} from "../store/client-state-store.ts"
import type { UsageTarget } from "../lib/subscription-usage.ts"
import {
  mainConversationMinWidth,
  sidebarIsDrawer,
  sidebarMinWidth,
  workspaceMinWidth,
} from "../lib/workbench-layout.ts"
import { startNewEngineSession } from "../store/engine-store.ts"
import { useSidebarStore, useUiOverlayStore } from "../store/renderer-stores.ts"
import {
  selectWorkspacePresentation,
  useWorkspaceStore,
} from "../store/workspace-store.ts"
import { SessionSearch } from "./session-search.tsx"
import { Sidebar } from "./sidebar.tsx"
import { SidebarAccountUsage } from "./sidebar-account-usage.tsx"
import { SidebarDragSurface } from "./sidebar-drag.tsx"

function readSavedSidebarWidth(): number {
  const saved = Number(getClientState("sidebarWidth"))
  return Number.isFinite(saved) && saved >= 240 && saved <= 520 ? saved : 275
}

export function SidebarFrame({
  open,
  setOpen,
  usageTarget,
  updateSlot,
  onWidthChange,
  onResizingChange,
}: Readonly<{
  open: boolean
  setOpen(value: boolean): void
  usageTarget?: UsageTarget | undefined
  updateSlot?: Ref<HTMLSpanElement>
  onWidthChange?(width: number): void
  onResizingChange?(resizing: boolean): void
}>) {
  const { t } = useTranslation()
  const settingsOpen = useUiOverlayStore(
    (state) => state.settingsSection !== undefined,
  )
  const openSettings = useUiOverlayStore((state) => state.openSettings)
  const [preferredWidth, setPreferredWidth] = useState(readSavedSidebarWidth)
  const didResizeRef = useRef(false)
  const [windowWidth, setWindowWidth] = useState(window.innerWidth)
  const split = useWorkspaceStore((state) => {
    const { open, expanded } = selectWorkspacePresentation(state)
    return open && !expanded
  })
  const minimumWidth = Math.min(sidebarMinWidth, windowWidth)
  const reserved = sidebarIsDrawer(windowWidth, split)
    ? 0
    : mainConversationMinWidth + (split ? workspaceMinWidth : 0)
  const maximumWidth = Math.max(
    minimumWidth,
    Math.min(520, windowWidth - reserved),
  )
  const width = Math.min(preferredWidth, maximumWidth)
  const setWidth = (value: number) => {
    didResizeRef.current = true
    setPreferredWidth(Math.max(minimumWidth, Math.min(maximumWidth, value)))
  }
  const [resizing, setResizing] = useState(false)
  const [searching, setSearching] = useState(false)
  useEffect(() => {
    return subscribeClientState((changedKeys) => {
      if (changedKeys !== undefined && !changedKeys.has("sidebarWidth")) return
      if (!resizing) setPreferredWidth(readSavedSidebarWidth())
    })
  }, [resizing])
  useEffect(() => {
    if (!resizing && didResizeRef.current)
      setClientState("sidebarWidth", String(preferredWidth))
  }, [preferredWidth, resizing])
  useLayoutEffect(() => {
    document.documentElement.style.setProperty("--sidebar-width", `${width}px`)
    onWidthChange?.(width)
    return () => {
      document.documentElement.style.removeProperty("--sidebar-width")
    }
  }, [width, onWidthChange])
  useEffect(() => {
    onResizingChange?.(resizing)
  }, [resizing, onResizingChange])
  useEffect(() => {
    const resize = () => setWindowWidth(window.innerWidth)
    window.addEventListener("resize", resize)
    return () => window.removeEventListener("resize", resize)
  }, [])
  useEffect(() => {
    return window.yakitoriDesktop?.browser?.onShortcut((action) => {
      if (
        action !== "search-sessions" ||
        useUiOverlayStore.getState().settingsSection !== undefined
      )
        return
      setSearching((current) =>
        current ? false : !document.querySelector("dialog[open]"),
      )
    })
  }, [])
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (
        useUiOverlayStore.getState().settingsSection !== undefined ||
        (!event.metaKey && !event.ctrlKey) ||
        event.shiftKey ||
        event.isComposing
      )
        return
      if (
        !event.altKey &&
        (event.key.toLowerCase() === "k" ||
          (event.code === "KeyK" && !/^[a-z]$/i.test(event.key)))
      ) {
        if (searching) {
          event.preventDefault()
          setSearching(false)
          return
        }
        if (document.querySelector("dialog[open]")) return
        event.preventDefault()
        setSearching(true)
        return
      }
      if (document.querySelector("dialog[open]")) return
      if (
        event.altKey &&
        (event.code === "KeyU" || event.key.toLowerCase() === "u")
      ) {
        event.preventDefault()
        if (!open) {
          setOpen(true)
          useSidebarStore.getState().setActivityView(true)
        } else {
          useSidebarStore.getState().toggleActivityView()
        }
        return
      }
      if (event.altKey) return
      // Preserve editor formatting shortcuts while the composer is focused.
      if (
        event.key.toLowerCase() === "b" &&
        !(
          event.target instanceof HTMLElement &&
          event.target.closest("input, textarea, [contenteditable=true]")
        )
      ) {
        event.preventDefault()
        setOpen(!open)
      }
      if (event.key.toLowerCase() === "n") {
        event.preventDefault()
        startNewEngineSession()
      }
    }
    window.addEventListener("keydown", keydown)
    return () => window.removeEventListener("keydown", keydown)
  }, [open, searching, setOpen])
  return (
    <>
      <aside
        className="sidebar-frame"
        aria-label={t("Sidebar")}
        data-open={open}
        data-resizing={resizing}
        style={{ "--sidebar-width": `${width}px` } as CSSProperties}
      >
        <div className="sidebar-clip">
          <div className="sidebar-inner" inert={!open}>
            <SidebarDragSurface>
              <Sidebar onSearch={() => setSearching(true)} />
            </SidebarDragSurface>
            <nav className="sidebar-footer" aria-label={t("App navigation")}>
              {open && !settingsOpen && (
                <SidebarAccountUsage target={usageTarget} placement="sidebar" />
              )}
              <span className="contents" ref={updateSlot} />
              <button
                type="button"
                className="sidebar-icon"
                aria-label={t("Settings")}
                title={t("Settings")}
                onClick={() => openSettings()}
              >
                <Settings size={17} />
              </button>
            </nav>
          </div>
        </div>
        <hr
          tabIndex={open ? 0 : -1}
          aria-label={t("Sidebar width")}
          aria-orientation="vertical"
          aria-valuemin={minimumWidth}
          aria-valuemax={maximumWidth}
          aria-valuenow={width}
          className="sidebar-resize"
          onDoubleClick={() => {
            didResizeRef.current = true
            setPreferredWidth(275)
          }}
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
            event.preventDefault()
            setWidth(width + (event.key === "ArrowLeft" ? -16 : 16))
          }}
          onPointerDown={(event) => {
            if (event.button !== 0) return
            event.currentTarget.setPointerCapture(event.pointerId)
            setResizing(true)
          }}
          onPointerMove={(event) => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
            const left =
              event.currentTarget.parentElement?.getBoundingClientRect().left ??
              0
            setWidth(event.clientX - left)
          }}
          onPointerUp={(event) => {
            if (event.currentTarget.hasPointerCapture(event.pointerId))
              event.currentTarget.releasePointerCapture(event.pointerId)
            setResizing(false)
          }}
          onLostPointerCapture={() => setResizing(false)}
        />
      </aside>
      {searching && (
        <SessionSearch
          onClose={() => setSearching(false)}
          onOpenActivity={() => {
            if (!open) {
              setOpen(true)
              useSidebarStore.getState().setActivityView(true)
            } else {
              useSidebarStore.getState().toggleActivityView()
            }
          }}
        />
      )}
    </>
  )
}
