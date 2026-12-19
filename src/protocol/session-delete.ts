// The renderer describes the scope the user saw. Both session owners check
// it again under their deletion lock, including when confirmation is off.
export type DeleteScope = Readonly<{
  parentSessionId?: string
  sideChatIds: readonly string[]
  runningIds: readonly string[]
}>

export function isDeleteScope(value: unknown): value is DeleteScope {
  if (!value || typeof value !== "object") return false
  const ids = (items: unknown) =>
    Array.isArray(items) && items.every((id) => typeof id === "string")
  return (
    (!("parentSessionId" in value) ||
      typeof value.parentSessionId === "string") &&
    "sideChatIds" in value &&
    ids(value.sideChatIds) &&
    "runningIds" in value &&
    ids(value.runningIds)
  )
}

export function coversDeletion(
  allowed: DeleteScope,
  current: DeleteScope,
): boolean {
  return (
    allowed.parentSessionId === current.parentSessionId &&
    current.sideChatIds.every((id) => allowed.sideChatIds.includes(id)) &&
    current.runningIds.every((id) => allowed.runningIds.includes(id))
  )
}
