import { create } from "zustand"
import type { ApiSideChatSummary } from "../../protocol/application.ts"
import type { ContextExcerpt } from "../../protocol/input-context.ts"
import type { InputDraft } from "../../protocol/user-input.ts"
import { textInputDraft } from "../input-draft.ts"

export const settingsWorkspaceId = "workspace:settings"

export type WorkspaceView =
  | "changes"
  | "files"
  | "browser"
  | "chat"
  | "computer"
  | "agents"
export type SideChatOrigin = {
  engineId?: string
  throughSeq?: number
  cwd?: string
  projectId?: string
  question?: string
}

export type FileLineRange = Readonly<{
  startLine: number
  endLine?: number
}>

export type FileLineTarget = Readonly<{
  startLine: number
  endLine?: number
  requestId: string
}>

export type WorkspaceTab = (
  | { id: string; kind: "launcher" | "files" | "computer" }
  | {
      id: string
      kind: "changes"
      target?: { path?: string; staged: boolean; requestId: string }
    }
  | { id: string; kind: "browser"; initialUrl?: string; title?: string }
  | { id: string; kind: "goal"; mode: "details" | "edit"; revision: number }
  | {
      id: string
      kind: "file"
      path: string
      cwd: string
      dirty?: boolean
      lineTarget?: FileLineTarget
    }
  | {
      id: string
      kind: "config"
      cwd?: string | undefined
      projectId?: string | undefined
      dirty?: boolean
    }
  | {
      id: string
      kind: "skill"
      path: string
      name: string
      projectId?: string
    }
  | {
      id: string
      kind: "agents"
      sourceSessionId?: string
      selectedAgentId?: string
    }
  | {
      id: string
      kind: "chat"
      sessionId?: string
      origin?: SideChatOrigin
      draft: InputDraft
      composerFocusRevision?: number
      excerpts: readonly ContextExcerpt[]
      sourceSessionId?: string
      ordinal?: number
      title?: string
      running?: boolean
    }
) & { workspaceSessionId?: string | undefined }

export type WorkspacePresentation = Readonly<{
  open: boolean
  expanded: boolean
  activeId: string | undefined
  goalReturn?: { open: boolean; activeId: string | undefined } | undefined
  recentChatIds?: readonly string[]
}>

type WorkspaceStore = {
  tabs: readonly WorkspaceTab[]
  sessionId: string | undefined
  presentationBySession: Record<string, WorkspacePresentation>
  setOpen(open: boolean): void
  setExpanded(expanded: boolean): void
  setSession(sessionId: string | undefined): void
  removeSession(sessionId: string): void
  activate(id: string): void
  addTab(
    kind: WorkspaceView | "launcher",
    sourceSessionId?: string,
    origin?: SideChatOrigin,
  ): string
  reopenSideChat(
    sourceSessionId: string,
    activity: ApiSideChatSummary,
    origin?: SideChatOrigin,
  ): string
  bindSideChat(id: string, sessionId: string): void
  consumeChatFocus(id: string, revision: number): void
  closeTab(id: string): void
  openFile(path: string, cwd: string, lineRange?: FileLineRange): void
  openConfigFile(cwd?: string, projectId?: string): void
  openChanges(path?: string, staged?: boolean): void
  openGoal(mode: "details" | "edit"): void
  openSkill(path: string, name: string, projectId?: string): void
  setFileDirty(id: string, dirty: boolean): void
  openBrowser(url: string): void
  adoptBrowserPopup(tabId: string, openerTabId: string): void
  adoptAgentBrowser(tabId: string, sessionId: string): void
  openAgents(sourceSessionId: string, agentId?: string): void
  selectAgent(tabId: string, agentId?: string): void
  askInSideChat(
    excerpt: ContextExcerpt,
    sourceSessionId?: string,
    sourceTabId?: string,
    origin?: SideChatOrigin,
  ): void
  addChatExcerpt(id: string, excerpt: ContextExcerpt): void
  updateChatExcerpt(tabId: string, excerpt: ContextExcerpt): void
  removeChatExcerpt(tabId: string, id: string): void
  setChatRunning(id: string, running: boolean): void
  setBrowserTitle(id: string, title: string): void
  updateChatDraft(
    id: string,
    draft: InputDraft,
    excerpts: readonly ContextExcerpt[],
  ): void
}

export function selectWorkspacePresentation(
  state: Pick<WorkspaceStore, "sessionId" | "presentationBySession">,
): WorkspacePresentation {
  const presentation = state.presentationBySession[state.sessionId ?? ""]
  if (presentation === undefined)
    throw new Error("The current workspace presentation is missing.")
  return presentation
}

function updatePresentation(
  state: WorkspaceStore,
  patch: Partial<WorkspacePresentation>,
  key = state.sessionId ?? "",
) {
  const presentation = state.presentationBySession[key]
  if (presentation === undefined)
    throw new Error("The workspace presentation owner is missing.")
  return {
    presentationBySession: {
      ...state.presentationBySession,
      [key]: { ...presentation, ...patch },
    },
  }
}

export const useWorkspaceStore = create<WorkspaceStore>((set, get) => ({
  tabs: [],
  sessionId: undefined,
  presentationBySession: {
    "": { open: false, expanded: false, activeId: undefined },
  },
  setOpen: (open) => set((state) => updatePresentation(state, { open })),
  setExpanded: (expanded) =>
    set((state) => updatePresentation(state, { expanded })),
  setSession(sessionId) {
    const current = get()
    if (current.sessionId === sessionId) return
    const key = sessionId ?? ""
    if (current.presentationBySession[key] !== undefined) {
      set({ sessionId })
      return
    }
    const draft = current.presentationBySession[""]
    if (
      sessionId !== undefined &&
      sessionId !== settingsWorkspaceId &&
      draft !== undefined &&
      current.tabs.some((tab) => tab.workspaceSessionId === undefined)
    ) {
      // Claim early tabs without leaving the unallocated draft open with no tabs.
      set({
        sessionId,
        tabs: current.tabs.map((tab) =>
          tab.workspaceSessionId === undefined
            ? { ...tab, workspaceSessionId: sessionId }
            : tab,
        ),
        presentationBySession: {
          ...current.presentationBySession,
          "": { open: false, expanded: false, activeId: undefined },
          [sessionId]: draft,
        },
      })
      return
    }
    const existing = current.tabs.find(
      (tab) => tab.workspaceSessionId === sessionId,
    )
    const { open, expanded } = selectWorkspacePresentation(current)
    const canOpen = Boolean(existing) && !sessionId?.startsWith("draft_")
    set({
      sessionId,
      presentationBySession: {
        ...current.presentationBySession,
        [key]: {
          open: canOpen && open,
          expanded: canOpen && expanded,
          activeId: existing?.id,
        },
      },
    })
  },
  removeSession(sessionId) {
    if (get().sessionId === sessionId) get().setSession(undefined)
    const state = get()
    const { [sessionId]: _removed, ...presentationBySession } =
      state.presentationBySession
    set({
      tabs: state.tabs.filter((tab) => tab.workspaceSessionId !== sessionId),
      presentationBySession,
    })
  },
  activate(id) {
    const current = get()
    const tab = current.tabs.find((candidate) => candidate.id === id)
    if (!tab || tab.workspaceSessionId !== current.sessionId) return
    const { open, expanded, activeId, recentChatIds: recent = [] } =
      selectWorkspacePresentation(current)
    set(
      updatePresentation(current, {
        open: true,
        activeId: id,
        // Editing and inspecting the same goal share a return destination.
        ...(tab.kind === "goal" && (!open || activeId !== id)
          ? { goalReturn: { open, activeId }, expanded: open && expanded }
          : {}),
        ...(tab.kind === "chat"
          ? { recentChatIds: [id, ...recent.filter((other) => other !== id)] }
          : {}),
      }),
    )
  },
  addTab(kind, sourceSessionId, origin) {
    const reusable =
      kind === "launcher" ||
      kind === "changes" ||
      kind === "files" ||
      kind === "computer" ||
      kind === "agents"
        ? get().tabs.find(
            (tab) =>
              tab.kind === kind &&
              tab.workspaceSessionId === get().sessionId &&
              (tab.kind !== "agents" ||
                tab.sourceSessionId === sourceSessionId),
          )
        : undefined
    if (reusable) {
      get().activate(reusable.id)
      return reusable.id
    }
    const id = `workspace_${crypto.randomUUID()}`
    const ordinal =
      get().tabs.reduce(
        (highest, tab) =>
          tab.kind === "chat" && tab.workspaceSessionId === get().sessionId
            ? Math.max(highest, tab.ordinal ?? 1)
            : highest,
        0,
      ) + 1
    const tab: WorkspaceTab =
      kind === "chat"
        ? {
            id,
            kind,
            ...(get().sessionId === undefined
              ? {}
              : { workspaceSessionId: get().sessionId }),
            draft: textInputDraft(origin?.question ?? ""),
            composerFocusRevision: 1,
            ...(origin === undefined ? {} : { origin }),
            excerpts: [],
            ordinal,
            ...(sourceSessionId === undefined ? {} : { sourceSessionId }),
          }
        : kind === "agents"
          ? {
              id,
              kind,
              ...(get().sessionId === undefined
                ? {}
                : { workspaceSessionId: get().sessionId }),
              ...(sourceSessionId ? { sourceSessionId } : {}),
            }
          : {
              id,
              kind,
              ...(get().sessionId === undefined
                ? {}
                : { workspaceSessionId: get().sessionId }),
            }
    set({ tabs: [...get().tabs, tab] })
    get().activate(id)
    return id
  },
  reopenSideChat(sourceSessionId, activity, origin) {
    const current = get()
    const open = current.tabs.find(
      (tab) =>
        tab.kind === "chat" &&
        tab.sessionId === activity.id &&
        tab.workspaceSessionId === current.sessionId,
    )
    if (open) {
      current.activate(open.id)
      return open.id
    }
    const id = current.addTab("chat", sourceSessionId, origin)
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.kind === "chat" && tab.id === id
          ? {
              ...tab,
              sessionId: activity.id,
              running: activity.running,
              ...(activity.title ? { title: activity.title } : {}),
            }
          : tab,
      ),
    }))
    return id
  },
  bindSideChat(id, sessionId) {
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.kind === "chat" && tab.id === id ? { ...tab, sessionId } : tab,
      ),
    }))
  },
  consumeChatFocus(id, revision) {
    set((state) => ({
      tabs: state.tabs.map((tab) => {
        if (
          tab.kind !== "chat" ||
          tab.id !== id ||
          tab.composerFocusRevision !== revision
        )
          return tab
        const { composerFocusRevision: _focus, ...rest } = tab
        return rest
      }),
    }))
  },
  closeTab(id) {
    const current = get()
    const closed = current.tabs.find((tab) => tab.id === id)
    if (!closed) return
    const remaining = current.tabs.filter((tab) => tab.id !== id)
    set({
      tabs: remaining,
      presentationBySession: Object.fromEntries(
        Object.entries(current.presentationBySession).map(
          ([session, presentation]) => {
            const ownerSession = session || undefined
            const recentChatIds = presentation.recentChatIds?.filter(
              (other) => other !== id,
            )
            const restore =
              presentation.activeId === id && closed.kind === "goal"
                ? presentation.goalReturn
                : undefined
            let activeId = presentation.activeId
            if (activeId === id) {
              const previous = restore
                ? remaining.find((tab) => tab.id === restore.activeId)
                : undefined
              activeId =
                previous?.id ??
                remaining.findLast(
                  (tab) => tab.workspaceSessionId === ownerSession,
                )?.id
            }
            const emptied =
              closed.workspaceSessionId === ownerSession &&
              !remaining.some((tab) => tab.workspaceSessionId === ownerSession)
            return [
              session,
              {
                ...presentation,
                activeId,
                ...(emptied
                  ? { open: false, expanded: false, goalReturn: undefined }
                  : restore
                    ? {
                        open: presentation.open && restore.open && !!activeId,
                        expanded: false,
                        goalReturn: undefined,
                      }
                    : {}),
                ...(recentChatIds ? { recentChatIds } : {}),
              },
            ]
          },
        ),
      ),
    })
  },
  openGoal(mode) {
    const { tabs, sessionId } = get()
    const existing = tabs.find(
      (tab) => tab.kind === "goal" && tab.workspaceSessionId === sessionId,
    )
    const goal: WorkspaceTab = {
      id: existing?.id ?? `workspace_${crypto.randomUUID()}`,
      kind: "goal",
      workspaceSessionId: sessionId,
      mode,
      revision: existing?.kind === "goal" ? existing.revision + 1 : 1,
    }
    set({
      tabs: existing
        ? tabs.map((tab) => (tab === existing ? goal : tab))
        : [...tabs, goal],
    })
    get().activate(goal.id)
  },
  openChanges(path, staged = false) {
    const id = get().addTab("changes")
    set({
      tabs: get().tabs.map((tab) => {
        if (tab.id !== id || tab.kind !== "changes") return tab
        return {
          ...tab,
          target: {
            ...(path === undefined ? {} : { path }),
            staged,
            requestId: crypto.randomUUID(),
          },
        }
      }),
    })
  },
  openConfigFile(cwd, projectId) {
    const { tabs, activate } = get()
    // Opening from the form always leaves the form alongside the editor.
    if (selectWorkspacePresentation(get()).expanded) get().setExpanded(false)
    const existing = tabs.find(
      (tab) =>
        tab.kind === "config" && tab.cwd === cwd && tab.projectId === projectId,
    )
    if (existing) {
      activate(existing.id)
      return
    }
    const id = `workspace_${crypto.randomUUID()}`
    set({
      tabs: [
        ...tabs,
        {
          id,
          kind: "config",
          cwd,
          projectId,
          workspaceSessionId: settingsWorkspaceId,
        },
      ],
    })
    activate(id)
  },
  openFile(path, cwd, lineRange) {
    const lineTarget: FileLineTarget | undefined =
      lineRange === undefined ||
      !Number.isSafeInteger(lineRange.startLine) ||
      lineRange.startLine < 1
        ? undefined
        : {
            startLine: lineRange.startLine,
            ...(lineRange.endLine !== undefined &&
            Number.isSafeInteger(lineRange.endLine) &&
            lineRange.endLine > lineRange.startLine
              ? { endLine: lineRange.endLine }
              : {}),
            requestId: crypto.randomUUID(),
          }
    const existing = get().tabs.find(
      (tab) =>
        tab.kind === "file" &&
        tab.workspaceSessionId === get().sessionId &&
        tab.cwd === cwd &&
        tab.path === path,
    )
    if (existing && existing.kind === "file") {
      if (lineTarget !== undefined || existing.lineTarget !== undefined) {
        const { lineTarget: _previous, ...rest } = existing
        set({
          tabs: get().tabs.map((tab) =>
            tab.id === existing.id
              ? {
                  ...rest,
                  ...(lineTarget === undefined ? {} : { lineTarget }),
                }
              : tab,
          ),
        })
      }
      return get().activate(existing.id)
    }
    const id = `workspace_${crypto.randomUUID()}`
    set({
      tabs: [
        ...get().tabs,
        {
          id,
          kind: "file",
          path,
          cwd,
          ...(lineTarget === undefined ? {} : { lineTarget }),
          ...(get().sessionId === undefined
            ? {}
            : { workspaceSessionId: get().sessionId }),
        },
      ],
    })
    get().activate(id)
  },
  openSkill(path, name, projectId) {
    const current = get()
    const existing = current.tabs.find(
      (tab) =>
        tab.kind === "skill" &&
        tab.workspaceSessionId === current.sessionId &&
        tab.projectId === projectId &&
        tab.path === path,
    )
    if (existing) return get().activate(existing.id)
    const id = `workspace_${crypto.randomUUID()}`
    set({
      tabs: [
        ...current.tabs,
        {
          id,
          kind: "skill",
          path,
          name,
          ...(projectId === undefined ? {} : { projectId }),
          ...(current.sessionId === undefined
            ? {}
            : { workspaceSessionId: current.sessionId }),
        },
      ],
    })
    get().activate(id)
  },
  setFileDirty(id, dirty) {
    const current = get().tabs.find((tab) => tab.id === id)
    if (
      (current?.kind !== "file" && current?.kind !== "config") ||
      Boolean(current.dirty) === dirty
    )
      return
    set({
      tabs: get().tabs.map((tab) =>
        tab.id === id ? { ...current, dirty } : tab,
      ),
    })
  },
  adoptBrowserPopup(tabId, openerTabId) {
    const { tabs } = get()
    if (tabs.some((tab) => tab.id === tabId)) return
    const opener = tabs.find(
      (tab) => tab.id === openerTabId && tab.kind === "browser",
    )
    if (!opener) return
    set({
      tabs: [
        ...tabs,
        {
          id: tabId,
          kind: "browser",
          title: "Browser popup",
          ...(opener.workspaceSessionId === undefined
            ? {}
            : { workspaceSessionId: opener.workspaceSessionId }),
        },
      ],
    })
  },
  adoptAgentBrowser(tabId, sessionId) {
    const { tabs } = get()
    if (tabs.some((tab) => tab.id === tabId)) return
    set({
      tabs: [
        ...tabs,
        { id: tabId, kind: "browser", workspaceSessionId: sessionId },
      ],
    })
  },
  openBrowser(initialUrl) {
    const id = `workspace_${crypto.randomUUID()}`
    set({
      tabs: [
        ...get().tabs,
        {
          id,
          kind: "browser",
          initialUrl,
          ...(get().sessionId === undefined
            ? {}
            : { workspaceSessionId: get().sessionId }),
        },
      ],
    })
    get().activate(id)
  },
  openAgents(sourceSessionId, agentId) {
    const id = get().addTab("agents", sourceSessionId)
    get().selectAgent(id, agentId)
    get().setExpanded(false)
  },
  selectAgent(tabId, agentId) {
    set({
      tabs: get().tabs.map((tab) => {
        if (tab.id !== tabId || tab.kind !== "agents") return tab
        const { selectedAgentId: _, ...rest } = tab
        return { ...rest, ...(agentId ? { selectedAgentId: agentId } : {}) }
      }),
    })
  },
  askInSideChat(excerpt, sourceSessionId, sourceTabId, origin) {
    const state = get()
    const available = state.tabs.filter(
      (tab) =>
        tab.kind === "chat" &&
        tab.id !== sourceTabId &&
        tab.workspaceSessionId === state.sessionId &&
        !tab.running &&
        tab.origin?.engineId === origin?.engineId,
    )
    const current =
      available.find(
        (tab) => tab.id === selectWorkspacePresentation(state).activeId,
      ) ??
      selectWorkspacePresentation(state)
        .recentChatIds?.map((id) => available.find((tab) => tab.id === id))
        .find(Boolean) ??
      available.at(-1)
    const source = state.tabs.find(
      (tab) => tab.kind === "chat" && tab.id === sourceTabId,
    )
    const forkSource =
      !origin?.engineId && source?.kind === "chat"
        ? (source.sessionId ?? sourceSessionId)
        : sourceSessionId
    const id = current?.id ?? get().addTab("chat", forkSource, origin)
    get().addChatExcerpt(id, excerpt)
  },
  addChatExcerpt(id, excerpt) {
    const state = get()
    if (
      !state.tabs.some(
        (tab) =>
          tab.id === id &&
          tab.kind === "chat" &&
          tab.workspaceSessionId === state.sessionId,
      )
    )
      return
    set({
      tabs: state.tabs.map((tab) =>
        tab.id === id && tab.kind === "chat"
          ? {
              ...tab,
              excerpts: [...tab.excerpts, excerpt],
              composerFocusRevision: (tab.composerFocusRevision ?? 0) + 1,
            }
          : tab,
      ),
    })
    get().activate(id)
  },
  updateChatExcerpt(tabId, excerpt) {
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.kind === "chat" &&
        tab.id === tabId &&
        tab.workspaceSessionId === state.sessionId
          ? {
              ...tab,
              excerpts: tab.excerpts.map((item) =>
                item.id === excerpt.id ? excerpt : item,
              ),
            }
          : tab,
      ),
    }))
  },
  removeChatExcerpt(tabId, id) {
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.kind === "chat" &&
        tab.id === tabId &&
        tab.workspaceSessionId === state.sessionId
          ? { ...tab, excerpts: tab.excerpts.filter((item) => item.id !== id) }
          : tab,
      ),
    }))
  },
  setChatRunning(id, running) {
    const { tabs } = get()
    const chat = tabs.find((tab) => tab.id === id)
    if (chat?.kind !== "chat" || !!chat.running === running) return
    set({
      tabs: tabs.map((tab) => (tab.id === id ? { ...chat, running } : tab)),
    })
  },
  setBrowserTitle(id, title) {
    const tab = get().tabs.find((entry) => entry.id === id)
    if (tab?.kind !== "browser" || tab.title === title) return
    set({
      tabs: get().tabs.map((entry) =>
        entry.id === id ? { ...tab, title } : entry,
      ),
    })
  },
  updateChatDraft(id, draft, excerpts) {
    const update = (tab: Extract<WorkspaceTab, { kind: "chat" }>) => ({
      ...tab,
      draft,
      excerpts,
    })
    const current = get()
    set({
      tabs: current.tabs.map((tab) =>
        tab.id === id && tab.kind === "chat" ? update(tab) : tab,
      ),
    })
  },
}))
