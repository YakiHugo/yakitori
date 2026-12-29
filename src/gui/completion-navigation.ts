import type { CompletionNotificationTarget } from "../protocol/completion-notifications.ts"
import { getAppRpcClient } from "./lib/rpc-client.ts"
import {
  clearEngineSelection,
  selectEngineSession,
  useEngineStore,
} from "./store/engine-store.ts"
import { useSessionStore, useUiOverlayStore } from "./store/renderer-stores.ts"
import { useWorkspaceStore } from "./store/workspace-store.ts"

function revealMainChat(workspaceId: string) {
  const workspace = useWorkspaceStore.getState()
  workspace.setSession(workspaceId)
  workspace.setExpanded(false)
}

export async function openCompletion(target: CompletionNotificationTarget) {
  const { apiBase, selectSession } = useSessionStore.getState()
  if (apiBase !== target.apiBase) return
  const client = getAppRpcClient(apiBase)
  if (target.engineId) {
    const { session } = await client.request("engineSession/read", {
      sessionId: target.sessionId,
    })
    if (useSessionStore.getState().apiBase !== apiBase) return
    if (
      session.placement !== "side" ||
      !session.parentSessionId ||
      !session.sideActivity
    ) {
      await selectEngineSession(session)
      if (useEngineStore.getState().sessionId === session.id)
        revealMainChat(session.id)
      return
    }
    const parentId = session.parentSessionId
    await selectEngineSession({ ...session, id: parentId })
    if (useEngineStore.getState().sessionId === parentId) {
      useWorkspaceStore.getState().setSession(parentId)
      useWorkspaceStore
        .getState()
        .reopenSideChat(parentId, session.sideActivity, {
          engineId: session.engineId,
        })
    }
    return
  }
  const session = await client.request("session/summary", {
    sessionId: target.sessionId,
  })
  if (useSessionStore.getState().apiBase !== apiBase) return
  clearEngineSelection()
  // Selecting the already active chat is a no-op, even behind Settings.
  useUiOverlayStore.getState().closeSettings()
  if (session.placement !== "side" || !session.parentSessionId) {
    await selectSession(session.id, session)
    const selected = useSessionStore.getState()
    if (selected.selection.sessionId === session.id)
      revealMainChat(selected.threadId)
    return
  }
  await selectSession(session.parentSessionId)
  if (
    useSessionStore.getState().selection.sessionId === session.parentSessionId
  ) {
    useWorkspaceStore.getState().setSession(useSessionStore.getState().threadId)
    useWorkspaceStore.getState().reopenSideChat(session.parentSessionId, {
      id: session.id,
      rolloutId: session.rolloutId,
      updatedAt: session.updatedAt,
      running: !!session.active,
      ...(session.title ? { title: session.title } : {}),
      ...(session.latestCompletionSeq === undefined
        ? {}
        : { latestCompletionSeq: session.latestCompletionSeq }),
    })
  }
}
