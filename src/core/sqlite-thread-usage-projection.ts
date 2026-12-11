import type { DatabaseSync } from "node:sqlite"
import type {
  StoredRolloutItem,
  StoredThread,
  ThreadMetadata,
} from "./rollout.ts"
import type { RawThreadUsageRecords } from "./thread-usage.ts"

export class SqliteThreadUsageProjection {
  readonly #database: DatabaseSync
  constructor(db: DatabaseSync) {
    this.#database = db
    initializeDatabase(db)
  }

  rebuild(stored: StoredThread) {
    this.delete(stored.metadata.id)
    this.append(stored.metadata, stored.rollout)
  }

  append(metadata: ThreadMetadata, entries: readonly StoredRolloutItem[]) {
    this.#database
      .prepare(`INSERT INTO usage_threads (thread_id,title,working_directory,project_id,created_at,updated_at)
        VALUES (?,?,?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET
        title=excluded.title,working_directory=excluded.working_directory,project_id=excluded.project_id,
        created_at=excluded.created_at,updated_at=excluded.updated_at`)
      .run(
        metadata.id,
        metadata.title ?? "",
        metadata.workingDirectory ?? "",
        metadata.projectId ?? "",
        metadata.createdAt,
        metadata.updatedAt,
      )
    const insertMessage = this.#database.prepare(`
      INSERT INTO usage_messages(thread_id,origin_rollout_id,origin_thread_id,message_id,occurred_at)
      VALUES (?,?,?,?,?) ON CONFLICT(thread_id,origin_rollout_id,message_id) DO NOTHING`)
    const insertTurn = this.#database.prepare(`
        INSERT INTO usage_turns (
          thread_id, origin_rollout_id, origin_thread_id, completion_seq, turn_id, source_kind, occurred_at, provider, model,
          input_tokens, output_tokens,
          cache_read_input_tokens, cache_write_input_tokens
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(thread_id,origin_rollout_id,source_kind,turn_id) DO UPDATE SET
          completion_seq=excluded.completion_seq,occurred_at=excluded.occurred_at,provider=excluded.provider,model=excluded.model,
          input_tokens=excluded.input_tokens,output_tokens=excluded.output_tokens,
          cache_read_input_tokens=excluded.cache_read_input_tokens,cache_write_input_tokens=excluded.cache_write_input_tokens
        WHERE excluded.completion_seq>=usage_turns.completion_seq
      `)
    const setModel = this.#database.prepare(
      "INSERT OR REPLACE INTO usage_models VALUES (?,?,?,?)",
    )
    const model = this.#database.prepare(
      "SELECT provider,model FROM usage_models WHERE thread_id=? AND turn_id=?",
    )
    for (const record of entries) {
      const item = record.item
      if (
        item.type === "response_item" &&
        item.item.item.role === "user" &&
        item.item.item.context === undefined &&
        (item.item.submissionMetadata?.source === "human" ||
          (item.item.submissionMetadata?.source === undefined &&
            item.item.id.startsWith("input_")))
      ) {
        insertMessage.run(
          metadata.id,
          record.rolloutId,
          record.threadId,
          item.item.id,
          item.item.createdAt,
        )
        continue
      }
      if (item.type === "turn_context") {
        setModel.run(
          metadata.id,
          item.context.turnId,
          item.context.selection.provider,
          item.context.selection.model,
        )
        continue
      }
      if (
        (item.type !== "turn_completed" &&
          item.type !== "turn_usage" &&
          item.type !== "auxiliary_usage") ||
        item.usage === undefined
      )
        continue
      // Keep every retained copy: an ancestor's metadata can be deleted while
      // a fork still references its physical history. The SQL view deduplicates
      // by physical rollout, source and accounting ID, independent of metadata.
      const auxiliary = item.type === "auxiliary_usage"
      const target = auxiliary ? item : model.get(metadata.id, item.turnId)
      insertTurn.run(
        metadata.id,
        record.rolloutId,
        record.threadId,
        record.seq,
        auxiliary ? item.requestId : item.turnId,
        auxiliary ? item.source : "turn",
        auxiliary ? item.occurredAt : record.createdAt,
        target?.provider ?? "",
        target?.model ?? "",
        item.usage.inputTokens,
        item.usage.outputTokens,
        item.usage.cacheReadInputTokens ?? 0,
        item.usage.cacheWriteInputTokens ?? 0,
      )
    }
  }

  delete(threadId: string): void {
    this.#database
      .prepare("DELETE FROM usage_threads WHERE thread_id = ?")
      .run(threadId)
  }

  readRawUsageRecords(): RawThreadUsageRecords {
    const threads = this.#database
      .prepare(`SELECT thread_id AS threadId, title, working_directory AS workingDirectory,
        project_id AS projectId, created_at AS createdAt, updated_at AS updatedAt
        FROM usage_threads ORDER BY thread_id`)
      .all() as unknown as RawThreadUsageRecords["threads"]
    // Each physical event belongs to its origin while that session exists.
    // After deletion, one surviving fork carries it into the dashboard.
    const turns = this.#database
      .prepare(`SELECT coalesce(origin.thread_id,u.thread_id) AS threadId,
        origin_rollout_id AS originRolloutId, source_kind AS sourceKind, turn_id AS accountingId,
        occurred_at AS occurredAt, provider, model, input_tokens AS inputTokens, output_tokens AS outputTokens,
        cache_read_input_tokens AS cacheReadInputTokens, cache_write_input_tokens AS cacheWriteInputTokens
        FROM usage_unique_turns u LEFT JOIN usage_threads origin ON origin.thread_id=u.origin_thread_id
        ORDER BY julianday(occurred_at) DESC,provider,origin_rollout_id,source_kind,turn_id`)
      .all() as unknown as RawThreadUsageRecords["turns"]
    const messages = this.#database
      .prepare(`SELECT coalesce(origin.thread_id,min(m.thread_id)) AS threadId,
        origin_rollout_id AS originRolloutId,message_id AS messageId,occurred_at AS occurredAt
        FROM usage_messages m LEFT JOIN usage_threads origin ON origin.thread_id=m.origin_thread_id
        GROUP BY origin_rollout_id,message_id`)
      .all() as unknown as RawThreadUsageRecords["messages"]
    const accounts = new Set<string>()
    for (const { sourceKind, provider } of turns)
      if (sourceKind === "turn" && provider) accounts.add(provider)
    return { threads, turns, messages, recentAccountIds: [...accounts] }
  }
}

function initializeDatabase(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS usage_threads (
      thread_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      working_directory TEXT NOT NULL DEFAULT '',
      project_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS usage_messages (
      thread_id TEXT NOT NULL REFERENCES usage_threads(thread_id) ON DELETE CASCADE,
      origin_rollout_id TEXT NOT NULL,
      origin_thread_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, origin_rollout_id, message_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS usage_messages_origin ON usage_messages(origin_rollout_id,message_id);

    CREATE TABLE IF NOT EXISTS usage_models (thread_id TEXT REFERENCES usage_threads(thread_id) ON DELETE CASCADE, turn_id TEXT, provider TEXT, model TEXT, PRIMARY KEY(thread_id,turn_id)) STRICT;
    CREATE TABLE IF NOT EXISTS usage_turns (
      thread_id TEXT NOT NULL REFERENCES usage_threads(thread_id) ON DELETE CASCADE,
      origin_rollout_id TEXT NOT NULL,
      origin_thread_id TEXT NOT NULL,
      completion_seq INTEGER NOT NULL,
      turn_id TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cache_read_input_tokens INTEGER NOT NULL,
      cache_write_input_tokens INTEGER NOT NULL,
      PRIMARY KEY (thread_id, origin_rollout_id, source_kind, turn_id)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS usage_turns_origin
    ON usage_turns (origin_rollout_id, source_kind, turn_id);

    CREATE VIEW IF NOT EXISTS usage_unique_turns AS
    SELECT * FROM (
      SELECT *, ROW_NUMBER() OVER (
        PARTITION BY origin_rollout_id, source_kind, turn_id
        ORDER BY completion_seq DESC, (thread_id = origin_thread_id) DESC, thread_id
      ) AS usage_rank FROM usage_turns
    ) WHERE usage_rank = 1;
  `)
}
