import type { CompletionNotificationTarget } from "../protocol/completion-notifications.ts"
import { getAppRpcClient } from "./lib/rpc-client.ts"
import {
  clearEngineSelection,
  selectEngineSession,
  useEngineStore,
} from "./store/engine-store.ts"
import { useSessionStore } from "./store/renderer-stores.ts"
import { useWorkspaceStore } from "./store/workspace-store.ts"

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
  if (session.placement !== "side" || !session.parentSessionId) {
    await selectSession(session.id, session)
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
