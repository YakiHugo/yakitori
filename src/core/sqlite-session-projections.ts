import type { DatabaseSync } from "node:sqlite"
import type {
  StoredRolloutItem,
  StoredThread,
  ThreadMetadata,
  ThreadStatusProjection,
} from "./rollout.ts"
import {
  type SqliteSessionJournal,
  InvalidSessionHistory,
} from "./sqlite-session-journal.ts"
import { SqliteThreadHistoryProjection } from "./sqlite-thread-history-projection.ts"
import { SqliteThreadSearchProjection } from "./sqlite-thread-search-projection.ts"
import { SqliteThreadUsageProjection } from "./sqlite-thread-usage-projection.ts"
import { advanceThreadStatus } from "./thread-status.ts"
import {
  projectedThreadSummary,
  type ProjectedThreadRow,
} from "./sqlite-rollout-projection.ts"

const projectionVersion = 5

export class SqliteSessionProjections {
  readonly #db: DatabaseSync
  readonly rebuilt: boolean
  readonly history: SqliteThreadHistoryProjection
  readonly search: SqliteThreadSearchProjection
  readonly usage: SqliteThreadUsageProjection

  // Schema creation and replay of older journal-only sessions share a transaction.
  constructor(
    db: DatabaseSync,
    journal: SqliteSessionJournal,
    onProgress?: (processed: number) => void,
  ) {
    this.#db = db
    db.exec(
      "CREATE TABLE IF NOT EXISTS projection_version(version INTEGER NOT NULL) STRICT",
    )
    const prior = db.prepare("SELECT version FROM projection_version").get()
    this.rebuilt = prior !== undefined && prior.version !== projectionVersion
    if (prior?.version === 4 && projectionVersion === 5) {
      // Only sessions with a start displaced by another turn lost a display
      // row. Invalidate those projections without replaying every tool payload
      // and retained version in the database.
      db.exec(`DELETE FROM projection_threads WHERE thread_id IN (
        SELECT thread_id FROM (
          SELECT thread_id, kind, turn_id,
            lag(CASE WHEN kind='turn_started' THEN turn_id END)
              OVER (PARTITION BY thread_id ORDER BY seq) AS open_turn
          FROM display_items WHERE kind IN ('turn_started','turn_completed')
        ) WHERE open_turn IS NOT NULL AND (kind='turn_started' OR turn_id<>open_turn)
      );
      DELETE FROM projection_version;`)
    } else if (this.rebuilt) {
      db.exec(`DROP VIEW IF EXISTS usage_unique_turns;
        DROP TABLE IF EXISTS usage_models; DROP TABLE IF EXISTS usage_messages;
        DROP TABLE IF EXISTS usage_turns; DROP TABLE IF EXISTS usage_threads;
        DROP TABLE IF EXISTS transcript_locations; DROP VIEW IF EXISTS thread_items; DROP TABLE IF EXISTS display_items; DROP TABLE IF EXISTS thread_turns;
        DROP TABLE IF EXISTS history_routing; DROP TABLE IF EXISTS search_messages; DROP TABLE IF EXISTS search_answer_items;
        DROP TABLE IF EXISTS search_turns; DROP TABLE IF EXISTS projection_threads; DELETE FROM projection_version;`)
    }
    if (prior?.version !== projectionVersion)
      db.prepare("INSERT INTO projection_version VALUES(?)").run(
        projectionVersion,
      )
    db.exec(`CREATE TABLE IF NOT EXISTS projection_threads(
      thread_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      metadata_json TEXT NOT NULL, status_json TEXT NOT NULL, title TEXT NOT NULL,
      updated_at TEXT NOT NULL, seq INTEGER NOT NULL
    ) STRICT`)
    db.exec(`CREATE INDEX IF NOT EXISTS side_threads_by_parent
      ON projection_threads(json_extract(metadata_json, '$.parentThreadId'), updated_at DESC)
      WHERE json_extract(metadata_json, '$.placement') = 'side'`)
    this.history = new SqliteThreadHistoryProjection(db)
    this.search = new SqliteThreadSearchProjection(db)
    this.usage = new SqliteThreadUsageProjection(db)
    const missing = db
      .prepare(`SELECT s.id FROM sessions s
      LEFT JOIN projection_threads p ON p.thread_id=s.id WHERE p.thread_id IS NULL`)
      .all()
    for (const [processed, row] of missing.entries()) {
      onProgress?.(processed)
      const threadId = String(row.id)
      this.usage.delete(threadId)
      // A broken cross-record reference may only surface after other views
      // have been written. Leave no partial rows so the next open retries it.
      db.exec("SAVEPOINT replay_session")
      try {
        const [current, ...previous] = journal.versions(threadId)
        if (current) {
          for (const version of previous.reverse())
            this.usage.append(current.metadata, version.rollout)
          this.create(current)
        }
      } catch (error) {
        if (!(error instanceof InvalidSessionHistory)) throw error
        db.exec("ROLLBACK TO replay_session")
      }
      db.exec("RELEASE replay_session")
    }
    if (missing.length) onProgress?.(missing.length)
  }

  unavailableCount(ids?: readonly string[]) {
    const query =
      "SELECT COUNT(*) AS n FROM sessions s LEFT JOIN projection_threads p ON s.id=p.thread_id WHERE p.thread_id IS NULL"
    const row =
      ids === undefined
        ? this.#db.prepare(query).get()
        : this.#db
            .prepare(`${query} AND s.id IN (SELECT value FROM json_each(?))`)
            .get(JSON.stringify(ids))
    return Number(row?.n)
  }

  summaries() {
    return (
      this.#db
        .prepare(
          "SELECT * FROM projection_threads ORDER BY updated_at DESC,thread_id DESC",
        )
        .all() as ProjectedThreadRow[]
    ).map(projectedThreadSummary)
  }

  sideSummaries(parents: readonly string[]) {
    if (parents.length === 0) return []
    const rows = this.#db
      .prepare(`SELECT * FROM projection_threads
      WHERE json_extract(metadata_json, '$.placement') = 'side'
      AND json_extract(metadata_json, '$.parentThreadId') IN (SELECT value FROM json_each(?))
      ORDER BY updated_at DESC,thread_id DESC`)
      .all(JSON.stringify(parents)) as ProjectedThreadRow[]
    return rows.map(projectedThreadSummary)
  }

  replaceCurrent(stored: StoredThread) {
    // Revert and promotion replace visible history. Spent usage belongs to the
    // session across all versions and is already indexed by physical origin.
    const removed = this.#db
      .prepare("DELETE FROM projection_threads WHERE thread_id=?")
      .run(stored.metadata.id)
    if (!removed.changes) throw new Error("Missing session projection.")
    this.create(stored)
  }

  create({ metadata, rollout }: StoredThread) {
    this.#db
      .prepare("INSERT INTO projection_threads VALUES(?,?,'{}',?,?,0)")
      .run(
        metadata.id,
        JSON.stringify(metadata),
        metadata.title ?? "",
        metadata.updatedAt,
      )
    this.append(metadata, rollout)
  }

  append(metadata: ThreadMetadata, entries: readonly StoredRolloutItem[]) {
    const previous = this.#db
      .prepare(
        "SELECT seq,status_json FROM projection_threads WHERE thread_id=?",
      )
      .get(metadata.id)
    if (!previous) throw new Error("Missing session projection.")
    const status = JSON.parse(
      String(previous.status_json),
    ) as ThreadStatusProjection
    this.history.applyEntries(metadata.id, entries, status)
    this.search.applyEntries(metadata.id, entries, status)
    this.usage.append(metadata, entries)
    this.#db
      .prepare(
        "UPDATE projection_threads SET metadata_json=?,status_json=?,updated_at=?,seq=? WHERE thread_id=?",
      )
      .run(
        JSON.stringify(metadata),
        JSON.stringify(advanceThreadStatus(status, entries, metadata)),
        metadata.updatedAt,
        entries.at(-1)?.seq ?? Number(previous.seq),
        metadata.id,
      )
  }
}
