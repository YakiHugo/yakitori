import type { DatabaseSync, StatementSync } from "node:sqlite"
import type { StoredRolloutItem } from "./rollout.ts"

type IndexedLocation = Readonly<{
  rolloutId: string
  seq: number
  turnId: string
}>

export function createTranscriptLocationTable(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS transcript_locations (
      thread_id TEXT NOT NULL REFERENCES projection_threads(thread_id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      rollout_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      PRIMARY KEY (thread_id, seq)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS transcript_locations_by_item
      ON transcript_locations (thread_id, item_id, seq);
  `)
}

export function indexTranscriptLocations(
  database: DatabaseSync,
  threadId: string,
  records: readonly StoredRolloutItem[],
): void {
  let insert: StatementSync | undefined
  for (const { item, rolloutId, seq } of records) {
    if (item.type !== "response_item" && item.type !== "agent_message") continue
    insert ??= database.prepare(`
      INSERT INTO transcript_locations (thread_id, seq, rollout_id, turn_id, item_id)
      VALUES (?, ?, ?, COALESCE(
        (SELECT turn_id FROM thread_items WHERE thread_id = ? AND seq = ?), ?
      ), ?)
    `)
    insert.run(
      threadId,
      seq,
      rolloutId,
      threadId,
      seq,
      item.item.turnId,
      item.item.id,
    )
  }
}

export function findTranscriptLocation(
  database: DatabaseSync,
  threadId: string,
  itemId: string,
  requestedThrough: number | undefined,
) {
  const { itemCount } = database
    .prepare(`
    SELECT COUNT(*) AS itemCount FROM transcript_locations WHERE thread_id = ?
  `)
    .get(threadId) as { itemCount: number }
  const through = requestedThrough ?? itemCount
  if (through < 1 || through > itemCount) return undefined
  const anchor = database
    .prepare(`
    SELECT rollout_id AS rolloutId, seq FROM transcript_locations
    WHERE thread_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?
  `)
    .get(threadId, itemCount - through) as
    | Pick<IndexedLocation, "rolloutId" | "seq">
    | undefined
  if (anchor === undefined) return undefined
  const matches = database
    .prepare(`
    SELECT rollout_id AS rolloutId, seq, turn_id AS turnId FROM transcript_locations
    WHERE thread_id = ? AND item_id = ? AND seq <= ? LIMIT 2
  `)
    .all(threadId, itemId, anchor.seq) as IndexedLocation[]
  const location = matches.length === 1 ? matches[0] : undefined
  return location === undefined ? undefined : { location, itemCount, anchor }
}
