import { openCompletion } from "../completion-navigation.ts"
import { useEffect, useLayoutEffect } from "react"
import { startCompletionNotifications } from "../completion-notifications.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { startClientStateSync } from "../store/client-state-store.ts"
import {
  type Preferences,
  usePreferencesStore,
} from "../store/preferences-store.ts"
import { useSessionStore } from "../store/renderer-stores.ts"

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
  const appearance = usePreferencesStore((state) => state.appearance)
  const hydratePreferences = usePreferencesStore(
    (state) => state.hydratePreferences,
  )
  const apiBase = useSessionStore((state) => state.apiBase)
  useEffect(() => {
    const client = getAppRpcClient(apiBase)
    const sync = () => {
      void hydratePreferences(apiBase).catch(() => {})
    }
    sync()
    const stopConfig = client.subscribeToConfigChanges?.(sync) ?? (() => {})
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
      stopConfig()
      stopClientState()
      stopCompletions()
    }
  }, [apiBase, hydratePreferences])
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
