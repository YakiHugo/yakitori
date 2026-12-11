import type { WorkbenchSession } from "../../protocol/workbench.ts"
import {
  sessionActivityFlags,
  unreadSessionEntries,
} from "../components/session-status.tsx"
import type { Locale } from "../i18n/locale.ts"
import type { Translate } from "../i18n/messages.ts"
import type { SessionReadMark } from "../store/session-read-store.ts"
import {
  allSessionsListKey,
  type ProjectSessionList,
  sessionListKey,
} from "../store/sidebar-store.ts"

export type ActivityOptions = Readonly<{
  showPriority: boolean
  showPinned: boolean
  // undefined = all projects, "" = no project, otherwise project id
  projectId: string | undefined
  // undefined = all engines, "yakitori" = builtin, otherwise ACP engine ID
  engineId: string | undefined
}>

const urgencyOrder = [
  "waiting",
  "failed",
  "unread",
  "working",
  "background",
] as const
type ActivityUrgency = (typeof urgencyOrder)[number]
// Keep the last live urgency until an idle chat is explicitly cleared.
export type ActivityPriority = ReadonlyMap<string, ActivityUrgency>

export type ActivityGroup = Readonly<{
  key: string
  label: string
  sessions: readonly WorkbenchSession[]
}>

export type ActivitySections = Readonly<{
  priority: readonly WorkbenchSession[]
  pinned: readonly WorkbenchSession[]
  groups: readonly ActivityGroup[]
  priorityState: ActivityPriority
  readPriorityIds: ReadonlySet<string>
  unreadAllEntries: readonly SessionReadMark[]
}>

export const defaultActivityOptions: ActivityOptions = {
  showPriority: true,
  showPinned: false,
  projectId: undefined,
  engineId: undefined,
}

const OPTIONS_STORAGE_KEY = "yakitori.sidebarActivityOptions"
const MS_PER_DAY = 86_400_000
const archivedListKey = sessionListKey(undefined, { archived: true })

export function readActivityOptions(): ActivityOptions {
  const raw = globalThis.localStorage?.getItem(OPTIONS_STORAGE_KEY)
  if (!raw) return defaultActivityOptions
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return defaultActivityOptions
    const record = parsed as Record<string, unknown>
    return {
      showPriority: record.showPriority !== false,
      showPinned: record.showPinned === true,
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
    globalThis.localStorage?.removeItem(OPTIONS_STORAGE_KEY)
    return
  }
  globalThis.localStorage?.setItem(OPTIONS_STORAGE_KEY, JSON.stringify(options))
}

export function isActivityFiltered(options: ActivityOptions): boolean {
  return options.projectId !== undefined || options.engineId !== undefined
}

export function hasNonDefaultActivityOptions(
  options: ActivityOptions,
): boolean {
  return (
    !options.showPriority || options.showPinned || isActivityFiltered(options)
  )
}

function sessionAttention(
  session: WorkbenchSession,
  readSeqs: Readonly<Record<string, number>>,
  apiBase: string,
) {
  const unread = unreadSessionEntries(session, readSeqs, apiBase)
  const flags = { ...sessionActivityFlags(session), unread: unread.length > 0 }
  return { urgency: urgencyOrder.find((status) => flags[status]), unread }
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
  apiBase: string,
  previousPriority: ActivityPriority,
): WorkbenchSession[] {
  const globalList = sessionsByProject[allSessionsListKey]
  const hasGlobalPage =
    globalList !== undefined && !globalList.initialPagePending
  const sessions: WorkbenchSession[] = []
  for (const { session, inGlobalList } of cachedActivityRows(
    sessionsByProject,
    deletingIds,
  )) {
    if (
      !hasGlobalPage ||
      inGlobalList ||
      previousPriority.has(session.id) ||
      session.sectionId === "pinned" ||
      sessionAttention(session, readSeqs, apiBase).urgency !== undefined
    ) {
      sessions.push(session)
    }
  }
  return sessions
}

export function hasAttentionSessions(
  sessionsByProject: Readonly<Record<string, ProjectSessionList>>,
  deletingIds: ReadonlySet<string>,
  readSeqs: Readonly<Record<string, number>>,
  apiBase: string,
): boolean {
  for (const { session } of cachedActivityRows(
    sessionsByProject,
    deletingIds,
  )) {
    if (sessionAttention(session, readSeqs, apiBase).urgency !== undefined)
      return true
  }
  return false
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

export function buildActivitySections(
  input: Readonly<{
    sessions: readonly WorkbenchSession[]
    previousPriority: ActivityPriority
    readSeqs: Readonly<Record<string, number>>
    apiBase: string
    options: ActivityOptions
    now?: Date
    locale: Locale
    t: Translate
  }>,
): ActivitySections {
  const { sessions, previousPriority, readSeqs, apiBase, options, locale, t } =
    input
  const now = input.now ?? new Date()

  const nextPriority = new Map<string, ActivityUrgency>()
  let changedUrgency = false
  const readPriorityIds = new Set<string>()
  const priorityRows: { session: WorkbenchSession; rank: number }[] = []
  const pinned: WorkbenchSession[] = []
  const timelineSessions: WorkbenchSession[] = []
  const unreadAllEntries: SessionReadMark[] = []
  for (const session of sessions) {
    const { urgency, unread } = sessionAttention(session, readSeqs, apiBase)
    const previousUrgency = previousPriority.get(session.id)
    const stickyUrgency = urgency ?? previousUrgency
    if (stickyUrgency !== undefined) {
      nextPriority.set(session.id, stickyUrgency)
      if (stickyUrgency !== previousUrgency) changedUrgency = true
    }
    if (!matchesActivityFilter(session, options)) continue
    unreadAllEntries.push(...unread)
    if (options.showPinned && session.sectionId === "pinned") {
      pinned.push(session)
    } else if (options.showPriority && stickyUrgency !== undefined) {
      priorityRows.push({ session, rank: urgencyOrder.indexOf(stickyUrgency) })
      if (urgency === undefined) readPriorityIds.add(session.id)
    } else {
      timelineSessions.push(session)
    }
  }
  priorityRows.sort(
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
    priority: priorityRows.map(({ session }) => session),
    pinned: pinned.sort(comparePinned),
    groups,
    priorityState:
      changedUrgency || nextPriority.size !== previousPriority.size
        ? nextPriority
        : previousPriority,
    readPriorityIds,
    unreadAllEntries,
  }
}
