import { create } from "zustand"
import type {
  ApiProject,
  ApiSessionDetail,
  ApiSessionSummary,
} from "../../protocol/application.ts"
import type { EngineSessionSummary } from "../../protocol/engine.ts"
import {
  getClientState,
  setClientState,
  subscribeClientState,
} from "./client-state-store.ts"
import { useNoticeStore } from "./notice-store.ts"
import {
  errorMessage,
  type SessionStoreData,
  sessionTaskError,
} from "./session-state.ts"
import type { ThreadGoal } from "../../protocol/goal.ts"
import type { SessionSidebar, SidebarChange } from "../../protocol/sidebar.ts"
import {
  externalWorkbenchSession,
  type WorkbenchSession,
} from "../../protocol/workbench.ts"
import {
  ApiRequestError,
  type AppRpcClient,
  getAppRpcClient,
} from "../lib/rpc-client.ts"

// The sidebar loads each expanded Project's sessions independently; the empty
// key holds the All sessions view, including sessions without a live project.
export const allSessionsListKey = ""
export const sidebarSessionPageSize = 30

export type SidebarListFilter = Readonly<{
  sectionId?: string
  archived?: boolean
}>
export function sessionListKey(
  projectId: string | undefined,
  filter: SidebarListFilter = {},
): string {
  return filter.archived
    ? "sidebar:archived"
    : filter.sectionId === undefined
      ? (projectId ?? allSessionsListKey)
      : `sidebar:section:${filter.sectionId}`
}

export type ProjectSessionList = Readonly<{
  sessions: WorkbenchSession[]
  // Set on a list created by selection, creation or an initial read, until
  // the first accepted workbench/list response supplies its page and cursor.
  initialPagePending?: true
  nextCursor?: string
  loading?: boolean
  error?: string
}>

export function needsInitialSessionPage(
  list: ProjectSessionList | undefined,
): boolean {
  return (
    list === undefined ||
    (list.initialPagePending === true &&
      !list.loading &&
      list.error === undefined)
  )
}

type SidebarData = {
  sidebar: SessionSidebar
  collapsedSections: Record<string, boolean>
  projects: ApiProject[]
  // Last project-list load failure; the sidebar keeps the last good list and
  // shows a retry note while this is set.
  projectsError: string | undefined
  sessionsByProject: Record<string, ProjectSessionList>
  // The Project new sessions are created in (entity-based since the C8-D2
  // cutover); follows the last clicked project or selected session.
  currentProject: string | undefined
  // Project ids the user collapsed in the sidebar; projects expand by
  // default, so only collapsed ids are recorded (persisted locally).
  collapsedProjects: Record<string, boolean>
  // Whether the sidebar shows the chronological Activity View instead of
  // project/section groups (persisted locally).
  activityView: boolean
  // Sessions currently being deleted; hidden optimistically across all sidebar
  // lists until the delete request settles.
  deletingSessionIds: ReadonlySet<string>
}
export type SidebarStore = SidebarData & {
  setActivityView(open: boolean): void
  toggleActivityView(): void
  applyEngineSummary(summary: EngineSessionSummary): void
  removeSessionFromLists(sessionId: string): void
  runSessionDelete(
    sessionId: string,
    perform: () => Promise<void>,
  ): Promise<boolean>
  invalidateSessionListReads(): void
  subscribeToNavigation(client: AppRpcClient): void

  loadSessions(
    projectId: string | undefined,
    input?: Readonly<{ append?: boolean }> & SidebarListFilter,
  ): Promise<boolean>
  setSectionOpen(sectionId: string, open: boolean): void
  loadSidebar(): Promise<void>
  refreshSidebar(): Promise<void>
  changeSidebar(
    change: SidebarChange,
    source?: WorkbenchSession,
  ): Promise<boolean>
  moveSidebarSection(
    sectionId: string,
    direction: "up" | "down",
  ): Promise<boolean>
  loadProjects(): Promise<void>
  toggleProject(projectId: string): Promise<void>
  addProject(path: string, name?: string): Promise<string | undefined>
  updateProject(
    projectId: string,
    input: Readonly<{ name?: string; roots?: readonly string[] }>,
  ): Promise<boolean>
  removeProject(projectId: string): Promise<boolean>
  toggleProjectPinned(projectId: string): Promise<boolean>
  moveProject(
    projectId: string,
    targetId: string,
    after: boolean,
  ): Promise<boolean>
}
export function createInitialSidebarState(): SidebarData {
  return {
    sidebar: { sections: [], entries: {} },
    collapsedSections: initialCollapsedFlags("collapsedSections"),
    projects: [],
    projectsError: undefined,
    sessionsByProject: {},
    currentProject: undefined,
    collapsedProjects: initialCollapsedFlags("collapsedProjects"),
    activityView: getClientState("sidebarActivityView") === "true",
    deletingSessionIds: new Set(),
  }
}
type NavigationSnapshot = Pick<SidebarData, "sidebar" | "sessionsByProject"> & {
  selectedSession: ApiSessionDetail | undefined
}
function replaceProject(
  projects: readonly ApiProject[],
  updated: ApiProject,
): ApiProject[] {
  return projects
    .map((project) => (project.id === updated.id ? updated : project))
    .sort(
      (left, right) =>
        Number(right.pinned) - Number(left.pinned) ||
        left.position - right.position,
    )
}

function optimisticPinnedSidebar(
  state: NavigationSnapshot,
  change: Readonly<{ sessionId: string; sectionId: string | null }>,
): SessionSidebar | undefined {
  const session = findCachedSession(state, change.sessionId)
  if (session === undefined) return
  const entry = { ...state.sidebar.entries[session.id] }
  if (change.sectionId === null) {
    delete entry.sectionId
    delete entry.sectionPosition
  } else if (entry.sectionId !== change.sectionId) {
    entry.sectionId = change.sectionId
    entry.sectionPosition =
      Math.max(
        0,
        ...Object.values(state.sidebar.entries)
          .filter((candidate) => candidate.sectionId === change.sectionId)
          .map((candidate) => candidate.sectionPosition ?? 0),
      ) + 1_000_000
  }
  return {
    ...state.sidebar,
    entries: {
      ...state.sidebar.entries,
      [session.id]: entry,
    },
  }
}

function restoreSidebarSection(
  current: SessionSidebar,
  previous: SessionSidebar,
  sessionId: string,
): SessionSidebar {
  const entries = { ...current.entries }
  const entry = { ...entries[sessionId] }
  const previousEntry = previous.entries[sessionId]
  if (previousEntry?.sectionId === undefined) delete entry.sectionId
  else entry.sectionId = previousEntry.sectionId
  if (previousEntry?.sectionPosition === undefined) delete entry.sectionPosition
  else entry.sectionPosition = previousEntry.sectionPosition
  if (Object.keys(entry).length === 0) delete entries[sessionId]
  else entries[sessionId] = entry
  return { ...current, entries }
}

function projectSidebarSession(
  state: NavigationSnapshot,
  sidebar: SessionSidebar,
  sessionId: string,
  cachedSession?: WorkbenchSession,
): Pick<SidebarData, "sidebar"> &
  Partial<Pick<SidebarData, "sessionsByProject">> {
  const session = findCachedSession(state, sessionId) ?? cachedSession
  if (session === undefined) return { sidebar }
  const projected = withSidebarPresentation(session, sidebar)
  const sessionsByProject = Object.fromEntries(
    Object.entries(state.sessionsByProject).map(([key, list]) => [
      key,
      insertWorkbenchRow(list, key, projected, sidebar),
    ]),
  )
  return { sidebar, sessionsByProject }
}

function insertWorkbenchRow(
  list: ProjectSessionList,
  key: string,
  row: WorkbenchSession,
  sidebar?: SessionSidebar,
): ProjectSessionList {
  const sessions = list.sessions
    .filter((other) => other.id !== row.id)
    .map((other) => (sidebar ? withSidebarPresentation(other, sidebar) : other))
  // The opaque cursor belongs to the last row as originally displayed.
  const anchor = list.sessions.at(-1)
  if (
    sessionMatchesList(row, key) &&
    (!list.nextCursor ||
      !anchor ||
      compareSidebarSessions(key, row, anchor) <= 0)
  )
    sessions.push(row)
  sessions.sort((left, right) => compareSidebarSessions(key, left, right))
  return { ...list, sessions }
}

export function findCachedSession(
  state: NavigationSnapshot,
  sessionId: string,
): WorkbenchSession | undefined {
  for (const list of Object.values(state.sessionsByProject)) {
    const session = list.sessions.find(
      (candidate) => candidate.id === sessionId,
    )
    if (session !== undefined) return session
  }
  return state.selectedSession?.id === sessionId
    ? state.selectedSession
    : undefined
}

export function withSidebarPresentation<T extends WorkbenchSession>(
  session: T,
  sidebar: SessionSidebar,
): T {
  const {
    archived: _archived,
    sectionId: _sectionId,
    sectionPosition: _sectionPosition,
    ...base
  } = session
  return {
    ...base,
    ...sidebar.entries[session.id],
  } as T
}

export function projectGoal(
  state: NavigationSnapshot,
  sessionId: string,
  goal: ThreadGoal | null,
): Pick<NavigationSnapshot, "selectedSession" | "sessionsByProject"> {
  const update = <T extends ApiSessionSummary>(session: T): T => {
    if (session.id !== sessionId) return session
    return withGoal(session, goal)
  }
  return {
    selectedSession:
      state.selectedSession === undefined
        ? undefined
        : update(state.selectedSession),
    sessionsByProject: Object.fromEntries(
      Object.entries(state.sessionsByProject).map(([key, list]) => [
        key,
        {
          ...list,
          sessions: list.sessions.map((session) =>
            "engineId" in session ? session : update(session),
          ),
        },
      ]),
    ),
  }
}

export function withGoal<T extends ApiSessionSummary>(
  session: T,
  goal: ThreadGoal | null,
): T {
  const { goal: _goal, ...base } = session
  return { ...base, ...(goal === null ? {} : { goal }) } as T
}

function newerTimestamp(current: string, incoming: string): string {
  const currentMs = Date.parse(current)
  const incomingMs = Date.parse(incoming)
  if (Number.isNaN(currentMs)) return incoming
  if (Number.isNaN(incomingMs)) return current
  return incomingMs > currentMs ? incoming : current
}

function withSidebarStatus(
  session: ApiSessionSummary,
  status: ApiSessionSummary,
): ApiSessionSummary {
  if (session.rolloutId !== status.rolloutId) return status
  const { sideChats: _sideChats, ...base } = session
  const latestCompletionSeq = Math.max(
    session.latestCompletionSeq ?? 0,
    status.latestCompletionSeq ?? 0,
  )
  return {
    ...base,
    updatedAt: newerTimestamp(session.updatedAt, status.updatedAt),
    ...(status.title === undefined ? {} : { title: status.title }),
    ...(status.sideChats ? { sideChats: status.sideChats } : {}),
    seq: Math.max(session.seq, status.seq),
    active: status.active === true,
    ...(status.status === undefined ? {} : { status: status.status }),
    ...(latestCompletionSeq > 0 ? { latestCompletionSeq } : {}),
  }
}

function projectSessionSummary(
  list: ProjectSessionList,
  key: string,
  summary: ApiSessionSummary,
): ProjectSessionList {
  if (summary.placement === "side") return list
  if (list.sessions.some((session) => session.id === summary.id)) {
    let reordered = false
    const sessions = list.sessions.map((session) => {
      if (session.id !== summary.id || "engineId" in session) return session
      const next = withSidebarStatus(session, summary)
      if (next.updatedAt !== session.updatedAt) reordered = true
      return next
    })
    if (reordered && !key.startsWith("sidebar:section:")) {
      sessions.sort((left, right) => compareSidebarSessions(key, left, right))
    }
    return { ...list, sessions }
  }
  const agent = summary.metadata?.agent
  if (
    typeof agent === "object" &&
    agent !== null &&
    !Array.isArray(agent) &&
    "kind" in agent &&
    agent.kind === "subagent"
  )
    return list
  const sessions = [...list.sessions]
  const anchor = list.sessions.at(-1)
  if (
    sessionMatchesList(summary, key) &&
    (list.nextCursor === undefined ||
      anchor === undefined ||
      compareSidebarSessions(key, summary, anchor) <= 0)
  ) {
    sessions.push(summary)
  }
  if (sessions.length === list.sessions.length && !sessions.includes(summary))
    return list
  sessions.sort((left, right) => compareSidebarSessions(key, left, right))
  return { ...list, sessions }
}

function sessionMatchesList(session: WorkbenchSession, key: string): boolean {
  if (session.placement === "side") return false
  if (key === "sidebar:archived") return session.archived === true
  if (session.archived === true) return false
  if (key.startsWith("sidebar:section:")) {
    return session.sectionId === key.slice("sidebar:section:".length)
  }
  if (key === allSessionsListKey) return true
  return session.projectId === key && session.sectionId === undefined
}

function compareSidebarSessions(
  key: string,
  left: Pick<ApiSessionSummary, "id" | "sectionPosition" | "updatedAt">,
  right: Pick<ApiSessionSummary, "id" | "sectionPosition" | "updatedAt">,
): number {
  if (key.startsWith("sidebar:section:")) {
    const position =
      (left.sectionPosition ?? Number.MAX_SAFE_INTEGER) -
      (right.sectionPosition ?? Number.MAX_SAFE_INTEGER)
    if (position !== 0) return position
    if (
      left.sectionPosition !== undefined &&
      right.sectionPosition !== undefined
    )
      return left.id.localeCompare(right.id)
    return (
      right.updatedAt.localeCompare(left.updatedAt) ||
      right.id.localeCompare(left.id)
    )
  }
  return (
    right.updatedAt.localeCompare(left.updatedAt) ||
    right.id.localeCompare(left.id)
  )
}

export function findSessionSummary(
  state: Pick<SidebarData, "sessionsByProject">,
  sessionId: string,
): ApiSessionSummary | undefined {
  for (const list of Object.values(state.sessionsByProject)) {
    const found = list.sessions.find((session) => session.id === sessionId)
    if (found !== undefined && !("engineId" in found)) return found
  }
  return undefined
}

function initialCollapsedFlags(storageKey: string): Record<string, boolean> {
  const raw = getClientState(storageKey)
  if (raw === undefined) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return {}
    }
    return Object.fromEntries(
      Object.entries(parsed).filter(([, value]) => value === true),
    )
  } catch {
    return {}
  }
}

export function persistCollapsedProjects(
  collapsedProjects: Readonly<Record<string, boolean>>,
): void {
  setClientState("collapsedProjects", JSON.stringify(collapsedProjects))
}

export function createSidebarRevisions() {
  const sessionListRevisions: Record<string, number> = {}
  // Snapshot identity distinguishes a later clear from an earlier null goal.
  const goalSnapshots = new Map<string, Readonly<{ goal: ThreadGoal | null }>>()
  const summarySnapshots = new Map<string, ApiSessionSummary>()
  const summaryReadRevisions = new Map<string, number>()

  const unpublishedSessionIds = new Set<string>()
  return {
    sessionListRevisions,
    goalSnapshots,
    summarySnapshots,
    summaryReadRevisions,
    unpublishedSessionIds,
    sidebarReadRevision: 0,
  }
}
type SidebarHost = {
  read(): {
    apiBase: string
    selectedSession: ApiSessionDetail | undefined
    selection: { sessionId?: string }
    unsentSessionByProject: Readonly<Record<string, string>>
    message: SessionStoreData["message"]
    inFlightActions: ReadonlySet<string>
  }
  setMessage(message: string | undefined): void
  markAction(key: string, active: boolean): void
  runTask(
    task: () => Promise<void>,
    isCurrent?: () => boolean,
    clearMessage?: boolean,
    tracksBusy?: boolean,
    options?: { preserveInputRecoveryNotice?: boolean },
  ): Promise<boolean>
  confirmBackgroundRollout(session: ApiSessionSummary): void
  activeSessionDiscovered(id: string): void
  projectsLoaded(projectId: string | undefined): void
}
export function createSidebarStore(
  revisions: ReturnType<typeof createSidebarRevisions>,
  host: SidebarHost,
) {
  const {
    sessionListRevisions,
    goalSnapshots,
    unpublishedSessionIds,
    summarySnapshots,
    summaryReadRevisions,
  } = revisions
  const { runTask } = host
  const engineSummaries = new Map<string, EngineSessionSummary>()
  const store = create<SidebarStore>()((set, get) => {
    const snapshot = () => ({
      ...get(),
      selectedSession: host.read().selectedSession,
    })
    function present(
      state: SidebarData,
      sidebar: SessionSidebar,
      id: string,
      cached?: WorkbenchSession,
    ) {
      return projectSidebarSession(
        { ...state, selectedSession: host.read().selectedSession },
        sidebar,
        id,
        cached,
      )
    }
    let projectReadRevision = 0
    // Sidebar mutations are serialized through this chain so rapid pin/move
    // clicks each reach the server in click order instead of being dropped
    // while an earlier change is in flight. runTask never rejects, so a failed
    // change cannot wedge the queue.
    let sidebarQueue: Promise<boolean> = Promise.resolve(true)
    let sidebarQueueDepth = 0
    let sidebarQueueError: string | undefined
    const pendingSidebarSessionIds = new Set<string>()
    const pendingSidebarPins = new Map<
      string,
      Readonly<{ sectionId: string | null }>
    >()
    const confirmedSidebarPins = new Set<string>()
    const supersededSidebarPins = new Set<string>()
    const projectPinRevisions: Record<string, number> = {}
    const confirmedProjectPins: Record<string, boolean> = {}
    const pendingProjectPins: Record<string, number> = {}
    const invalidateSessionListReads = (): void => {
      const sessionsByProject = { ...get().sessionsByProject }
      let changed = false
      for (const [key, list] of Object.entries(sessionsByProject)) {
        sessionListRevisions[key] = (sessionListRevisions[key] ?? 0) + 1
        if (list.loading) {
          const { loading: _loading, ...settled } = list
          sessionsByProject[key] = settled
          changed = true
        }
      }
      if (changed) set({ sessionsByProject })
    }

    const enqueueSidebarChange = (
      resolveChange: () => SidebarChange | undefined,
      source?: WorkbenchSession,
    ): Promise<boolean> => {
      if (sidebarQueueDepth === 0) {
        sidebarQueueError = undefined
        host.setMessage(undefined)
      }
      sidebarQueueDepth += 1
      host.markAction("sidebar-update", true)
      const run = sidebarQueue.then(async () => {
        const change = resolveChange()
        if (change === undefined) return false
        const sessionChange =
          change.type === "session" || change.type === "move-session"
            ? change
            : undefined
        const pinChange =
          (change.type === "session" ||
            (change.type === "move-session" &&
              change.beforeSessionId === undefined)) &&
          (change.sectionId === "pinned" || change.sectionId === null)
            ? change
            : undefined
        const changedSession =
          sessionChange === undefined
            ? undefined
            : (findCachedSession(snapshot(), sessionChange.sessionId) ??
              (source?.id === sessionChange.sessionId ? source : undefined))
        if (sessionChange !== undefined)
          pendingSidebarSessionIds.add(sessionChange.sessionId)
        if (pinChange !== undefined && changedSession !== undefined) {
          confirmedSidebarPins.delete(pinChange.sessionId)
          supersededSidebarPins.delete(pinChange.sessionId)
          pendingSidebarPins.set(pinChange.sessionId, {
            sectionId: pinChange.sectionId ?? null,
          })
        }
        const previousSidebar =
          pinChange === undefined ? undefined : get().sidebar
        if (previousSidebar !== undefined && pinChange !== undefined) {
          const sidebar = optimisticPinnedSidebar(snapshot(), {
            sessionId: pinChange.sessionId,
            sectionId: pinChange.sectionId ?? null,
          })
          if (sidebar !== undefined) {
            revisions.sidebarReadRevision += 1
            invalidateSessionListReads()
            set((state) =>
              present(state, sidebar, pinChange.sessionId, changedSession),
            )
          }
        }
        let completed = await runTask(
          async () => {
            const sidebar = await getAppRpcClient(host.read().apiBase).request(
              "sidebar/update",
              change,
            )
            revisions.sidebarReadRevision += 1
            invalidateSessionListReads()
            set((state) =>
              sessionChange !== undefined
                ? present(
                    state,
                    sidebar,
                    sessionChange.sessionId,
                    changedSession,
                  )
                : { sidebar },
            )
            if (sessionChange?.sectionId)
              get().setSectionOpen(sessionChange.sectionId, true)
          },
          () => true,
          false,
        )
        if (
          !completed &&
          pinChange !== undefined &&
          confirmedSidebarPins.has(pinChange.sessionId)
        ) {
          completed = true
          host.setMessage(undefined)
        }
        if (!completed) {
          sidebarQueueError = sessionTaskError(host.read())
          if (
            previousSidebar !== undefined &&
            pinChange !== undefined &&
            !supersededSidebarPins.has(pinChange.sessionId)
          ) {
            revisions.sidebarReadRevision += 1
            invalidateSessionListReads()
            set((state) => {
              const sidebar =
                changedSession === undefined
                  ? previousSidebar
                  : restoreSidebarSection(
                      state.sidebar,
                      previousSidebar,
                      changedSession.id,
                    )
              return present(
                state,
                sidebar,
                pinChange.sessionId,
                changedSession,
              )
            })
          }
        } else if (sidebarQueueError !== undefined) {
          host.setMessage(sidebarQueueError)
        }
        if (sessionChange !== undefined)
          pendingSidebarSessionIds.delete(sessionChange.sessionId)
        if (pinChange !== undefined) {
          pendingSidebarPins.delete(pinChange.sessionId)
          confirmedSidebarPins.delete(pinChange.sessionId)
          supersededSidebarPins.delete(pinChange.sessionId)
        }
        return completed
      })
      sidebarQueue = run
      void run.then(() => {
        sidebarQueueDepth -= 1
        if (sidebarQueueDepth !== 0) return
        host.markAction("sidebar-update", false)
      })
      return run
    }

    return {
      ...createInitialSidebarState(),
      setActivityView(open) {
        if (get().activityView === open) return
        set({ activityView: open })
        setClientState("sidebarActivityView", String(open))
      },
      toggleActivityView() {
        get().setActivityView(!get().activityView)
      },
      invalidateSessionListReads,
      removeSessionFromLists(sessionId) {
        summarySnapshots.delete(sessionId)
        goalSnapshots.delete(sessionId)
        engineSummaries.delete(sessionId)
        invalidateSessionListReads()
        set((state) => ({
          sessionsByProject: Object.fromEntries(
            Object.entries(state.sessionsByProject).map(([key, list]) => [
              key,
              {
                ...list,
                sessions: list.sessions.filter(
                  (session) => session.id !== sessionId,
                ),
              },
            ]),
          ),
        }))
      },
      async runSessionDelete(sessionId, perform) {
        if (get().deletingSessionIds.has(sessionId)) return false
        set((state) => ({
          deletingSessionIds: new Set(state.deletingSessionIds).add(sessionId),
        }))
        let removed = false
        try {
          await perform()
          get().removeSessionFromLists(sessionId)
          removed = true
        } catch (cause) {
          useNoticeStore.getState().push({
            message: errorMessage(cause, "Request failed."),
            tone: "error",
            key: `delete-session:${sessionId}`,
          })
        } finally {
          set((state) => {
            const deletingSessionIds = new Set(state.deletingSessionIds)
            deletingSessionIds.delete(sessionId)
            return { deletingSessionIds }
          })
        }
        if (removed) await get().refreshSidebar()
        return removed
      },
      applyEngineSummary(summary) {
        const previous = engineSummaries.get(summary.id)
        if (
          previous?.revision !== undefined &&
          summary.revision !== undefined &&
          previous.revision > summary.revision
        )
          return
        engineSummaries.set(summary.id, summary)
        set((state) => {
          const row = withSidebarPresentation(
            externalWorkbenchSession(summary),
            state.sidebar,
          )
          return {
            sessionsByProject: Object.fromEntries(
              Object.entries(state.sessionsByProject).map(([key, list]) => [
                key,
                insertWorkbenchRow(list, key, row),
              ]),
            ),
          }
        })
      },
      subscribeToNavigation(client) {
        engineSummaries.clear()
        client.subscribeToEngineSummaries((summary) => {
          if (getAppRpcClient(host.read().apiBase) === client)
            get().applyEngineSummary(summary)
        })
        client.subscribeToSidebarChanges((notification) => {
          if (getAppRpcClient(host.read().apiBase) !== client) return
          const sidebar = notification.sidebar
          const sessionId = notification.sessionId
          if (sidebar === undefined && sessionId !== undefined) {
            const revision = (summaryReadRevisions.get(sessionId) ?? 0) + 1
            summaryReadRevisions.set(sessionId, revision)
            // Discovery must not restore membership captured before a sidebar
            // change or while its optimistic presentation is still pending.
            const presentationRevision = revisions.sidebarReadRevision
            const startedDuringMutation =
              pendingSidebarSessionIds.has(sessionId)
            const isCurrent = () =>
              getAppRpcClient(host.read().apiBase) === client &&
              summaryReadRevisions.get(sessionId) === revision &&
              revisions.sidebarReadRevision === presentationRevision &&
              !startedDuringMutation &&
              !pendingSidebarSessionIds.has(sessionId)
            // Runtime status notifications must not reload the first page of
            // every list: those lists may already contain paginated rows.
            void runTask(
              async () => {
                const response = await client.request("session/summary", {
                  sessionId,
                })
                if (!isCurrent()) return
                const goal = goalSnapshots.get(sessionId)
                const summary =
                  goal === undefined ? response : withGoal(response, goal.goal)
                host.confirmBackgroundRollout(summary)
                summarySnapshots.set(sessionId, summary)
                set((state) => ({
                  sessionsByProject: Object.fromEntries(
                    Object.entries(state.sessionsByProject).map(
                      ([key, list]) => [
                        key,
                        projectSessionSummary(list, key, summary),
                      ],
                    ),
                  ),
                }))
                if (summary.active && summary.placement !== "side")
                  host.activeSessionDiscovered(sessionId)
              },
              isCurrent,
              false,
              false,
              { preserveInputRecoveryNotice: true },
            )
            return
          }
          if (sidebar !== undefined && sessionId !== undefined) {
            const pendingPin = pendingSidebarPins.get(sessionId)
            if (
              pendingPin !== undefined &&
              (sidebar.entries[sessionId]?.sectionId ?? null) ===
                pendingPin.sectionId
            ) {
              confirmedSidebarPins.add(sessionId)
            } else if (pendingPin !== undefined) {
              supersededSidebarPins.add(sessionId)
            }
            const session = findCachedSession(snapshot(), sessionId)
            if (
              session !== undefined ||
              pendingSidebarSessionIds.has(sessionId)
            ) {
              revisions.sidebarReadRevision += 1
              invalidateSessionListReads()
              set((state) => present(state, sidebar, sessionId, session))
              return
            }
          }
          void get().refreshSidebar()
        })
        client.subscribeToProjectChanges(() => {
          void get().loadProjects()
        })
      },

      loadSessions: async (projectId, input = {}) => {
        const apiBase = host.read().apiBase
        const goalsAtRequest = new Map(goalSnapshots)
        const summariesAtRequest = new Map(summarySnapshots)
        const engineSummariesAtRequest = new Map(engineSummaries)
        const key = sessionListKey(projectId, input)
        const requestRevision = (sessionListRevisions[key] ?? 0) + 1
        sessionListRevisions[key] = requestRevision
        const isCurrent = () =>
          sessionListRevisions[key] === requestRevision &&
          host.read().apiBase === apiBase
        const cursor = input.append
          ? get().sessionsByProject[key]?.nextCursor
          : undefined
        set((state) => {
          const { error: _error, ...list } = state.sessionsByProject[key] ?? {
            initialPagePending: true,
            sessions: [],
          }
          return {
            sessionsByProject: {
              ...state.sessionsByProject,
              [key]: { ...list, loading: true },
            },
          }
        })
        let applied = false
        const completed = await runTask(
          async () => {
            const response = await getAppRpcClient(apiBase).request(
              "workbench/list",
              {
                limit: sidebarSessionPageSize,
                ...(input.archived ? { archived: true } : {}),
                ...(input.sectionId === undefined
                  ? projectId === undefined
                    ? {}
                    : { sectionId: null }
                  : { sectionId: input.sectionId }),
                ...(cursor === undefined ? {} : { cursor }),
                ...(projectId === undefined ? {} : { projectId }),
              },
            )
            if (!isCurrent()) return
            const sessions = response.sessions.map((session) => {
              const latestGoal = goalSnapshots.get(session.id)
              return !("engineId" in session) &&
                latestGoal !== undefined &&
                latestGoal !== goalsAtRequest.get(session.id)
                ? withGoal(session, latestGoal.goal)
                : session
            })
            for (const session of sessions) {
              if (!("engineId" in session))
                host.confirmBackgroundRollout(session)
              unpublishedSessionIds.delete(session.id)
            }
            set((state) => {
              const current = state.sessionsByProject[key]
              const { unsentSessionByProject, selection } = host.read()
              const unsentIds = new Set(Object.values(unsentSessionByProject))
              const pageIds = new Set(sessions.map((session) => session.id))
              const appending = input.append && !current?.initialPagePending
              // Search can reveal a selected row beyond the first page. Keep
              // that row visible as the seeded list receives its actual page.
              const revealedId =
                current?.initialPagePending && response.nextCursor !== undefined
                  ? selection.sessionId
                  : undefined
              const preserved = (current?.sessions ?? []).filter(
                (session) =>
                  !pageIds.has(session.id) &&
                  (appending ||
                    unsentIds.has(session.id) ||
                    unpublishedSessionIds.has(session.id) ||
                    revealedId === session.id),
              )
              let list: ProjectSessionList = {
                sessions: [...preserved, ...sessions],
                ...(response.nextCursor === undefined
                  ? {}
                  : { nextCursor: response.nextCursor }),
              }
              for (const [sessionId, summary] of summarySnapshots) {
                if (summary !== summariesAtRequest.get(sessionId))
                  list = projectSessionSummary(list, key, summary)
              }
              for (const [id, summary] of engineSummaries) {
                if (summary !== engineSummariesAtRequest.get(id))
                  list = insertWorkbenchRow(
                    list,
                    key,
                    withSidebarPresentation(
                      externalWorkbenchSession(summary),
                      state.sidebar,
                    ),
                  )
              }
              return {
                sessionsByProject: {
                  ...state.sessionsByProject,
                  [key]: list,
                },
              }
            })
            const selectedId = host.read().selection.sessionId
            const loaded = get().sessionsByProject[key]?.sessions ?? []
            for (const session of loaded) {
              if (
                !("engineId" in session) &&
                session.active &&
                (selectedId !== undefined || session !== loaded[0])
              )
                host.activeSessionDiscovered(session.id)
            }
            applied = true
          },
          isCurrent,
          true,
          true,
          { preserveInputRecoveryNotice: true },
        )
        if (!completed && isCurrent()) {
          set((state) => ({
            sessionsByProject: {
              ...state.sessionsByProject,
              [key]: {
                ...state.sessionsByProject[key],
                sessions: state.sessionsByProject[key]?.sessions ?? [],
                loading: false,
                error: "Could not load sessions.",
              },
            },
          }))
        }
        return completed && applied
      },

      setSectionOpen: (sectionId, open) => {
        const collapsedSections = { ...get().collapsedSections }
        if (open) delete collapsedSections[sectionId]
        else collapsedSections[sectionId] = true
        set({ collapsedSections })
        setClientState("collapsedSections", JSON.stringify(collapsedSections))
      },
      loadSidebar: async () => {
        const revision = ++revisions.sidebarReadRevision
        await runTask(
          async () => {
            const sidebar = await getAppRpcClient(host.read().apiBase).request(
              "sidebar/read",
              {},
            )
            if (revision !== revisions.sidebarReadRevision) return
            set({ sidebar })
          },
          () => revision === revisions.sidebarReadRevision,
          true,
          true,
          {
            preserveInputRecoveryNotice: true,
          },
        )
      },
      refreshSidebar: async () => {
        await get().loadSidebar()
        await Promise.all(
          [
            ...new Set([
              sessionListKey(get().currentProject),
              ...Object.keys(get().sessionsByProject),
            ]),
          ].map((key) =>
            key === "sidebar:archived"
              ? get().loadSessions(undefined, { archived: true })
              : key.startsWith("sidebar:section:")
                ? get().loadSessions(undefined, {
                    sectionId: key.slice("sidebar:section:".length),
                  })
                : get().loadSessions(
                    key === allSessionsListKey ? undefined : key,
                  ),
          ),
        )
      },
      changeSidebar: (change, source) =>
        enqueueSidebarChange(() => change, source),

      moveSidebarSection: (sectionId, direction) =>
        enqueueSidebarChange(() => {
          const sectionIds = get().sidebar.sections.map((section) => section.id)
          const index = sectionIds.indexOf(sectionId)
          const target = index + (direction === "up" ? -1 : 1)
          if (index < 0 || target < 0 || target >= sectionIds.length) return
          const [removed] = sectionIds.splice(index, 1)
          if (removed === undefined) return
          sectionIds.splice(target, 0, removed)
          return { type: "reorder-sections", sectionIds }
        }),

      loadProjects: async () => {
        const revision = ++projectReadRevision
        try {
          const response = await getAppRpcClient(host.read().apiBase).request(
            "project/list",
            {},
          )
          if (revision !== projectReadRevision) return
          const projects = [...response.projects]
          for (const project of projects) {
            if ((pendingProjectPins[project.id] ?? 0) > 0) {
              confirmedProjectPins[project.id] = project.pinned
            }
          }
          set((state) => {
            const liveIds = new Set(projects.map((project) => project.id))
            const sessionsByProject = Object.fromEntries(
              Object.entries(state.sessionsByProject).filter(
                ([key]) =>
                  key === allSessionsListKey ||
                  key.startsWith("sidebar:") ||
                  liveIds.has(key),
              ),
            )
            const collapsedProjects = Object.fromEntries(
              Object.entries(state.collapsedProjects).filter(([id]) =>
                liveIds.has(id),
              ),
            )
            persistCollapsedProjects(collapsedProjects)
            const remembered = getClientState("activeProject")
            // An empty remembered value is an explicit "No project" choice
            // (written by setNewSessionProject/selectSession); only a missing
            // key falls back to the first project.
            const currentProject =
              state.currentProject !== undefined &&
              liveIds.has(state.currentProject)
                ? state.currentProject
                : remembered === ""
                  ? undefined
                  : remembered !== undefined && liveIds.has(remembered)
                    ? remembered
                    : projects[0]?.id
            return {
              projects,
              projectsError: undefined,
              currentProject,
              sessionsByProject,
              collapsedProjects,
            }
          })
          host.projectsLoaded(get().currentProject)
        } catch (error) {
          if (revision !== projectReadRevision) return
          // Servers without a project store answer not_found; the switcher
          // stays hidden there. Other failures keep the last good list and
          // surface a retry note instead of silently showing an empty sidebar.
          if (error instanceof ApiRequestError && error.code === "not_found") {
            set({ projectsError: undefined })
            return
          }
          set({ projectsError: "Could not load projects." })
        }
      },

      toggleProject: async (projectId) => {
        const collapsedProjects = { ...get().collapsedProjects }
        const expanding = collapsedProjects[projectId] === true
        if (expanding) delete collapsedProjects[projectId]
        else collapsedProjects[projectId] = true
        set({ collapsedProjects })
        persistCollapsedProjects(collapsedProjects)
        if (
          expanding &&
          needsInitialSessionPage(
            get().sessionsByProject[sessionListKey(projectId)],
          )
        ) {
          await get().loadSessions(projectId)
        }
      },

      addProject: async (path, name) => {
        const trimmed = path.trim()
        if (trimmed === "" || host.read().inFlightActions.has("project-open"))
          return undefined
        host.markAction("project-open", true)
        let openedId: string | undefined
        await runTask(async () => {
          const { project } = await getAppRpcClient(
            host.read().apiBase,
          ).request("project/open", {
            path: trimmed,
            ...(name === undefined ? {} : { name: name.trim() }),
          })
          set((state) => ({
            projects: [
              ...state.projects.filter((entry) => entry.id !== project.id),
              project,
            ].sort(
              (a, b) =>
                Number(b.pinned) - Number(a.pinned) || a.position - b.position,
            ),
            collapsedProjects: Object.fromEntries(
              Object.entries(state.collapsedProjects).filter(
                ([id]) => id !== project.id,
              ),
            ),
          }))
          persistCollapsedProjects(get().collapsedProjects)
          setClientState("activeProject", project.id)
          openedId = project.id
        })
        host.markAction("project-open", false)
        return openedId
      },

      updateProject: async (projectId, input) => {
        const completed = await runTask(async () => {
          await getAppRpcClient(host.read().apiBase).request("project/update", {
            projectId,
            ...(input.name === undefined ? {} : { name: input.name }),
            ...(input.roots === undefined ? {} : { roots: [...input.roots] }),
          })
        })
        if (completed) await get().loadProjects()
        return completed
      },

      removeProject: async (projectId) => {
        const completed = await runTask(async () => {
          await getAppRpcClient(host.read().apiBase).request("project/delete", {
            projectId,
          })
        })
        if (completed) await get().loadProjects()
        return completed
      },

      moveProject: async (projectId, targetId, after) => {
        if (host.read().inFlightActions.has("project-order")) return false
        const source = get().projects.find(
          (project) => project.id === projectId,
        )
        const target = get().projects.find((project) => project.id === targetId)
        if (
          !source ||
          !target ||
          source.id === target.id ||
          source.pinned !== target.pinned
        )
          return false
        const ordered = [...get().projects]
          .sort((a, b) => a.position - b.position)
          .filter((project) => project.id !== projectId)
        const position =
          ordered.findIndex((project) => project.id === targetId) +
          (after ? 1 : 0)
        host.markAction("project-order", true)
        const done = await runTask(async () => {
          await getAppRpcClient(host.read().apiBase).request("project/move", {
            projectId,
            toPosition: position,
          })
          await get().loadProjects()
        })
        host.markAction("project-order", false)
        return done
      },

      toggleProjectPinned: async (projectId) => {
        const project = get().projects.find(
          (candidate) => candidate.id === projectId,
        )
        if (project === undefined) return false
        const revision = (projectPinRevisions[projectId] ?? 0) + 1
        projectPinRevisions[projectId] = revision
        if ((pendingProjectPins[projectId] ?? 0) === 0)
          confirmedProjectPins[projectId] = project.pinned
        pendingProjectPins[projectId] = (pendingProjectPins[projectId] ?? 0) + 1
        const optimistic = { ...project, pinned: !project.pinned }
        set((state) => ({
          projects: replaceProject(state.projects, optimistic),
        }))
        const completed = await runTask(async () => {
          const { project: updated } = await getAppRpcClient(
            host.read().apiBase,
          ).request("project/update", {
            projectId,
            pinned: optimistic.pinned,
          })
          confirmedProjectPins[projectId] = updated.pinned
          if (projectPinRevisions[projectId] !== revision) return
          set((state) => ({
            projects: replaceProject(state.projects, updated),
          }))
        })
        if (!completed && projectPinRevisions[projectId] === revision) {
          set((state) => {
            const current = state.projects.find(
              (candidate) => candidate.id === projectId,
            )
            if (current === undefined) return {}
            return {
              projects: replaceProject(state.projects, {
                ...current,
                pinned: confirmedProjectPins[projectId] ?? project.pinned,
              }),
            }
          })
        }
        pendingProjectPins[projectId] -= 1
        if (pendingProjectPins[projectId] === 0) {
          delete pendingProjectPins[projectId]
          delete confirmedProjectPins[projectId]
        }
        return completed
      },
    }
  })
  subscribeClientState((changedKeys) => {
    if (
      changedKeys !== undefined &&
      !changedKeys.has("collapsedSections") &&
      !changedKeys.has("collapsedProjects") &&
      !changedKeys.has("sidebarActivityView")
    ) {
      return
    }
    const nextSections = initialCollapsedFlags("collapsedSections")
    const nextProjects = initialCollapsedFlags("collapsedProjects")
    const nextActivity = getClientState("sidebarActivityView") === "true"
    const current = store.getState()
    if (
      JSON.stringify(current.collapsedSections) !==
        JSON.stringify(nextSections) ||
      JSON.stringify(current.collapsedProjects) !==
        JSON.stringify(nextProjects) ||
      current.activityView !== nextActivity
    ) {
      store.setState({
        collapsedSections: nextSections,
        collapsedProjects: nextProjects,
        activityView: nextActivity,
      })
    }
  })
  return store
}
