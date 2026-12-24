export type SessionOrderKey = Readonly<{
  id: string
  updatedAt: string
  sectionPosition?: number
}>

// Session ids and ISO timestamps must sort the same way as SQLite cursors,
// independently of the host's locale.
function compare(left: string, right: string): number {
  return left === right ? 0 : left < right ? -1 : 1
}

export function compareRecentSessions(
  left: SessionOrderKey,
  right: SessionOrderKey,
): number {
  return compare(right.updatedAt, left.updatedAt) || compare(right.id, left.id)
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
