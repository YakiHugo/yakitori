import type { DatabaseSync } from "node:sqlite"
import type {
  EngineChangePage,
  EngineQueueDelta,
  EngineSessionActivity,
  EngineSessionChange,
  EngineSessionQueue,
  EngineSessionSnapshot,
  EngineSessionSummary,
} from "../protocol/engine.ts"

type Observed = EngineSessionSnapshot["events"][number]
type Receipt = EngineSessionSnapshot["requests"][number]
type ReceiptPatch = Omit<Receipt, "input"> | Receipt

export function initializeExternalSessionChanges(db: DatabaseSync): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS external_turn_outcomes ON external_events(session_id,json_extract(data,'$.event.turnId'),seq DESC) WHERE json_valid(data) AND json_extract(data,'$.event.type')='turn.status';
    CREATE INDEX IF NOT EXISTS external_turn_receipts ON external_requests(session_id,json_extract(data,'$.turnId')) WHERE json_valid(data);
    CREATE TABLE IF NOT EXISTS external_changes (
      session_id TEXT NOT NULL REFERENCES external_sessions(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL, event_seq INTEGER, receipts TEXT, summary TEXT, queue TEXT,
      PRIMARY KEY(session_id, seq)
    );
    CREATE TABLE IF NOT EXISTS external_activity_turns (
      session_id TEXT NOT NULL REFERENCES external_sessions(id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL, background INTEGER NOT NULL, PRIMARY KEY(session_id, turn_id)
    );
    CREATE TABLE IF NOT EXISTS external_activity_permissions (
      session_id TEXT NOT NULL REFERENCES external_sessions(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL, turn_id TEXT NOT NULL, PRIMARY KEY(session_id, request_id)
    );
    CREATE TABLE IF NOT EXISTS external_activity_tools (
      session_id TEXT NOT NULL REFERENCES external_sessions(id) ON DELETE CASCADE,
      tool_id TEXT NOT NULL, turn_id TEXT NOT NULL, PRIMARY KEY(session_id, tool_id)
    );
  `)
  if (
    !db
      .prepare("PRAGMA table_info(external_changes)")
      .all()
      .some(({ name }) => name === "queue")
  )
    db.exec("ALTER TABLE external_changes ADD COLUMN queue TEXT")
  if (
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE name='external_advance_change_head'",
      )
      .get()
  )
    return
  // Install the heads and seed existing sessions atomically. Subsequent legacy
  // imports use the same insert triggers, including out-of-order imported rows.
  db.exec("SAVEPOINT initialize_external_heads")
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS external_session_heads (
        session_id TEXT PRIMARY KEY REFERENCES external_sessions(id) ON DELETE CASCADE,
        event_seq INTEGER NOT NULL DEFAULT 0, change_seq INTEGER NOT NULL DEFAULT 0
      ) WITHOUT ROWID;
      INSERT OR IGNORE INTO external_session_heads(session_id,event_seq,change_seq)
        SELECT s.id,
          coalesce((SELECT seq FROM external_events WHERE session_id=s.id ORDER BY seq DESC LIMIT 1),0),
          coalesce((SELECT seq FROM external_changes WHERE session_id=s.id ORDER BY seq DESC LIMIT 1),0)
        FROM external_sessions s;
      CREATE TRIGGER IF NOT EXISTS external_advance_event_head AFTER INSERT ON external_events
      BEGIN
        INSERT INTO external_session_heads(session_id,event_seq) VALUES(NEW.session_id,NEW.seq)
        ON CONFLICT(session_id) DO UPDATE SET event_seq=excluded.event_seq
        WHERE event_seq<excluded.event_seq;
      END;
      CREATE TRIGGER IF NOT EXISTS external_advance_change_head AFTER INSERT ON external_changes
      BEGIN
        INSERT INTO external_session_heads(session_id,change_seq) VALUES(NEW.session_id,NEW.seq)
        ON CONFLICT(session_id) DO UPDATE SET change_seq=excluded.change_seq
        WHERE change_seq<excluded.change_seq;
      END;
    `)
    db.exec("RELEASE initialize_external_heads")
  } catch (error) {
    db.exec(
      "ROLLBACK TO initialize_external_heads; RELEASE initialize_external_heads",
    )
    throw error
  }
}

export function externalSessionActivity(
  db: DatabaseSync,
  id: string,
): EngineSessionActivity {
  const row = db
    .prepare(`SELECT
    (SELECT turn_id FROM external_activity_turns WHERE session_id=s.id AND background=0) AS foreground,
    (SELECT COUNT(*) FROM external_activity_permissions WHERE session_id=s.id) AS permissions,
    (json_extract(s.data,'$.observingBackground') = 1 OR
     EXISTS(SELECT 1 FROM external_activity_tools WHERE session_id=s.id)) AS background
    FROM external_sessions s WHERE s.id=?`)
    .get(id)
  const activeTurnId =
    typeof row?.foreground === "string" ? row.foreground : undefined
  const pendingApprovalCount = Number(row?.permissions ?? 0)
  return {
    status: pendingApprovalCount
      ? "waiting_approval"
      : activeTurnId
        ? "running"
        : row?.background
          ? "background"
          : "idle",
    pendingApprovalCount,
    ...(activeTurnId === undefined ? {} : { activeTurnId }),
  }
}

// Invoked in the same transaction as the observed event. Most text chunks have
// no catalog effect and pay no activity-table reads or writes.
export function updateExternalActivity(
  db: DatabaseSync,
  id: string,
  event: Observed["event"],
): boolean {
  if (event.type === "turn.background") {
    db.prepare(
      "INSERT OR IGNORE INTO external_activity_turns VALUES (?,?,1)",
    ).run(id, event.turnId)
    return true
  }
  if (event.type === "observation.ended") {
    db.prepare(
      "DELETE FROM external_activity_permissions WHERE session_id=? AND turn_id IN (SELECT turn_id FROM external_activity_turns WHERE session_id=? AND background=1)",
    ).run(id, id)
    db.prepare("DELETE FROM external_activity_tools WHERE session_id=?").run(id)
    db.prepare(
      "DELETE FROM external_activity_turns WHERE session_id=? AND background=1",
    ).run(id)
    return true
  }
  if (event.type === "turn.status") {
    if (event.status === "accepted" || event.status === "running")
      return (
        db
          .prepare(
            "INSERT OR IGNORE INTO external_activity_turns VALUES (?,?,0)",
          )
          .run(id, event.turnId).changes !== 0
      )
    const { changes } = db
      .prepare(
        "DELETE FROM external_activity_turns WHERE session_id=? AND turn_id=?",
      )
      .run(id, event.turnId)
    db.prepare(
      "DELETE FROM external_activity_tools WHERE session_id=? AND turn_id=?",
    ).run(id, event.turnId)
    db.prepare(
      "DELETE FROM external_activity_permissions WHERE session_id=? AND turn_id=?",
    ).run(id, event.turnId)
    return changes !== 0
  }
  if (event.type === "permission.requested")
    return (
      db
        .prepare(
          "INSERT OR IGNORE INTO external_activity_permissions VALUES (?,?,?)",
        )
        .run(id, event.requestId, event.turnId).changes !== 0
    )
  if (event.type === "permission.resolved")
    return (
      db
        .prepare(
          "DELETE FROM external_activity_permissions WHERE session_id=? AND request_id=?",
        )
        .run(id, event.requestId).changes !== 0
    )
  if (event.type !== "session.update" || event.replayed || !event.turnId)
    return false
  const { sessionUpdate, toolCallId, status } = event.update
  if (
    (sessionUpdate !== "tool_call" && sessionUpdate !== "tool_call_update") ||
    typeof toolCallId !== "string"
  )
    return false
  if (status === "completed" || status === "failed")
    return (
      db
        .prepare(
          "DELETE FROM external_activity_tools WHERE session_id=? AND tool_id=?",
        )
        .run(id, toolCallId).changes !== 0
    )
  if (
    sessionUpdate === "tool_call" ||
    status === "in_progress" ||
    status === "pending"
  )
    return (
      db
        .prepare(
          "INSERT OR IGNORE INTO external_activity_tools SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM external_activity_turns WHERE session_id=? AND turn_id=? AND background=1)",
        )
        .run(id, toolCallId, event.turnId, id, event.turnId).changes !== 0
    )
  return false
}

export function externalChangeCursor(db: DatabaseSync, id: string): number {
  return Number(
    db
      .prepare(
        "SELECT change_seq FROM external_session_heads WHERE session_id=?",
      )
      .get(id)?.change_seq ?? 0,
  )
}

export function recordExternalChange(
  db: DatabaseSync,
  id: string,
  event?: Observed,
  receipts?: readonly Receipt[],
  session?: EngineSessionSummary,
  queueDelta?: EngineQueueDelta,
): EngineSessionChange {
  // Catalog-only changes can be written in autocommit mode. Selecting the head
  // inside INSERT serializes allocation with the trigger that advances it.
  const row = db
    .prepare(`INSERT INTO external_changes(session_id,seq,event_seq,receipts,summary,queue)
      SELECT ?, next_seq, ?, ?, json_set(?, '$.revision', next_seq), ?
      FROM (SELECT coalesce((SELECT change_seq FROM external_session_heads WHERE session_id=?),0)+1 AS next_seq)
      RETURNING seq`)
    .get(
      id,
      event?.seq ?? null,
      receipts?.length
        ? JSON.stringify(
            // A rejected dequeue may be edited and dispatched again. Preserve
            // each attempt at its own cursor, even if the final receipt changes.
            receipts.map(({ input, ...receipt }) =>
              queueDelta && receipt.status === "pending"
                ? { ...receipt, input }
                : receipt,
            ),
          )
        : null,
      session ? JSON.stringify(session) : null,
      queueDelta === undefined ? null : JSON.stringify(queueDelta),
      id,
    )
  if (!row) throw new Error("External change was not recorded.")
  const seq = Number(row.seq)
  if (session) session = { ...session, revision: seq }
  return {
    sessionId: id,
    seq,
    ...(event ? { event } : {}),
    ...(receipts?.length ? { receipts } : {}),
    ...(session ? { session } : {}),
    ...(queueDelta ? { queueDelta } : {}),
  }
}

export function readExternalChanges(
  db: DatabaseSync,
  id: string,
  afterSeq: number,
): EngineChangePage {
  const watermark = externalChangeCursor(db, id)
  // Bound each catch-up response so a returning client can render between pages.
  const rows = db
    .prepare(`SELECT c.seq,c.receipts,c.summary,c.queue,e.data AS event
    FROM external_changes c LEFT JOIN external_events e ON c.session_id=e.session_id AND c.event_seq=e.seq
    WHERE c.session_id=? AND c.seq>? ORDER BY c.seq LIMIT 128`)
    .all(id, afterSeq)
  const changes = rows.map((row) => {
    // Earlier rows in this column contain the entire queue at that cursor.
    const queue =
      row.queue === null
        ? undefined
        : (JSON.parse(String(row.queue)) as
            | EngineQueueDelta
            | EngineSessionQueue)
    const receipts =
      row.receipts === null
        ? undefined
        : (JSON.parse(String(row.receipts)) as ReceiptPatch[]).map((patch) => {
            if ("input" in patch) return patch
            const data = db
              .prepare(
                "SELECT coalesce(json_extract(data,?),json_extract(data,'$.input')) AS input FROM external_requests WHERE session_id=? AND request_id=?",
              )
              .get(
                patch.status === "queued" ? "$.originalInput" : "$.input",
                id,
                patch.requestId,
              )
            if (!data) throw new Error("Missing external request for change")
            return {
              ...patch,
              input: JSON.parse(String(data.input)) as Receipt["input"],
            }
          })
    return {
      sessionId: id,
      seq: Number(row.seq),
      ...(row.event === null
        ? {}
        : { event: JSON.parse(String(row.event)) as Observed }),
      ...(row.summary === null
        ? {}
        : { session: JSON.parse(String(row.summary)) as EngineSessionSummary }),
      ...(receipts ? { receipts } : {}),
      ...(queue && ("op" in queue ? { queueDelta: queue } : { queue })),
    }
  })
  return { changes, watermark }
}
