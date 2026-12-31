import type { DatabaseSync, StatementSync } from "node:sqlite"
import {
  displayPageBytes,
  displayPageRecords,
  displayRecord,
  isTranscriptRecord,
} from "./display-window.ts"
import type { SessionTurnOutline } from "../protocol/session-turns.ts"
import type { StoredRolloutItem } from "./rollout.ts"
import { advanceActiveTurn } from "./thread-status.ts"
import type { CompletedTurnsQuery, CompletedTurnsRead } from "./thread-store.ts"

type DisplayRow = Readonly<{ record_json: string; byte_size: number }>
type CompletedTurnRow = Readonly<{
  end_seq: number
  turn_id: string
  activity_count: number
  suppress_legacy_answer: number
}>

export function createDisplayTables(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS display_items (
      thread_id TEXT NOT NULL REFERENCES projection_threads(thread_id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      turn_id TEXT,
      item_id TEXT,
      request_id TEXT,
      assistant_with_text INTEGER NOT NULL,
      successful INTEGER NOT NULL,
      transcript INTEGER NOT NULL,
      origin_id TEXT NOT NULL,
      record_json TEXT,
      byte_size INTEGER NOT NULL,
      PRIMARY KEY (thread_id, seq)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS display_state
      ON display_items (thread_id, kind, seq);
    CREATE INDEX IF NOT EXISTS display_turn
      ON display_items (thread_id, turn_id, kind, seq);
    CREATE INDEX IF NOT EXISTS display_activity
      ON display_items (thread_id, turn_id, seq) WHERE transcript = 0;
    CREATE INDEX IF NOT EXISTS display_summary_items
      ON display_items (thread_id, turn_id, seq) WHERE transcript = 1;
    CREATE INDEX IF NOT EXISTS display_location
      ON display_items (thread_id, turn_id, item_id) WHERE item_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS display_request
      ON display_items (thread_id, request_id, seq) WHERE request_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS display_assistant
      ON display_items (thread_id, turn_id, seq) WHERE assistant_with_text = 1;
    CREATE VIEW IF NOT EXISTS thread_items AS
      SELECT d.thread_id,d.seq,d.kind,d.turn_id,d.item_id,d.request_id,d.assistant_with_text,
        d.successful,d.transcript,d.byte_size,
        CASE WHEN d.record_json IS NOT NULL THEN d.record_json ELSE
          json_object('threadId',json_extract(s.identity,'$.id'),'rolloutId',d.origin_id,'seq',d.seq,
            'createdAt',e.created_at,'item',json_set(e.payload,'$.context.configuration.baseInstructions.text',b.text))
        END AS record_json
      FROM display_items d
      LEFT JOIN session_events e ON d.record_json IS NULL AND e.segment_id=d.origin_id AND e.seq=d.seq
      LEFT JOIN segments s ON s.id=e.segment_id LEFT JOIN instruction_blobs b ON b.hash=e.instruction_hash;
    CREATE TABLE IF NOT EXISTS thread_turns (
      thread_id TEXT NOT NULL REFERENCES projection_threads(thread_id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL,
      end_seq INTEGER NOT NULL,
      completed_at TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('completed', 'failed', 'interrupted')),
      started_at TEXT,
      input_id TEXT,
      activity_count INTEGER NOT NULL,
      suppress_legacy_answer INTEGER NOT NULL,
      PRIMARY KEY (thread_id, end_seq)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS thread_turns_by_id
      ON thread_turns (thread_id, turn_id, end_seq);
  `)
}

// The last start without a terminal is provisional until another turn begins.
// Use the same inclusive cut for a live snapshot and a gap in older history.
const interruptedTurnSql = `
  WITH latest_start AS (
    SELECT turn_id, seq, record_json FROM display_items
    WHERE thread_id = $threadId AND kind = 'turn_started' AND seq <= $through
    ORDER BY seq DESC LIMIT 1
  )
  SELECT $threadId AS thread_id, start.turn_id, $through AS end_seq,
    json_extract(start.record_json, '$.createdAt') AS completed_at,
    'interrupted' AS outcome,
    json_extract(start.record_json, '$.createdAt') AS started_at,
    json_extract(start.record_json, '$.item.inputItemId') AS input_id,
    (SELECT COUNT(*) FROM display_items
      WHERE thread_id = $threadId AND turn_id = start.turn_id AND transcript = 0
        AND seq BETWEEN start.seq AND $through
    ) AS activity_count, 0 AS suppress_legacy_answer
  FROM latest_start AS start
  WHERE NOT EXISTS (
    SELECT 1 FROM display_items
    WHERE thread_id = $threadId AND kind = 'turn_completed' AND seq BETWEEN start.seq AND $through
  )
`

export function applyDisplayEntries(
  database: DatabaseSync,
  threadId: string,
  entries: readonly StoredRolloutItem[],
  activeTurnId: string | undefined,
): void {
  // Most live appends contain no completion, and some have no display row.
  // Prepare on first use and reuse within a batch during journal replay.
  let insert: StatementSync | undefined
  let completeTurn: StatementSync | undefined
  const insertSql = `
    INSERT INTO display_items
      (thread_id, seq, kind, turn_id, item_id, request_id, assistant_with_text, successful, transcript, origin_id, record_json, byte_size)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `
  const completeTurnSql = `
    INSERT INTO thread_turns (
      thread_id, turn_id, end_seq, completed_at, outcome,
      started_at, input_id, activity_count, suppress_legacy_answer
    )
    WITH started AS (
      SELECT record_json FROM thread_items
      WHERE thread_id = ? AND turn_id = ? AND kind = 'turn_started' AND seq < ?
      ORDER BY seq DESC LIMIT 1
    )
    SELECT ?, ?, ?, ?, ?,
      (SELECT json_extract(record_json, '$.createdAt') FROM started),
      (SELECT json_extract(record_json, '$.item.inputItemId') FROM started),
      COUNT(*),
      COALESCE(? AND MAX(seq) > (
        SELECT MAX(seq) FROM thread_items
        WHERE thread_id = ? AND turn_id = ? AND seq < ?
          AND assistant_with_text = 1
      ), 0)
    FROM thread_items
    WHERE thread_id = ? AND turn_id = ? AND seq < ? AND transcript = 0
  `
  for (const entry of entries) {
    const record = displayRecord(entry)
    if (record === undefined) continue
    const { item } = record
    if (
      activeTurnId !== undefined &&
      (item.type === "turn_started" ||
        (item.type === "turn_completed" && item.turnId !== activeTurnId))
    ) {
      // A later task can fail during preparation and emit only its terminal.
      // Close the gap in the display index without inventing a journal event.
      database
        .prepare(`INSERT INTO thread_turns (
          thread_id, turn_id, end_seq, completed_at, outcome,
          started_at, input_id, activity_count, suppress_legacy_answer
        ) ${interruptedTurnSql}`)
        .run({ threadId, through: record.seq - 1 })
    }
    activeTurnId = advanceActiveTurn(activeTurnId, item)
    const turnId =
      item.type === "response_item"
        ? (activeTurnId ?? item.item.turnId)
        : item.type === "turn_context"
          ? (activeTurnId ?? item.context.turnId)
          : "turnId" in item
            ? item.turnId
            : null
    const json = JSON.stringify(record)
    const assistantWithText =
      item.type === "item_completed" &&
      item.item.type === "agent_message" &&
      item.item.content.some((part) => part.text !== "")
    insert ??= database.prepare(insertSql)
    insert.run(
      threadId,
      record.seq,
      item.type,
      turnId,
      item.type === "item_completed"
        ? item.item.itemId
        : item.type === "response_item"
          ? item.item.id
          : null,
      item.type === "response_item" ? item.item.turnId : null,
      assistantWithText ? 1 : 0,
      item.type === "turn_completed" && item.outcome === "completed" ? 1 : 0,
      isTranscriptRecord(record) ? 1 : 0,
      record.rolloutId,
      item.type === "turn_context" ? null : json,
      Buffer.byteLength(json),
    )
    if (item.type === "turn_completed") {
      // Older completions inferred the final answer from entry order.
      // Remember when hidden activity would change that inference.
      completeTurn ??= database.prepare(completeTurnSql)
      completeTurn.run(
        threadId,
        item.turnId,
        record.seq,
        threadId,
        item.turnId,
        record.seq,
        record.createdAt,
        item.outcome,
        item.outcome === "completed" &&
          item.completion?.answerItemIds === undefined
          ? 1
          : 0,
        threadId,
        item.turnId,
        record.seq,
        threadId,
        item.turnId,
        record.seq,
      )
    }
  }
}

type TurnListRow = CompletedTurnRow &
  Readonly<{
    completed_at: string
    outcome: SessionTurnOutline["outcome"]
    started_at: string | null
    input_id: string | null
  }>

export function readCompletedTurns(
  database: DatabaseSync,
  threadId: string,
  query: CompletedTurnsQuery,
): Pick<CompletedTurnsRead, "turns" | "nextBefore" | "nextAfter"> | undefined {
  const watermark =
    query.through === undefined ? Number.MAX_SAFE_INTEGER : query.through - 1
  let before =
    query.before === undefined ? Number.MAX_SAFE_INTEGER : query.before - 1
  const open = database
    .prepare(interruptedTurnSql)
    .get({ threadId, through: watermark }) as TurnListRow | undefined
  // A later append may have indexed this exact cut as interrupted. Only the
  // snapshot knows whether the last turn was still live at that point.
  const through = open ? watermark - 1 : watermark
  const interrupted = open?.turn_id === query.activeTurnId ? undefined : open
  if (query.aroundTurnId !== undefined) {
    const anchor = database
      .prepare(`
      SELECT end_seq FROM thread_turns WHERE thread_id = ? AND turn_id = ? AND end_seq <= ?
      ORDER BY end_seq DESC LIMIT 1
    `)
      .get(threadId, query.aroundTurnId, through) as
      | { end_seq: number }
      | undefined
    const end =
      anchor?.end_seq ??
      (interrupted?.turn_id === query.aroundTurnId
        ? interrupted.end_seq
        : undefined)
    if (end === undefined) return undefined
    before = end + 1
  }
  const forward = query.after !== undefined
  const rows = database
    .prepare(`
    SELECT end_seq, turn_id, completed_at, started_at, input_id, outcome,
      activity_count, suppress_legacy_answer
    FROM thread_turns WHERE thread_id = ? AND end_seq <= ? AND end_seq ${forward ? ">" : "<"} ?
    ORDER BY end_seq ${forward ? "ASC" : "DESC"} LIMIT ?
  `)
    .all(
      threadId,
      through,
      query.after === undefined ? before : query.after - 1,
      query.limit,
    ) as TurnListRow[]
  if (
    interrupted !== undefined &&
    (forward
      ? interrupted.end_seq > (query.after ?? 0) - 1
      : interrupted.end_seq < before)
  ) {
    if (forward) rows.push(interrupted)
    else rows.unshift(interrupted)
    if (rows.length > query.limit) rows.pop()
  }
  const summaryItems =
    query.view === "summary"
      ? database.prepare(`
      SELECT record_json, byte_size FROM thread_items
      WHERE thread_id = ? AND turn_id = ? AND transcript = 1 AND seq > ? AND seq <= ?
        AND kind NOT IN ('turn_context', 'token_count')
      ORDER BY seq
    `)
      : undefined
  const previousEnd =
    summaryItems === undefined
      ? undefined
      : database.prepare(`
    SELECT end_seq FROM thread_turns WHERE thread_id = ? AND end_seq < ?
    ORDER BY end_seq DESC LIMIT 1
  `)
  const turns = []
  let bytes = 0
  let count = 0
  for (const [index, row] of rows.entries()) {
    const records: StoredRolloutItem[] = []
    let complete = true
    const previous = previousEnd?.get(threadId, row.end_seq) as
      | { end_seq: number }
      | undefined
    for (const value of summaryItems?.iterate(
      threadId,
      row.turn_id,
      previous?.end_seq ?? 0,
      row.end_seq,
    ) ?? []) {
      const item = value as DisplayRow
      // Keep each Turn together. An oversized first Turn can still be read,
      // while additional Turns have to fit the display budget.
      if (
        index > 0 &&
        (count >= displayPageRecords ||
          bytes + item.byte_size > displayPageBytes)
      ) {
        complete = false
        break
      }
      const record = parseDisplayRow(item)
      records.push(
        row.suppress_legacy_answer ? hideLegacyAnswer(record) : record,
      )
      bytes += item.byte_size
      count++
    }
    if (!complete) break
    turns.push({
      turnId: row.turn_id,
      completionSeq: row.end_seq + 1,
      completedAt: row.completed_at,
      outcome: row.outcome,
      activityCount: row.activity_count,
      ...(row.started_at === null ? {} : { startedAt: row.started_at }),
      ...(row.input_id === null ? {} : { inputId: row.input_id }),
      ...(summaryItems === undefined ? {} : { records }),
    })
  }
  if (forward) turns.reverse()
  const newest = turns[0]
  const oldest = turns.at(-1)
  if (newest === undefined || oldest === undefined) return { turns }
  const earlier = database
    .prepare(`
    SELECT 1 FROM thread_turns WHERE thread_id = ? AND end_seq < ? LIMIT 1
  `)
    .get(threadId, oldest.completionSeq - 1)
  const later = database
    .prepare(`
    SELECT 1 FROM thread_turns WHERE thread_id = ? AND end_seq > ? AND end_seq <= ? LIMIT 1
  `)
    .get(threadId, newest.completionSeq - 1, through)
  return {
    turns,
    ...(earlier === undefined ? {} : { nextBefore: oldest.completionSeq }),
    ...(later !== undefined ||
    (interrupted !== undefined && interrupted.end_seq >= newest.completionSeq)
      ? { nextAfter: newest.completionSeq }
      : {}),
  }
}

function hideLegacyAnswer(record: StoredRolloutItem): StoredRolloutItem {
  return record.item.type === "turn_completed"
    ? {
        ...record,
        item: {
          ...record.item,
          completion: { ...record.item.completion, answerItemIds: [] },
        },
      }
    : record
}

export function readDisplayActivity(
  database: DatabaseSync,
  threadId: string,
  turnId: string,
  before: number,
): { records: readonly StoredRolloutItem[]; nextBefore?: number } {
  const end = database
    .prepare(`
    SELECT end_seq FROM thread_turns
    WHERE thread_id = ? AND turn_id = ? ORDER BY end_seq DESC LIMIT 1
  `)
    .get(threadId, turnId) as { end_seq: number } | undefined
  const rows = database
    .prepare(`
    SELECT record_json, byte_size FROM thread_items
    WHERE thread_id = ? AND turn_id = ? AND transcript = 0 AND seq < ?
    ORDER BY seq DESC LIMIT ?
  `)
    .iterate(
      threadId,
      turnId,
      // A recovered turn can end on an activity item instead of a terminal.
      end ? Math.min(before, end.end_seq + 1) : before,
      displayPageRecords + 1,
    )
  const records = boundedRows(rows)
  const last = records.at(-1)?.seq
  const hasMore =
    last !== undefined &&
    database
      .prepare(`
    SELECT 1 FROM thread_items
    WHERE thread_id = ? AND turn_id = ? AND transcript = 0 AND seq < ? LIMIT 1
  `)
      .get(threadId, turnId, last) !== undefined
  return {
    records: records.reverse(),
    ...(hasMore ? { nextBefore: last } : {}),
  }
}

export function readInputAdmissions(
  database: DatabaseSync,
  threadId: string,
  requestIds: readonly string[],
): StoredRolloutItem[] {
  const rows = database
    .prepare(`
    SELECT record_json, byte_size FROM thread_items
    WHERE thread_id = ? AND request_id IN (SELECT value FROM json_each(?))
      AND json_extract(record_json, '$.threadId') = thread_id
    ORDER BY seq
  `)
    .all(threadId, JSON.stringify(requestIds)) as unknown as DisplayRow[]
  return rows.map(parseDisplayRow)
}

function boundedRows(
  rows: Iterable<unknown>,
  limit = displayPageRecords,
): StoredRolloutItem[] {
  const records: StoredRolloutItem[] = []
  let bytes = 0
  for (const value of rows) {
    const row = value as DisplayRow
    if (
      records.length > 0 &&
      (records.length === limit || bytes + row.byte_size > displayPageBytes)
    )
      break
    bytes += row.byte_size
    records.push(parseDisplayRow(row))
  }
  return records
}

function parseDisplayRow(row: DisplayRow): StoredRolloutItem {
  return JSON.parse(row.record_json) as StoredRolloutItem
}
