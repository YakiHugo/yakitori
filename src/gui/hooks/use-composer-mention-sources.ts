import { useEffect, useMemo, useState } from "react"
import type { ApiSideChatSummary } from "../../protocol/application.ts"
import {
  externalWorkbenchSession,
  type WorkbenchSession,
} from "../../protocol/workbench.ts"
import { translate } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useEngineStore } from "../store/engine-store.ts"
import { useSidebarStore } from "../store/renderer-stores.ts"
import { useWorkspaceStore } from "../store/workspace-store.ts"

export type MentionSideChatItem = Readonly<{
  id: string
  title: string
  running: boolean
  open: boolean
  updatedAt?: string | undefined
}>

export type MentionConversationItem = Readonly<{
  id: string
  title: string
  engineLabel: string
  updatedAt: string
  workingDirectory?: string | undefined
}>

export type MentionBrowserTabItem = Readonly<{
  id: string
  title: string
  url?: string | undefined
}>

const MAX_RECENT_CONVERSATIONS = 6
const MAX_SEARCH_CONVERSATIONS = 8

function hostFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    return new URL(url).host || url
  } catch {
    return url
  }
}

function matchesQuery(query: string, ...fields: (string | undefined)[]): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return fields.some((field) => field?.toLowerCase().includes(needle))
}

function resolveEngineLabel(
  session: WorkbenchSession,
  engineLabels: ReadonlyMap<string, string>,
): string {
  if (!("engineId" in session)) return "Yakitori"
  return engineLabels.get(session.engineId) ?? session.engineId
}

export function useComposerMentionSources({
  open,
  query,
  apiBase,
  sessionId,
  parentSessionId,
  engineId,
}: Readonly<{
  open: boolean
  query: string
  apiBase: string
  sessionId?: string | undefined
  parentSessionId?: string | undefined
  engineId?: string | undefined
}>) {
  const workspaceTabs = useWorkspaceStore((state) => state.tabs)
  const workspaceSessionId = useWorkspaceStore((state) => state.sessionId)
  const sessionsByProject = useSidebarStore((state) => state.sessionsByProject)
  const sidebarEntries = useSidebarStore((state) => state.sidebar.entries)
  const engines = useEngineStore((state) => state.engines)
  const engineSessions = useEngineStore((state) => state.sessions)

  const sideParentId = parentSessionId ?? sessionId
  const [remoteSideChats, setRemoteSideChats] = useState<
    readonly ApiSideChatSummary[]
  >([])
  const [remoteConversations, setRemoteConversations] = useState<
    readonly WorkbenchSession[]
  >([])
  const [searchedConversations, setSearchedConversations] = useState<{
    query: string
    items: readonly WorkbenchSession[]
  }>()

  const engineLabels = useMemo(
    () => new Map(engines.map((engine) => [engine.id, engine.label])),
    [engines],
  )

  // Fetch persisted side chats for the current main conversation when the menu opens.
  useEffect(() => {
    if (!open || !sideParentId) {
      setRemoteSideChats([])
      return
    }
    let live = true
    const client = getAppRpcClient(apiBase)
    const load = async () => {
      try {
        const next = engineId
          ? (
              (
                await client.request("engineSession/listSideChats", {
                  parentSessionId: sideParentId,
                })
              )?.sessions ?? []
            ).flatMap((session) =>
              session.sideActivity ? [session.sideActivity] : [],
            )
          : ((
              await client.request("session/listSideChats", {
                sessionId: sideParentId,
              })
            )?.sideChats ?? [])
        if (live) setRemoteSideChats(Array.isArray(next) ? next : [])
      } catch {
        if (live) setRemoteSideChats([])
      }
    }
    void load()
    return () => {
      live = false
    }
  }, [open, sideParentId, engineId, apiBase])

  // Fetch recent workbench conversations when the menu opens.
  useEffect(() => {
    if (!open) return
    let live = true
    const client = getAppRpcClient(apiBase)
    void client
      .request("workbench/list", {
        limit: 12,
        archived: false,
      })
      .then(
        (page) => {
          if (live && Array.isArray(page?.sessions))
            setRemoteConversations(page.sessions)
        },
        () => {},
      )
    return () => {
      live = false
    }
  }, [open, apiBase])

  // Search deeper conversation history when the user types a filter query.
  useEffect(() => {
    const trimmed = query.trim()
    if (!open || !trimmed) return
    let live = true
    const client = getAppRpcClient(apiBase)
    const timer = setTimeout(() => {
      void client
        .request("workbench/search", {
          searchTerm: trimmed,
          limit: MAX_SEARCH_CONVERSATIONS,
          archived: false,
        })
        .then(
          (page) => {
            if (live) {
              setSearchedConversations({
                query: trimmed,
                items: Array.isArray(page?.data)
                  ? page.data.map((match) => match.session)
                  : [],
              })
            }
          },
          () => {
            if (live) setSearchedConversations({ query: trimmed, items: [] })
          },
        )
    }, 150)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [open, query, apiBase])

  const sideChats = useMemo<readonly MentionSideChatItem[]>(() => {
    const merged = new Map<string, MentionSideChatItem>()
    for (const tab of workspaceTabs) {
      if (
        tab.kind !== "chat" ||
        !tab.sessionId ||
        tab.sessionId === sessionId ||
        tab.workspaceSessionId !== workspaceSessionId
      )
        continue
      const title =
        tab.title?.trim() ||
        (tab.ordinal && tab.ordinal > 1
          ? `${translate("Side chat")} ${tab.ordinal}`
          : translate("Side chat"))
      merged.set(tab.sessionId, {
        id: tab.sessionId,
        title,
        running: tab.running === true,
        open: true,
      })
    }
    for (const chat of remoteSideChats) {
      if (chat.id === sessionId) continue
      const existing = merged.get(chat.id)
      const title =
        chat.title?.trim() || existing?.title || translate("Side chat")
      merged.set(chat.id, {
        id: chat.id,
        title,
        running: chat.running || existing?.running === true,
        open: existing?.open === true,
        updatedAt: chat.updatedAt,
      })
    }
    return [...merged.values()]
      .filter((item) => matchesQuery(query, item.title, item.id))
      .sort((a, b) => {
        if (a.open !== b.open) return a.open ? -1 : 1
        if (a.running !== b.running) return a.running ? -1 : 1
        return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "")
      })
  }, [workspaceTabs, workspaceSessionId, remoteSideChats, sessionId, query])

  const conversations = useMemo<readonly MentionConversationItem[]>(() => {
    const sideIds = new Set(sideChats.map((chat) => chat.id))
    const merged = new Map<string, WorkbenchSession>()
    const add = (session: WorkbenchSession) => {
      if (
        session.id === sessionId ||
        sideIds.has(session.id) ||
        sidebarEntries[session.id]?.archived === true
      )
        return
      if ("placement" in session && session.placement === "side") return
      if (!merged.has(session.id)) merged.set(session.id, session)
    }
    const trimmed = query.trim()
    if (trimmed && searchedConversations?.query === trimmed) {
      for (const session of searchedConversations.items) add(session)
    }
    for (const session of remoteConversations) add(session)
    for (const list of Object.values(sessionsByProject)) {
      for (const session of list.sessions) add(session)
    }
    for (const session of engineSessions) {
      if (session.placement === "side") continue
      add(externalWorkbenchSession(session))
    }
    const items = [...merged.values()]
      .map((session): MentionConversationItem => {
        const entryTitle = sidebarEntries[session.id]?.title?.trim()
        const title =
          entryTitle ||
          session.title?.trim() ||
          translate("Untitled session")
        return {
          id: session.id,
          title,
          engineLabel: resolveEngineLabel(session, engineLabels),
          updatedAt: session.updatedAt,
          ...(session.workingDirectory
            ? { workingDirectory: session.workingDirectory }
            : {}),
        }
      })
      .filter((item) =>
        matchesQuery(
          query,
          item.title,
          item.id,
          item.engineLabel,
          item.workingDirectory,
        ),
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    return items.slice(
      0,
      trimmed ? MAX_SEARCH_CONVERSATIONS : MAX_RECENT_CONVERSATIONS,
    )
  }, [
    sideChats,
    sessionId,
    query,
    searchedConversations,
    remoteConversations,
    sessionsByProject,
    engineSessions,
    sidebarEntries,
    engineLabels,
  ])

  const browserTabs = useMemo<readonly MentionBrowserTabItem[]>(() => {
    return workspaceTabs
      .flatMap((tab): MentionBrowserTabItem[] => {
        if (
          tab.kind !== "browser" ||
          tab.workspaceSessionId !== workspaceSessionId
        )
          return []
        const url = tab.initialUrl?.trim() || undefined
        const title = tab.title?.trim() || hostFromUrl(url) || url
        if (!title) return []
        return [{ id: tab.id, title, ...(url ? { url } : {}) }]
      })
      .filter((tab) => matchesQuery(query, tab.title, tab.url))
  }, [workspaceTabs, workspaceSessionId, query])

  return { sideChats, conversations, browserTabs }
}
