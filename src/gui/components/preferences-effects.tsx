import { useEffect, useLayoutEffect, useRef } from "react"
import { openCompletion } from "../completion-navigation.ts"
import { startCompletionNotifications } from "../completion-notifications.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { summarizeDockAttention } from "../lib/sidebar-activity.ts"
import { startClientStateSync } from "../store/client-state-store.ts"
import {
  type Preferences,
  startPreferencesSync,
  usePreferencesStore,
} from "../store/preferences-store.ts"
import { useSessionStore, useSidebarStore } from "../store/renderer-stores.ts"
import { useSessionReadStore } from "../store/session-read-store.ts"
import { useNoticeStore } from "../store/notice-store.ts"

export function applyAppearance(
  appearance: Preferences["appearance"],
  darkSystem: boolean,
): boolean {
  const dark = appearance === "dark" || (appearance === "system" && darkSystem)
  document.documentElement.classList.toggle("dark", dark)
  return dark
}

export function PreferencesEffects() {
  const { locale, t } = useTranslation()
  useEffect(() => {
    const controls = window.yakitoriDesktop?.runControls
    if (!controls) return
    const { push, dismiss } = useNoticeStore.getState()
    let id: string | undefined
    const off = controls.onQuitHint((hint) => {
      if (id) dismiss(id)
      id = hint
        ? push({
            message:
              hint === "double"
                ? t("Press ⌘Q again to quit")
                : hint === "release"
                  ? t("Release ⌘Q to quit")
                  : t("Hold ⌘Q to quit"),
            tone: "neutral",
            autoDismissMs: 0,
          })
        : undefined
    })
    return () => {
      off()
      if (id) dismiss(id)
    }
  }, [t])
  const appearance = usePreferencesStore((state) => state.appearance)
  const dockBadge = usePreferencesStore((state) => state.dockBadge)
  const dockBounce = usePreferencesStore((state) => state.dockBounce)
  const apiBase = useSessionStore((state) => state.apiBase)
  const sessionsByProject = useSidebarStore((state) => state.sessionsByProject)
  const deletingSessionIds = useSidebarStore(
    (state) => state.deletingSessionIds,
  )
  const readSeqs = useSessionReadStore((state) => state.readSeqs)
  const lastDockKeyRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    const client = getAppRpcClient(apiBase)
    const stopPreferences = startPreferencesSync(apiBase)
    const stopClientState = startClientStateSync(apiBase)
    const stopCompletions = startCompletionNotifications(
      client,
      apiBase,
      (target) => {
        void openCompletion(target).catch((error: unknown) => {
          if (useSessionStore.getState().apiBase === apiBase)
            useSessionStore.setState({ message: String(error) })
        })
      },
    )
    return () => {
      stopPreferences()
      stopClientState()
      stopCompletions()
    }
  }, [apiBase])
  useEffect(() => {
    const dock = window.yakitoriDesktop?.dock
    if (!dock) return
    const summary = summarizeDockAttention(
      sessionsByProject,
      deletingSessionIds,
      readSeqs,
    )
    const update = {
      badgeCount: dockBadge ? summary.attentionCount : 0,
      waitingSessionIds: dockBounce ? summary.waitingSessionIds : [],
    }
    const key = JSON.stringify(update)
    if (key === lastDockKeyRef.current) return
    lastDockKeyRef.current = key
    dock.setAttention(update)
  }, [deletingSessionIds, dockBadge, dockBounce, readSeqs, sessionsByProject])
  useEffect(() => {
    return () => {
      if (lastDockKeyRef.current === undefined) return
      lastDockKeyRef.current = undefined
      window.yakitoriDesktop?.dock?.setAttention({
        badgeCount: 0,
        waitingSessionIds: [],
      })
    }
  }, [])
  useLayoutEffect(() => {
    document.documentElement.lang = locale
    window.yakitoriDesktop?.setLocale?.(locale)
    void window.yakitoriDesktop?.browser
      ?.setContextMenuLabels({
        add: t("Add to conversation"),
        chat: t("Ask in side chat"),
        copy: t("Copy"),
        back: t("Back"),
        forward: t("Forward"),
        reload: t("Reload"),
      })
      .catch((cause: unknown) =>
        console.error("Could not update the browser context menu", cause),
      )
  }, [locale, t])
  useLayoutEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)")
    const apply = () => {
      const resolvedDark = applyAppearance(appearance, media.matches)
      window.yakitoriDesktop?.setAppearance?.(appearance, resolvedDark)
    }
    apply()
    media.addEventListener("change", apply)
    return () => media.removeEventListener("change", apply)
  }, [appearance])
  return null
}
