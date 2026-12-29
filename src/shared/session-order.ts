export type SessionOrderKey = Readonly<{
  id: string
  createdAt: string
  sidebarAt?: string
  sectionPosition?: number
}>

// Progress and bookkeeping advance updatedAt independently of user input.
export function sidebarTime(row: SessionOrderKey): string {
  return row.sidebarAt ?? row.createdAt
}

// User-role history also includes automated prompts and messages from peers.
export function isSidebarInput(
  id: string,
  metadata?: Readonly<{ source?: string; provenance?: unknown }>,
): boolean {
  return (
    (id.startsWith("input_") || id.startsWith("message_")) &&
    (metadata?.source ?? "human") === "human" &&
    metadata?.provenance === undefined
  )
}

// Session ids and ISO timestamps must sort the same way as SQLite cursors,
// independently of the host's locale.
function compare(left: string, right: string): number {
  return left === right ? 0 : left < right ? -1 : 1
}

export function compareUpdatedSessions(
  left: Readonly<{ id: string; updatedAt: string }>,
  right: Readonly<{ id: string; updatedAt: string }>,
): number {
  return compare(right.updatedAt, left.updatedAt) || compare(right.id, left.id)
}

export function compareRecentSessions(
  left: SessionOrderKey,
  right: SessionOrderKey,
): number {
  return (
    Date.parse(sidebarTime(right)) - Date.parse(sidebarTime(left)) ||
    compare(right.id, left.id)
  )
}

export function compareSectionSessions(
  left: SessionOrderKey,
  right: SessionOrderKey,
): number {
  if (left.sectionPosition === undefined)
    return right.sectionPosition === undefined
      ? compareRecentSessions(left, right)
      : 1
  if (right.sectionPosition === undefined) return -1
  return (
    left.sectionPosition - right.sectionPosition || compare(left.id, right.id)
  )
}
