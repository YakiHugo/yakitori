export { literalMatches } from "../shared/literal-matches.ts"

import type { ThreadSummary } from "./rollout.ts"

export type ThreadSearchOccurrence = Readonly<{
  turnId: string
  itemId: string
  resultItemId?: string
  snippet: string
  snippetMatchRange: Readonly<{ start: number; end: number }>
}>

export function compareThreadSummaries(
  left: ThreadSummary,
  right: ThreadSummary,
): number {
  return (
    right.updatedAt.localeCompare(left.updatedAt) ||
    right.id.localeCompare(left.id)
  )
}

export function threadCursor(summary: ThreadSummary): string {
  return JSON.stringify({ updatedAt: summary.updatedAt, id: summary.id })
}

export function startAfterThreadCursor(
  summaries: readonly ThreadSummary[],
  cursor: string | undefined,
): number {
  if (cursor === undefined) return 0
  const anchor = parseThreadCursor(cursor)
  const index = summaries.findIndex(
    (summary) =>
      summary.updatedAt < anchor.updatedAt ||
      (summary.updatedAt === anchor.updatedAt && summary.id < anchor.id),
  )
  return index < 0 ? summaries.length : index
}

export function snippetForMatch(
  text: string,
  match: Readonly<{ start: number; end: number }>,
): Readonly<{
  snippet: string
  snippetMatchRange: Readonly<{ start: number; end: number }>
}> {
  const start = Math.max(0, match.start - 48)
  const end = Math.min(text.length, match.end + 96)
  return {
    snippet: text.slice(start, end),
    snippetMatchRange: {
      start: match.start - start,
      end: match.end - start,
    },
  }
}

export function parseThreadCursor(cursor: string): Readonly<{
  updatedAt: string
  id: string
}> {
  let value: unknown
  try {
    value = JSON.parse(cursor)
  } catch (cause) {
    throw new Error("Thread cursor is invalid.", { cause })
  }
  if (
    typeof value !== "object" ||
    value === null ||
    !("updatedAt" in value) ||
    typeof value.updatedAt !== "string" ||
    !("id" in value) ||
    typeof value.id !== "string"
  ) {
    throw new Error("Thread cursor is invalid.")
  }
  return { updatedAt: value.updatedAt, id: value.id }
}
