import { useCallback, useEffect, useState } from "react"
import type { ApiSideChatSummary } from "../../protocol/application.ts"
import type { EngineSessionSummary } from "../../protocol/engine.ts"
import { hasInputDraft } from "../input-draft.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { selectEngineSession } from "../store/engine-store.ts"
import { usePreferencesStore } from "../store/preferences-store.ts"
import { useSessionStore, useSidebarStore } from "../store/renderer-stores.ts"
import { useWorkspaceStore } from "../store/workspace-store.ts"

export function useSideChatHistory(
  apiBase: string,
  parentId: string | undefined,
  engineId: string | undefined,
) {
  const client = getAppRpcClient(apiBase)
  const [chats, setChats] = useState<readonly ApiSideChatSummary[]>([])
  const [error, setError] = useState<string>()
  const [pendingDeleteId, setPendingDeleteId] = useState<string>()
  useEffect(() => {
    setChats([])
    setPendingDeleteId(undefined)
    setError(undefined)
    if (!parentId) return
    let live = true
    let revision = 0
    let refreshing = false
    const refresh = async () => {
      revision++
      if (refreshing) return
      refreshing = true
      try {
        for (;;) {
          const captured = revision
          const next = engineId
            ? (
                await client.request("engineSession/listSideChats", {
                  parentSessionId: parentId,
                })
              ).sessions.flatMap((session) =>
                session.sideActivity ? [session.sideActivity] : [],
              )
            : (
                await client.request("session/listSideChats", {
                  sessionId: parentId,
                })
              ).sideChats
          if (!live) return
          if (captured !== revision) continue
          setChats(next)
          setError(undefined)
          return
        }
      } catch (cause) {
        if (live) setError(String(cause))
      } finally {
        refreshing = false
      }
    }
    const off = engineId
      ? client.subscribeToEngineSessionChanges((id, membershipChanged) => {
          if (!id || (membershipChanged && id === parentId)) void refresh()
        })
      : client.subscribeToSidebarChanges((change) => {
          if (change.removedSessionId !== undefined) return
          if (!change.sessionId || change.sessionId === parentId) void refresh()
        })
    const offSummary = engineId
      ? client.subscribeToEngineSummaries((session) => {
          if (session.id !== parentId || session.engineId !== engineId) return
          revision++
          setChats(session.sideChats ?? [])
          setError(undefined)
        })
      : undefined
    void refresh()
    return () => {
      live = false
      off()
      offSummary?.()
    }
  }, [parentId, engineId, client])
  const perform = useCallback(
    async (id: string, action: "promote" | "delete") => {
      if (!parentId) return
      try {
        const promoted = action === "promote"
        const scope = {
          parentSessionId: parentId,
          sideChatIds: [],
          runningIds: [],
        }
        let promotedExternal: EngineSessionSummary | undefined
        if (engineId) {
          if (promoted)
            promotedExternal = (
              await client.request("engineSession/promote", { sessionId: id })
            ).session
          else
            await client.request("engineSession/delete", {
              sessionId: id,
              scope,
            })
        } else {
          if (promoted)
            await client.request("session/promote", { sessionId: id })
          else await client.request("session/delete", { sessionId: id, scope })
        }
        const workspace = useWorkspaceStore.getState()
        const tab = workspace.tabs.find(
          (entry) => entry.kind === "chat" && entry.sessionId === id,
        )
        if (tab) workspace.closeTab(tab.id)
        setChats((current) => current.filter((chat) => chat.id !== id))
        if (promotedExternal) await selectEngineSession(promotedExternal)
        if (!engineId && promoted) {
          await useSidebarStore.getState().refreshSidebar()
          await useSessionStore.getState().selectSession(id)
        }
      } catch (cause) {
        setError(String(cause))
      }
    },
    [client, engineId, parentId],
  )
  const manage = useCallback(
    (id: string, action: "promote" | "delete") => {
      if (action === "delete") {
        const tab = useWorkspaceStore
          .getState()
          .tabs.find((entry) => entry.kind === "chat" && entry.sessionId === id)
        if (tab?.kind === "chat" && tab.running) return
        if (
          usePreferencesStore.getState().confirmDelete ||
          (tab?.kind === "chat" &&
            (hasInputDraft(tab.draft) || tab.excerpts.length))
        ) {
          setPendingDeleteId(id)
          return
        }
      }
      void perform(id, action)
    },
    [perform],
  )
  const pendingDelete = pendingDeleteId
    ? chats.find((chat) => chat.id === pendingDeleteId && !chat.running)
    : undefined
  const closeDelete = () => setPendingDeleteId(undefined)
  const confirmDelete = () => {
    closeDelete()
    if (pendingDelete) void perform(pendingDelete.id, "delete")
  }
  return { chats, error, manage, pendingDelete, closeDelete, confirmDelete }
}
