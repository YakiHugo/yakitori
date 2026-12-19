import type { WorkbenchSession } from "../../protocol/workbench.ts"
import {
  attentionReadEntries,
  sessionActivityFlags,
  unreadSessionEntries,
} from "../components/session-status.tsx"
import type { Locale } from "../i18n/locale.ts"
import type { Translate } from "../i18n/messages.ts"
import {
  getClientState,
  removeClientState,
  setClientState,
} from "../store/client-state-store.ts"
import type { SessionReadMark } from "../store/session-read-store.ts"
import {
  allSessionsListKey,
  type ProjectSessionList,
  sessionListKey,
} from "../store/sidebar-store.ts"

export type ActivityOptions = Readonly<{
  showActive: boolean
  showPinned: boolean
  // undefined = all projects, "" = no project, otherwise project id
  projectId: string | undefined
  // undefined = all engines, "yakitori" = builtin, otherwise ACP engine ID
  engineId: string | undefined
}>

const activeOrder = ["waiting", "working", "background"] as const
const attentionOrder = ["failed", "unread"] as const

export type ActivityGroup = Readonly<{
  key: string
  label: string
  sessions: readonly WorkbenchSession[]
}>

export type ActivitySections = Readonly<{
  active: readonly WorkbenchSession[]
  activePositions: ReadonlyMap<string, number>
  attention: readonly WorkbenchSession[]
  pinned: readonly WorkbenchSession[]
  groups: readonly ActivityGroup[]
  unreadAllEntries: readonly SessionReadMark[]
}>

export const defaultActivityOptions: ActivityOptions = {
  showActive: true,
  showPinned: true,
  projectId: undefined,
  engineId: undefined,
}

export const ACTIVITY_OPTIONS_STATE_KEY = "sidebarActivityOptions"
const MS_PER_DAY = 86_400_000
const archivedListKey = sessionListKey(undefined, { archived: true })

export function readActivityOptions(): ActivityOptions {
  const raw = getClientState(ACTIVITY_OPTIONS_STATE_KEY)
  if (!raw) return defaultActivityOptions
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return defaultActivityOptions
    const record = parsed as Record<string, unknown>
    return {
      showActive: record.showActive !== false,
      showPinned: record.showPinned !== false,
      projectId:
        typeof record.projectId === "string" ? record.projectId : undefined,
      engineId:
        typeof record.engineId === "string" ? record.engineId : undefined,
    }
  } catch {
    return defaultActivityOptions
  }
}

export function writeActivityOptions(options: ActivityOptions): void {
  if (!hasNonDefaultActivityOptions(options)) {
    removeClientState(ACTIVITY_OPTIONS_STATE_KEY)
    return
  }
  setClientState(ACTIVITY_OPTIONS_STATE_KEY, JSON.stringify(options))
}

export function isActivityFiltered(options: ActivityOptions): boolean {
  return options.projectId !== undefined || options.engineId !== undefined
}

export function hasNonDefaultActivityOptions(
  options: ActivityOptions,
): boolean {
  return (
    !options.showActive || !options.showPinned || isActivityFiltered(options)
  )
}

function sessionAttention(
  session: WorkbenchSession,
  readSeqs: Readonly<Record<string, number>>,
) {
  const unread = unreadSessionEntries(session, readSeqs)
  const readMarks = attentionReadEntries(session, readSeqs)
  const flags = {
    ...sessionActivityFlags(session, readSeqs),
    unread: unread.length > 0,
  }
  const active = activeOrder.find((status) => flags[status])
  const attention =
    active === undefined
      ? attentionOrder.find((status) => flags[status])
      : undefined
  return { active, attention, readMarks }
}

function compareByUpdatedDesc(
  left: WorkbenchSession,
  right: WorkbenchSession,
): number {
  const leftMs = Date.parse(left.updatedAt)
  const rightMs = Date.parse(right.updatedAt)
  if (Number.isNaN(leftMs) && !Number.isNaN(rightMs)) return 1
  if (Number.isNaN(rightMs) && !Number.isNaN(leftMs)) return -1
  return rightMs - leftMs || right.id.localeCompare(left.id)
}

function comparePinned(
  left: WorkbenchSession,
  right: WorkbenchSession,
): number {
  const position =
    (left.sectionPosition ?? Number.MAX_SAFE_INTEGER) -
    (right.sectionPosition ?? Number.MAX_SAFE_INTEGER)
  if (position !== 0) return position
  if (
    left.sectionPosition !== undefined &&
    right.sectionPosition !== undefined
  ) {
    return left.id.localeCompare(right.id)
  }
  return compareByUpdatedDesc(left, right)
}

function* cachedActivityRows(
  sessionsByProject: Readonly<Record<string, ProjectSessionList>>,
  deletingIds: ReadonlySet<string>,
) {
  // Prefer the global page when the same chat also appears in a project or section.
  const keys = [
    allSessionsListKey,
    ...Object.keys(sessionsByProject).filter(
      (key) => key !== allSessionsListKey && key !== archivedListKey,
    ),
  ]
  const seen = new Set<string>()
  for (const key of keys) {
    for (const session of sessionsByProject[key]?.sessions ?? []) {
      if (seen.has(session.id)) continue
      seen.add(session.id)
      if (
        session.archived === true ||
        session.placement === "side" ||
        deletingIds.has(session.id)
      )
        continue
      yield { session, inGlobalList: key === allSessionsListKey }
    }
  }
}

export function collectActivitySessions(
  sessionsByProject: Readonly<Record<string, ProjectSessionList>>,
  deletingIds: ReadonlySet<string>,
  readSeqs: Readonly<Record<string, number>>,
): WorkbenchSession[] {
  const globalList = sessionsByProject[allSessionsListKey]
  const hasGlobalPage =
    globalList !== undefined && !globalList.initialPagePending
  const sessions: WorkbenchSession[] = []
  for (const { session, inGlobalList } of cachedActivityRows(
    sessionsByProject,
    deletingIds,
  )) {
    if (hasGlobalPage && !inGlobalList && session.sectionId !== "pinned") {
      const state = sessionAttention(session, readSeqs)
      if (state.active === undefined && state.attention === undefined) continue
    }
    sessions.push(session)
  }
  return sessions
}

export function hasActiveSessions(
  sessionsByProject: Readonly<Record<string, ProjectSessionList>>,
  deletingIds: ReadonlySet<string>,
): boolean {
  for (const { session } of cachedActivityRows(
    sessionsByProject,
    deletingIds,
  )) {
    const flags = sessionActivityFlags(session)
    if (activeOrder.some((status) => flags[status])) return true
  }
  return false
}

export function summarizeDockAttention(
  sessionsByProject: Readonly<Record<string, ProjectSessionList>>,
  deletingIds: ReadonlySet<string>,
  readSeqs: Readonly<Record<string, number>>,
): Readonly<{ attentionCount: number; waitingSessionIds: readonly string[] }> {
  let attentionCount = 0
  const waitingSessionIds: string[] = []
  for (const { session } of cachedActivityRows(
    sessionsByProject,
    deletingIds,
  )) {
    const flags = sessionActivityFlags(session, readSeqs)
    const unread = unreadSessionEntries(session, readSeqs).length > 0
    if (flags.waiting) waitingSessionIds.push(session.id)
    if (flags.waiting || flags.failed || unread) attentionCount += 1
  }
  waitingSessionIds.sort()
  return { attentionCount, waitingSessionIds }
}

export function matchesActivityFilter(
  session: WorkbenchSession,
  options: Pick<ActivityOptions, "projectId" | "engineId">,
): boolean {
  if (options.projectId !== undefined) {
    const targetProject =
      options.projectId === "" ? undefined : options.projectId
    if (session.projectId !== targetProject) return false
  }
  if (options.engineId !== undefined) {
    const sessionEngine = "engineId" in session ? session.engineId : "yakitori"
    if (sessionEngine !== options.engineId) return false
  }
  return true
}

export function activityTimeBucket(
  iso: string,
  now: Date,
  locale: Locale,
  t: Translate,
): Readonly<{ key: string; label: string }> {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) {
    return { key: "earlier", label: t("Earlier") }
  }
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const itemStart = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  )
  const daysAgo = Math.round(
    (todayStart.getTime() - itemStart.getTime()) / MS_PER_DAY,
  )
  if (daysAgo <= 0) return { key: "today", label: t("Today") }
  if (daysAgo === 1) return { key: "yesterday", label: t("Yesterday") }
  if (daysAgo <= 6) {
    return {
      key: `weekday:${itemStart.getFullYear()}-${itemStart.getMonth() + 1}-${itemStart.getDate()}`,
      label: new Intl.DateTimeFormat(locale, { weekday: "long" }).format(date),
    }
  }
  if (daysAgo <= 29) {
    return { key: "previous-30-days", label: t("Previous 30 days") }
  }
  const sameYear = date.getFullYear() === now.getFullYear()
  return {
    key: `month:${itemStart.getFullYear()}-${itemStart.getMonth() + 1}`,
    label: new Intl.DateTimeFormat(
      locale,
      sameYear ? { month: "long" } : { year: "numeric", month: "long" },
    ).format(date),
  }
}

function updateActivePositions(
  sessions: WorkbenchSession[],
  previous: ReadonlyMap<string, number> | undefined,
): ReadonlyMap<string, number> {
  if (
    previous?.size === sessions.length &&
    sessions.every(({ id }) => previous.has(id))
  ) {
    return previous
  }
  // Progress changes updatedAt on both foreground and parked streams. Only
  // newly active chats use recency, ahead of chats already in the view.
  sessions.sort(
    (left, right) =>
      (previous?.get(left.id) ?? -1) - (previous?.get(right.id) ?? -1) ||
      compareByUpdatedDesc(left, right),
  )
  return new Map(sessions.map(({ id }, index) => [id, index]))
}

export function buildActivitySections(
  input: Readonly<{
    sessions: readonly WorkbenchSession[]
    activePositions?: ReadonlyMap<string, number>
    readSeqs: Readonly<Record<string, number>>
    options: ActivityOptions
    now?: Date
    locale: Locale
    t: Translate
  }>,
): ActivitySections {
  const { sessions, readSeqs, options, locale, t } = input
  const now = input.now ?? new Date()

  const activeSessions: WorkbenchSession[] = []
  const activeRows: { session: WorkbenchSession; rank: number }[] = []
  const attentionRows: { session: WorkbenchSession; rank: number }[] = []
  const pinned: WorkbenchSession[] = []
  const timelineSessions: WorkbenchSession[] = []
  const unreadAllEntries: SessionReadMark[] = []
  for (const session of sessions) {
    const { active, attention, readMarks } = sessionAttention(session, readSeqs)
    // Temporary priority changes and filters must not reset a chat's place.
    if (active !== undefined) activeSessions.push(session)
    if (!matchesActivityFilter(session, options)) continue
    unreadAllEntries.push(...readMarks)
    if (options.showActive && active !== undefined) {
      activeRows.push({ session, rank: activeOrder.indexOf(active) })
    } else if (options.showActive && attention !== undefined) {
      attentionRows.push({ session, rank: attentionOrder.indexOf(attention) })
    } else if (options.showPinned && session.sectionId === "pinned") {
      pinned.push(session)
    } else {
      timelineSessions.push(session)
    }
  }
  const activePositions = updateActivePositions(
    activeSessions,
    input.activePositions,
  )
  activeRows.sort(
    (left, right) =>
      left.rank - right.rank ||
      (activePositions.get(left.session.id) ?? 0) -
        (activePositions.get(right.session.id) ?? 0),
  )
  attentionRows.sort(
    (left, right) =>
      left.rank - right.rank ||
      compareByUpdatedDesc(left.session, right.session),
  )

  const groups: {
    key: string
    label: string
    sessions: WorkbenchSession[]
  }[] = []
  for (const session of timelineSessions.sort(compareByUpdatedDesc)) {
    const bucket = activityTimeBucket(session.updatedAt, now, locale, t)
    const previous = groups.at(-1)
    if (previous?.key === bucket.key) {
      previous.sessions.push(session)
    } else {
      groups.push({ key: bucket.key, label: bucket.label, sessions: [session] })
    }
  }

  return {
    active: activeRows.map(({ session }) => session),
    activePositions,
    attention: attentionRows.map(({ session }) => session),
    pinned: pinned.sort(comparePinned),
    groups,
    unreadAllEntries,
  }
}
