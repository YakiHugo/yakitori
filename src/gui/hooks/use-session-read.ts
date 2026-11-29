import { useEffect } from "react"
import { useAppStore, useUiOverlayStore } from "../store/app-store.ts"
import { useEngineStore } from "../store/engine-store.ts"
import { useSessionReadStore } from "../store/session-read-store.ts"

export function useSessionRead(): void {
  const apiBase = useAppStore((state) => state.apiBase)
  const sessionId = useAppStore((state) => state.selection.sessionId)
  const rolloutId = useAppStore((state) =>
    state.selectedSession?.id === state.selection.sessionId
      ? state.selectedSession?.rolloutId
      : undefined,
  )
  const completionSeq = useAppStore((state) =>
    state.selectedSession?.id === state.selection.sessionId
      ? state.selectedSession?.latestCompletionSeq
      : undefined,
  )
  const settingsOpen = useUiOverlayStore(
    (state) => state.settingsSection !== undefined,
  )
  const visible = useAppStore(
    (state) =>
      state.hydratingSessionId === undefined &&
      !settingsOpen &&
      state.execution.lastSeq >=
        (state.selectedSession?.latestCompletionSeq ?? 0),
  )
  const externalEngine = useEngineStore((state) => state.engineId)
  const markRead = useSessionReadStore((state) => state.markRead)
  const syncFromStorage = useSessionReadStore((state) => state.syncFromStorage)

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.storageArea === localStorage) syncFromStorage()
    }
    window.addEventListener("storage", sync)
    return () => window.removeEventListener("storage", sync)
  }, [syncFromStorage])

  useEffect(() => {
    if (
      !sessionId ||
      !rolloutId ||
      completionSeq === undefined ||
      !visible ||
      externalEngine
    )
      return
    const read = () => {
      if (document.visibilityState === "visible" && document.hasFocus())
        markRead(apiBase, sessionId, rolloutId, completionSeq)
    }
    read()
    window.addEventListener("focus", read)
    document.addEventListener("visibilitychange", read)
    return () => {
      window.removeEventListener("focus", read)
      document.removeEventListener("visibilitychange", read)
    }
  }, [
    apiBase,
    sessionId,
    rolloutId,
    completionSeq,
    visible,
    externalEngine,
    markRead,
  ])
}
