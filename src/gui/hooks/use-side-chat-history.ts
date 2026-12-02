import { useCallback, useEffect, useState } from "react"
import type { ApiSideChatSummary } from "../../protocol/application.ts"
import type { EngineSessionSummary } from "../../protocol/engine.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { selectEngineSession } from "../store/engine-store.ts"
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
  useEffect(() => {
    setChats([])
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
  const manage = useCallback(
    async (id: string, action: "promote" | "delete") => {
      try {
        const promoted = action === "promote"
        let promotedExternal: EngineSessionSummary | undefined
        if (engineId) {
          if (promoted)
            promotedExternal = (
              await client.request("engineSession/promote", { sessionId: id })
            ).session
          else await client.request("engineSession/delete", { sessionId: id })
        } else {
          if (promoted)
            await client.request("session/promote", { sessionId: id })
          else await client.request("session/delete", { sessionId: id })
        }
        const workspace = useWorkspaceStore.getState()
        const tab = workspace.tabs.find(
          (entry) => entry.kind === "chat" && entry.sessionId === id,
        )
        if (tab) workspace.closeTab(tab.id)
        setChats((current) => current.filter((chat) => chat.id !== id))
        if (promotedExternal) await selectEngineSession(promotedExternal)
        if (!engineId) {
          await useSidebarStore.getState().refreshSidebar()
          if (promoted) await useSessionStore.getState().selectSession(id)
        }
      } catch (cause) {
        setError(String(cause))
      }
    },
    [client, engineId],
  )
  return { chats, error, manage }
}
