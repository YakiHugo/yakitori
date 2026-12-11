import { openCompletion } from "../completion-navigation.ts"
import { useEffect } from "react"
import { startCompletionNotifications } from "../completion-notifications.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { usePreferencesStore } from "../store/preferences-store.ts"
import { useSessionStore } from "../store/renderer-stores.ts"

export function PreferencesEffects() {
  const { locale, t } = useTranslation()
  const appearance = usePreferencesStore((state) => state.appearance)
  const apiBase = useSessionStore((state) => state.apiBase)
  useEffect(
    () =>
      startCompletionNotifications(
        getAppRpcClient(apiBase),
        apiBase,
        (target) => {
          void openCompletion(target).catch((error: unknown) => {
            if (useSessionStore.getState().apiBase === apiBase)
              useSessionStore.setState({ message: String(error) })
          })
        },
      ),
    [apiBase],
  )
  useEffect(() => {
    document.documentElement.lang = locale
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
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)")
    const apply = () =>
      document.documentElement.classList.toggle(
        "dark",
        appearance === "dark" || (appearance === "system" && media.matches),
      )
    apply()
    media.addEventListener("change", apply)
    return () => media.removeEventListener("change", apply)
  }, [appearance])
  return null
}
