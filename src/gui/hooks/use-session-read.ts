import { useEffect } from "react"
import { useEngineStore } from "../store/engine-store.ts"
import { useSessionStore, useUiOverlayStore } from "../store/renderer-stores.ts"
import { useSessionReadStore } from "../store/session-read-store.ts"
import {
  selectWorkspacePresentation,
  useWorkspaceStore,
} from "../store/workspace-store.ts"

export function useVisibleSessionRead(
  apiBase: string,
  sessionId: string | undefined,
  rolloutId: string | undefined,
  completionSeq: number | undefined,
  visible: boolean,
): void {
  useEffect(() => {
    if (!visible || !sessionId || !rolloutId || !completionSeq) return
    const read = () => {
      if (document.visibilityState === "visible" && document.hasFocus())
        useSessionReadStore
          .getState()
          .markRead(apiBase, sessionId, rolloutId, completionSeq)
    }
    read()
    window.addEventListener("focus", read)
    document.addEventListener("visibilitychange", read)
    return () => {
      window.removeEventListener("focus", read)
      document.removeEventListener("visibilitychange", read)
    }
  }, [apiBase, sessionId, rolloutId, completionSeq, visible])
}

export function useSessionRead(): void {
  const apiBase = useSessionStore((state) => state.apiBase)
  const nativeId = useSessionStore((state) => state.selection.sessionId)
  const nativeRollout = useSessionStore(
    (state) => state.selectedSession?.rolloutId,
  )
  const nativeSeq = useSessionStore((state) => {
    const session = state.selectedSession
    if (
      !session ||
      session.id !== state.selection.sessionId ||
      state.hydratingSessionId !== undefined
    )
      return
    const seq = session.latestCompletionSeq
    if (seq !== undefined && state.execution.lastSeq >= seq) return seq
  })
  const engine = useEngineStore((state) => state.engineId)
  const externalId = useEngineStore((state) => state.sessionId)
  const externalSeq = useEngineStore((state) => {
    const snapshot = state.snapshot
    if (
      !snapshot ||
      snapshot.session.id !== state.sessionId ||
      snapshot.session.engineId !== state.engineId
    )
      return
    const seq = snapshot.session.latestCompletionSeq
    if (seq !== undefined && (snapshot.events.at(-1)?.seq ?? 0) >= seq)
      return seq
  })
  const settingsOpen = useUiOverlayStore(
    (state) => state.settingsSection !== undefined,
  )
  const workspaceExpanded = useWorkspaceStore((state) => {
    const pane = selectWorkspacePresentation(state)
    return pane.open && pane.expanded
  })

  useVisibleSessionRead(
    apiBase,
    engine ? externalId : nativeId,
    engine ? externalId : nativeRollout,
    engine ? externalSeq : nativeSeq,
    !settingsOpen && !workspaceExpanded,
  )

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.storageArea === localStorage)
        useSessionReadStore.getState().syncFromStorage()
    }
    window.addEventListener("storage", sync)
    return () => window.removeEventListener("storage", sync)
  }, [])
}
