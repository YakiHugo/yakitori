import { create } from "zustand"
import {
  compareRecentSessions,
  compareSectionSessions,
  sidebarTime,
  type SessionOrderKey,
} from "../../shared/session-order.ts"
import type {
  ApiProject,
  ApiSessionDetail,
  ApiSessionSummary,
} from "../../protocol/application.ts"
import type { EngineSessionSummary } from "../../protocol/engine.ts"
import {
  getClientState,
  readActiveSessionRecord,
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
import type {
  SessionPresentation,
  SessionSidebar,
  SidebarChange,
} from "../../protocol/sidebar.ts"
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

type PageStatus = Readonly<{
  // Set on a list created by selection, creation or an initial read, until
  // the first accepted workbench/list response supplies its page and cursor.
  initialPagePending?: true
  nextCursor?: string
  revealedId?: string
  loading?: boolean
  error?: string
}>
export type ProjectSessionList = PageStatus &
  Readonly<{ sessions: WorkbenchSession[] }>
export type SidebarPage = PageStatus &
  Readonly<{
    ids: readonly string[]
    // The cursor's slot stays fixed even when that row moves or disappears.
    boundary?: SessionOrderKey
  }>
type SidebarCatalog = {
  sessionsById: ReadonlyMap<string, WorkbenchSession>
  sessionPages: Record<string, SidebarPage>
}

function requireRow(
  rows: SidebarCatalog["sessionsById"],
  id: string,
): WorkbenchSession {
  const row = rows.get(id)
  if (!row) throw new Error(`Missing sidebar session ${id}`)
  return row
}

// Rendered lists share immutable row references. Selectors must also return a
// stable array when only unrelated state (e.g. a disclosure) changed.
const listViews = new WeakMap<
  SidebarCatalog["sessionPages"],
  {
    rows: SidebarCatalog["sessionsById"]
    lists: Record<string, ProjectSessionList>
  }
>()
export function sidebarLists({
  sessionPages,
  sessionsById,
}: SidebarCatalog): Record<string, ProjectSessionList> {
  const previous = listViews.get(sessionPages)
  if (previous?.rows === sessionsById) return previous.lists
  const lists = Object.fromEntries(
    Object.entries(sessionPages).map(([key, { ids, ...page }]) => {
      const sessions = ids.map((id) => requireRow(sessionsById, id))
      const old = previous?.lists[key]
      if (
        old &&
        old.sessions.length === sessions.length &&
        sessions.every((row, index) => old.sessions[index] === row)
      )
        return [key, old]
      return [key, { ...page, sessions }]
    }),
  )
  listViews.set(sessionPages, { rows: sessionsById, lists })
  return lists
}

export function needsInitialSessionPage(list: PageStatus | undefined): boolean {
  return (
    list === undefined ||
    (list.initialPagePending === true &&
      !list.loading &&
      list.error === undefined)
  )
}

type SidebarData = SidebarCatalog & {
  sidebar: SessionSidebar
  collapsedSections: Record<string, boolean>
  projects: ApiProject[]
  // Last project-list load failure; the sidebar keeps the last good list and
  // shows a retry note while this is set.
  projectsError: string | undefined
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
  applySessionSummary(summary: ApiSessionSummary): void
  applySessionProgress(session: ApiSessionSummary): void
  applySessionActivity(active: ReadonlySet<string>): void
  resetSessionRow(id: string): void
  revealSession(session: WorkbenchSession, created?: boolean): void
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
  addProject(path: string, name: string): Promise<string | undefined>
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
    sessionPages: {},
    sessionsById: new Map(),
    currentProject: undefined,
    collapsedProjects: initialCollapsedFlags("collapsedProjects"),
    activityView: getClientState("sidebarActivityView") === "true",
    deletingSessionIds: new Set(),
  }
}
type NavigationSnapshot = SidebarCatalog &
  Pick<SidebarData, "sidebar"> & {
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

function withoutRemovedEntries(
  sidebar: SessionSidebar,
  removed: Iterable<string>,
) {
  let entries: Record<string, SessionPresentation> | undefined
  for (const id of removed) {
    if (!sidebar.entries[id]) continue
    entries ??= { ...sidebar.entries }
    delete entries[id]
  }
  return entries ? { ...sidebar, entries } : sidebar
}

function projectSidebarSession(
  state: NavigationSnapshot,
  sidebar: SessionSidebar,
  sessionId: string,
  cachedSession?: WorkbenchSession,
): Pick<SidebarData, "sidebar"> & Partial<SidebarCatalog> {
  const session = findCachedSession(state, sessionId) ?? cachedSession
  if (session === undefined) return { sidebar }
  const changed = [withSidebarPresentation(session, sidebar)]
  // Moving one item may renumber other members of a sparse section.
  for (const row of state.sessionsById.values()) {
    if (row.id === sessionId) continue
    const entry = sidebar.entries[row.id]
    if (
      (row.archived ?? false) !== (entry?.archived ?? false) ||
      row.sectionId !== entry?.sectionId ||
      row.sectionPosition !== entry?.sectionPosition ||
      (entry?.title !== undefined && row.title !== entry.title)
    )
      changed.push(withSidebarPresentation(row, sidebar))
  }
  return { sidebar, ...projectRows(state, changed) }
}

export function findCachedSession(
  state: NavigationSnapshot,
  sessionId: string,
): WorkbenchSession | undefined {
  return (
    state.sessionsById.get(sessionId) ??
    (state.selectedSession?.id === sessionId
      ? state.selectedSession
      : undefined)
  )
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
): Pick<NavigationSnapshot, "selectedSession" | "sessionsById"> {
  const row = findSessionSummary(state, sessionId)
  return {
    selectedSession:
      state.selectedSession?.id === sessionId
        ? withGoal(state.selectedSession, goal)
        : state.selectedSession,
    sessionsById: row
      ? new Map(state.sessionsById).set(sessionId, withGoal(row, goal))
      : state.sessionsById,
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

function withProgress(
  session: ApiSessionSummary,
  status: ApiSessionSummary,
): ApiSessionSummary {
  const latestCompletionSeq = Math.max(
    session.latestCompletionSeq ?? 0,
    status.latestCompletionSeq ?? 0,
  )
  return {
    ...session,
    updatedAt: newerTimestamp(session.updatedAt, status.updatedAt),
    ...(status.sidebarAt === undefined
      ? {}
      : { sidebarAt: newerTimestamp(sidebarTime(session), status.sidebarAt) }),
    seq: Math.max(session.seq, status.seq),
    ...(latestCompletionSeq > 0 ? { latestCompletionSeq } : {}),
  }
}

function withSidebarStatus(
  session: ApiSessionSummary,
  status: ApiSessionSummary,
): ApiSessionSummary {
  if (session.rolloutId !== status.rolloutId) return status
  const { sideChats: _sideChats, ...base } = withProgress(session, status)
  return {
    ...base,
    ...(status.title === undefined ? {} : { title: status.title }),
    ...(status.sideChats ? { sideChats: status.sideChats } : {}),
    active: status.active === true,
    ...(status.status === undefined ? {} : { status: status.status }),
  }
}

function reconcilePageRow(
  incoming: WorkbenchSession,
  current: WorkbenchSession | undefined,
  atRequest: WorkbenchSession | undefined,
): WorkbenchSession {
  if (!current) return incoming
  if ("engineId" in current && "engineId" in incoming) {
    const delta = (incoming.revision ?? 0) - (current.revision ?? 0)
    if (delta !== 0) return delta > 0 ? incoming : current
  } else if (
    !("engineId" in current) &&
    !("engineId" in incoming) &&
    current.rolloutId === incoming.rolloutId
  ) {
    // Another page or a live event can advance the row while reading.
    // Accept newer watermarks without reverting an approval or activity.
    if (current.seq > incoming.seq) return current
    if (current !== atRequest && current.seq < incoming.seq)
      return withProgress(current, incoming)
  }
  return current === atRequest ? incoming : current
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

function listOrder(key: string) {
  return key.startsWith("sidebar:section:")
    ? compareSectionSessions
    : compareRecentSessions
}

function orderedIds(
  key: string,
  rows: SidebarCatalog["sessionsById"],
  ids: Set<string>,
) {
  const compare = listOrder(key)
  return [...ids].sort((a, b) =>
    compare(requireRow(rows, a), requireRow(rows, b)),
  )
}

// A search result or a refreshed row can still be visible in another list.
// Release it only when the last page lets go of it.
function replacePages(
  previous: SidebarCatalog,
  sessionPages: SidebarCatalog["sessionPages"],
  sessionsById = previous.sessionsById,
): SidebarCatalog {
  const removed = new Set<string>()
  for (const [key, page] of Object.entries(previous.sessionPages)) {
    const next = sessionPages[key]
    if (page.ids === next?.ids) continue
    for (const id of page.ids) removed.add(id)
  }
  if (removed.size) {
    for (const page of Object.values(sessionPages))
      for (const id of page.ids) removed.delete(id)
  }
  if (!removed.size) return { sessionPages, sessionsById }
  const rows = new Map(sessionsById)
  for (const id of removed) rows.delete(id)
  return { sessionPages, sessionsById: rows }
}

// Pages own membership and cursors. Progress only replaces a shared row.
function projectRows(
  state: SidebarCatalog,
  changes: readonly WorkbenchSession[],
  loadingKey?: string,
): SidebarCatalog {
  const sessionsById = new Map(state.sessionsById)
  const moves = changes.filter((row) => {
    sessionsById.set(row.id, row)
    const old = state.sessionsById.get(row.id)
    return (
      !old ||
      old.projectId !== row.projectId ||
      old.archived !== row.archived ||
      old.sectionId !== row.sectionId ||
      old.sectionPosition !== row.sectionPosition ||
      sidebarTime(old) !== sidebarTime(row)
    )
  })
  let sessionPages = state.sessionPages
  if (moves.length) {
    for (const [key, page] of Object.entries(state.sessionPages)) {
      if (key === loadingKey) continue
      const compare = listOrder(key)
      const boundary = page.boundary
      let ids: Set<string> | undefined
      let revealedId = page.revealedId
      for (const row of moves) {
        const old = state.sessionsById.get(row.id)
        const matches = sessionMatchesList(row, key)
        const present = page.ids.includes(row.id)
        if (!matches && !present) continue
        if (present && matches && old && compare(old, row) === 0) continue
        const withinPage =
          !page.nextCursor || !boundary || compare(row, boundary) <= 0
        if (!present && !withinPage) continue
        ids ??= new Set(page.ids)
        if (matches && (withinPage || row.id === revealedId)) ids.add(row.id)
        else ids.delete(row.id)
        if (row.id === revealedId && (withinPage || !matches))
          revealedId = undefined
      }
      if (!ids) continue
      if (sessionPages === state.sessionPages)
        sessionPages = { ...sessionPages }
      const { revealedId: _previous, ...rest } = page
      sessionPages[key] = {
        ...rest,
        ids: orderedIds(key, sessionsById, ids),
        ...(revealedId ? { revealedId } : {}),
      }
    }
  }
  return { sessionsById, sessionPages }
}

export function findSessionSummary(
  state: Pick<SidebarData, "sessionsById">,
  sessionId: string,
): ApiSessionSummary | undefined {
  const found = state.sessionsById.get(sessionId)
  return found && !("engineId" in found) ? found : undefined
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
  // A deleted or reset session must never reuse an in-flight read's token.
  const summaryReadRevisions = new Map<string, symbol>()

  const unpublishedSessionIds = new Set<string>()
  return {
    sessionListRevisions,
    goalSnapshots,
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
    summaryReadRevisions,
  } = revisions
  const { runTask } = host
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
    // A page in flight may contain a deleted row we haven't seen yet. Keep
    // deletions only for the lifetime of the reads they can race with.
    const pendingReads = new Set<Set<string>>()
    function trackRemovals() {
      const removed = new Set<string>()
      pendingReads.add(removed)
      return removed
    }
    function removeSession(sessionId: string) {
      for (const removed of pendingReads) removed.add(sessionId)
      goalSnapshots.delete(sessionId)
      summaryReadRevisions.delete(sessionId)
      unpublishedSessionIds.delete(sessionId)
      const state = get()
      const sidebar = withoutRemovedEntries(state.sidebar, [sessionId])
      if (!state.sessionsById.has(sessionId)) {
        if (sidebar !== state.sidebar) set({ sidebar })
        return
      }
      const sessionsById = new Map(state.sessionsById)
      sessionsById.delete(sessionId)
      const sessionPages = { ...state.sessionPages }
      for (const [key, page] of Object.entries(sessionPages)) {
        if (!page.ids.includes(sessionId)) continue
        const { revealedId, ...rest } = page
        sessionPages[key] = {
          ...rest,
          ids: page.ids.filter((id) => id !== sessionId),
          ...(revealedId && revealedId !== sessionId ? { revealedId } : {}),
        }
      }
      set({ sidebar, sessionsById, sessionPages })
    }
    const invalidateSessionListReads = (): void => {
      const sessionPages = { ...get().sessionPages }
      let changed = false
      for (const [key, list] of Object.entries(sessionPages)) {
        sessionListRevisions[key] = (sessionListRevisions[key] ?? 0) + 1
        if (list.loading) {
          const { loading: _loading, ...settled } = list
          sessionPages[key] = settled
          changed = true
        }
      }
      if (changed) set({ sessionPages })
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
      const removed = trackRemovals()
      const run = sidebarQueue.then(async () => {
        const change = resolveChange()
        if (change === undefined) return false
        const sessionChange =
          change.type === "session" || change.type === "move-session"
            ? change
            : undefined
        if (sessionChange && removed.has(sessionChange.sessionId)) return false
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
            const response = await getAppRpcClient(host.read().apiBase).request(
              "sidebar/update",
              change,
            )
            if (sessionChange && removed.has(sessionChange.sessionId)) return
            const sidebar = withoutRemovedEntries(response, removed)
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
            !removed.has(pinChange.sessionId) &&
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
        pendingReads.delete(removed)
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
      async runSessionDelete(sessionId, perform) {
        if (get().deletingSessionIds.has(sessionId)) return false
        set((state) => ({
          deletingSessionIds: new Set(state.deletingSessionIds).add(sessionId),
        }))
        try {
          await perform()
          removeSession(sessionId)
          return true
        } catch (cause) {
          useNoticeStore.getState().push({
            message: errorMessage(cause, "Request failed."),
            tone: "error",
            key: `delete-session:${sessionId}`,
          })
          return false
        } finally {
          set((state) => {
            const deletingSessionIds = new Set(state.deletingSessionIds)
            deletingSessionIds.delete(sessionId)
            return { deletingSessionIds }
          })
        }
      },
      applyEngineSummary(summary) {
        if (summary.placement === "side") return
        const previous = get().sessionsById.get(summary.id)
        if (
          previous &&
          "engineId" in previous &&
          previous.revision !== undefined &&
          summary.revision !== undefined &&
          previous.revision > summary.revision
        )
          return
        const row = withSidebarPresentation(
          externalWorkbenchSession(summary),
          get().sidebar,
        )
        set(projectRows(get(), [row]))
      },
      applySessionSummary(summary) {
        const agent = summary.metadata?.agent
        if (
          summary.placement === "side" ||
          (typeof agent === "object" &&
            agent !== null &&
            !Array.isArray(agent) &&
            "kind" in agent &&
            agent.kind === "subagent")
        )
          return
        const current = findSessionSummary(get(), summary.id)
        const row = current ? withSidebarStatus(current, summary) : summary
        set(projectRows(get(), [row]))
      },
      applySessionProgress(detail) {
        const row = findSessionSummary(get(), detail.id)
        if (!row || row.rolloutId !== detail.rolloutId || detail.seq <= row.seq)
          return
        // The stream advances watermarks. Activity and permission transitions
        // come from the navigation feed, even for parked streams.
        set(projectRows(get(), [withProgress(row, detail)]))
      },
      applySessionActivity(active) {
        const changes: ApiSessionSummary[] = []
        for (const row of get().sessionsById.values()) {
          if ("engineId" in row) continue
          const next = active.has(row.id)
          if ((row.active ?? false) === next) continue
          changes.push({
            ...row,
            active: next,
            ...(next && row.status !== "waiting"
              ? { status: "working" }
              : row.status === "working"
                ? { status: "idle" }
                : {}),
          })
        }
        if (changes.length) set(projectRows(get(), changes))
      },
      resetSessionRow(id) {
        const row = findSessionSummary(get(), id)
        if (!row) return
        const {
          active: _active,
          status: _status,
          latestCompletionSeq: _completion,
          ...retained
        } = row
        set(projectRows(get(), [{ ...retained, seq: 0 }]))
      },
      revealSession(summary, created = false) {
        const state = get()
        const row = state.sessionsById.get(summary.id) ?? summary
        if (row.placement === "side") return
        const owner = sessionListKey(row.projectId, row)
        const sessionsById = state.sessionsById.has(row.id)
          ? state.sessionsById
          : new Map(state.sessionsById).set(row.id, row)
        const sessionPages = { ...state.sessionPages }
        sessionPages[owner] ??= { initialPagePending: true, ids: [] }
        let changed = false
        for (const [key, page] of Object.entries(sessionPages)) {
          const matches = sessionMatchesList(row, key)
          const { revealedId, ...rest } = page
          if (!matches && !revealedId) continue
          if (
            !created &&
            (!revealedId || revealedId === row.id) &&
            page.ids.includes(row.id)
          )
            continue
          changed = true
          const ids = new Set(page.ids)
          if (revealedId) ids.delete(revealedId)
          const reveal =
            matches &&
            !created &&
            !ids.has(row.id) &&
            (page.initialPagePending ||
              (page.nextCursor &&
                (!page.boundary || listOrder(key)(row, page.boundary) > 0)))
          if (matches) ids.add(row.id)
          if (matches && created)
            sessionListRevisions[key] = (sessionListRevisions[key] ?? 0) + 1
          sessionPages[key] = {
            ...rest,
            ids: orderedIds(key, sessionsById, ids),
            ...(reveal ? { revealedId: row.id } : {}),
            ...(matches && created ? { loading: false } : {}),
          }
        }
        if (changed) set(replacePages(state, sessionPages, sessionsById))
      },
      subscribeToNavigation(client) {
        client.subscribeToEngineSummaries((summary) => {
          if (getAppRpcClient(host.read().apiBase) === client)
            get().applyEngineSummary(summary)
        })
        client.subscribeToSidebarChanges((notification) => {
          if (getAppRpcClient(host.read().apiBase) !== client) return
          if (notification.removedSessionId !== undefined) {
            removeSession(notification.removedSessionId)
            return
          }
          const sidebar = notification.sidebar
          const sessionId = notification.sessionId
          if (sidebar === undefined && sessionId !== undefined) {
            const revision = Symbol()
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
                get().applySessionSummary(summary)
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
        const rowsAtRequest = get().sessionsById
        const key = sessionListKey(projectId, input)
        const requestRevision = (sessionListRevisions[key] ?? 0) + 1
        sessionListRevisions[key] = requestRevision
        const isCurrent = () =>
          sessionListRevisions[key] === requestRevision &&
          get().sessionPages[key] !== undefined &&
          host.read().apiBase === apiBase
        const page = get().sessionPages[key]
        let cursor = input.append ? page?.nextCursor : undefined
        // A refresh replaces the visible range, not just its first page.
        const pageCount = input.append
          ? 1
          : Math.max(
              1,
              Math.ceil(
                ((page?.ids.length ?? 0) - (page?.revealedId ? 1 : 0)) /
                  sidebarSessionPageSize,
              ),
            )
        set((state) => {
          const { error: _error, ...list } = state.sessionPages[key] ?? {
            initialPagePending: true,
            ids: [],
          }
          return {
            sessionPages: {
              ...state.sessionPages,
              [key]: { ...list, loading: true },
            },
          }
        })
        const removed = trackRemovals()
        let applied = false
        const completed = await runTask(
          async () => {
            const incoming: WorkbenchSession[] = []
            for (let index = 0; index < pageCount; index++) {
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
              incoming.push(...response.sessions)
              cursor = response.nextCursor
              if (!cursor) break
            }
            const state = get()
            const sessions = incoming
              .filter((row) => !removed.has(row.id))
              .map((raw) => {
                const session = reconcilePageRow(
                  raw,
                  state.sessionsById.get(raw.id),
                  rowsAtRequest.get(raw.id),
                )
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
              const current = state.sessionPages[key]
              const { unsentSessionByProject, selection } = host.read()
              const unsentIds = new Set(Object.values(unsentSessionByProject))
              const catalog = projectRows(state, sessions, key)
              const ids = new Set(
                sessions
                  .filter((row) => sessionMatchesList(row, key))
                  .map((row) => row.id),
              )
              const appending = input.append && !current?.initialPagePending
              const selectedId =
                selection.sessionId ?? readActiveSessionRecord()?.sessionId
              const boundary = incoming.at(-1)
              let revealedId: string | undefined
              for (const id of current?.ids ?? []) {
                if (ids.has(id)) continue
                const row = requireRow(catalog.sessionsById, id)
                if (!sessionMatchesList(row, key)) continue
                if (
                  unsentIds.has(id) ||
                  unpublishedSessionIds.has(id) ||
                  (appending && current?.revealedId !== id) ||
                  (row !== rowsAtRequest.get(id) &&
                    (!cursor ||
                      !boundary ||
                      listOrder(key)(row, boundary) <= 0))
                )
                  ids.add(id)
                else if (id === selectedId && cursor) {
                  ids.add(id)
                  revealedId = id
                }
              }
              return replacePages(
                state,
                {
                  ...catalog.sessionPages,
                  [key]: {
                    ids: orderedIds(key, catalog.sessionsById, ids),
                    ...(revealedId ? { revealedId } : {}),
                    ...(cursor ? { nextCursor: cursor } : {}),
                    ...(cursor && boundary ? { boundary } : {}),
                  },
                },
                catalog.sessionsById,
              )
            })
            const selectedId = host.read().selection.sessionId
            const loaded = sidebarLists(get())[key]?.sessions ?? []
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
        pendingReads.delete(removed)
        if (!completed && isCurrent()) {
          set((state) => ({
            sessionPages: {
              ...state.sessionPages,
              [key]: {
                ...state.sessionPages[key],
                ids: state.sessionPages[key]?.ids ?? [],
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
        const removed = trackRemovals()
        await runTask(
          async () => {
            const sidebar = await getAppRpcClient(host.read().apiBase).request(
              "sidebar/read",
              {},
            )
            if (revision !== revisions.sidebarReadRevision) return
            set({ sidebar: withoutRemovedEntries(sidebar, removed) })
          },
          () => revision === revisions.sidebarReadRevision,
          true,
          true,
          {
            preserveInputRecoveryNotice: true,
          },
        )
        pendingReads.delete(removed)
      },
      refreshSidebar: async () => {
        await get().loadSidebar()
        await Promise.all(
          [
            ...new Set([
              sessionListKey(get().currentProject),
              ...Object.keys(get().sessionPages),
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
            const sessionPages = Object.fromEntries(
              Object.entries(state.sessionPages).filter(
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
              ...replacePages(state, sessionPages),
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
          needsInitialSessionPage(get().sessionPages[sessionListKey(projectId)])
        ) {
          await get().loadSessions(projectId)
        }
      },

      addProject: async (inputPath, inputName) => {
        const name = inputName.trim()
        const path = inputPath.trim()
        if (name === "" || host.read().inFlightActions.has("project-open"))
          return undefined
        host.markAction("project-open", true)
        let openedId: string | undefined
        await runTask(async () => {
          const client = getAppRpcClient(host.read().apiBase)
          const { project } = path
            ? await client.request("project/open", { path, name })
            : await client.request("project/create", { name })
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
