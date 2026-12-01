import type { ThreadUsageSummary } from "../protocol/usage.ts"

export type {
  ModelUsage,
  ThreadUsageSummary,
  UsageTokenTotals,
} from "../protocol/usage.ts"

import type { DatabaseSync } from "node:sqlite"
import type {
  StoredRolloutItem,
  StoredThread,
  ThreadMetadata,
} from "./rollout.ts"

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
      .prepare(`INSERT INTO usage_threads VALUES (?,?,?) ON CONFLICT(thread_id) DO UPDATE
    SET updated_at=excluded.updated_at, title=excluded.title`)
      .run(metadata.id, metadata.title ?? "", metadata.updatedAt)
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

  readUsage(input?: {
    days?: number
    threads?: number
    now?: Date
  }): ThreadUsageSummary {
    const now = input?.now ?? new Date()
    const dayCount = input?.days ?? 366
    const end = now.toISOString().slice(0, 10)
    const startDate = new Date(`${end}T00:00:00Z`)
    startDate.setUTCDate(startDate.getUTCDate() - dayCount + 1)
    const start = startDate.toISOString().slice(0, 10)
    const threadCount = input?.threads ?? 20
    const totals = this.#database
      .prepare(`
        SELECT SUM(CASE WHEN source_kind = 'turn' THEN 1 ELSE 0 END) AS turns,
               SUM(input_tokens) AS input_tokens,
               SUM(output_tokens) AS output_tokens,
               SUM(cache_read_input_tokens) AS cache_read_input_tokens,
               SUM(cache_write_input_tokens) AS cache_write_input_tokens
        FROM usage_unique_turns
      `)
      .get() as unknown as TotalsRow
    const days = (
      this.#database
        .prepare(`
          SELECT date(occurred_at) AS date,
                 SUM(CASE WHEN source_kind = 'turn' THEN 1 ELSE 0 END) AS turns,
                 SUM(input_tokens) AS input_tokens,
                 SUM(output_tokens) AS output_tokens,
                 SUM(cache_read_input_tokens) AS cache_read_input_tokens,
                 SUM(cache_write_input_tokens) AS cache_write_input_tokens
          FROM usage_unique_turns
          WHERE date(occurred_at) BETWEEN ? AND ?
          GROUP BY date
          ORDER BY date DESC
        `)
        .all(start, end) as unknown as DayRow[]
    ).reverse()
    const modelColumns = `provider, model, SUM(CASE WHEN source_kind = 'turn' THEN 1 ELSE 0 END) AS turns,
      SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
      SUM(cache_read_input_tokens) AS cache_read_input_tokens,
      SUM(cache_write_input_tokens) AS cache_write_input_tokens`
    const models = this.#database
      .prepare(`
      SELECT ${modelColumns} FROM usage_unique_turns GROUP BY provider, model
      ORDER BY SUM(input_tokens + output_tokens) DESC, provider, model
    `)
      .all() as unknown as ModelRow[]
    const recentAccounts = this.#database
      .prepare(`
        SELECT provider FROM usage_unique_turns
        WHERE source_kind = 'turn' AND provider <> ''
        GROUP BY provider ORDER BY MAX(julianday(occurred_at)) DESC, provider
      `)
      .all() as unknown as ReadonlyArray<Readonly<{ provider: string }>>
    const modelDays = this.#database
      .prepare(`
      SELECT date(occurred_at) AS date, ${modelColumns} FROM usage_unique_turns
      WHERE date(occurred_at) BETWEEN ? AND ?
      GROUP BY date, provider, model ORDER BY date, provider, model
    `)
      .all(start, end) as unknown as (ModelRow & { date: string })[]
    const threads = this.#database
      .prepare(`
        SELECT t.thread_id, t.title, t.updated_at,
               SUM(CASE WHEN source_kind = 'turn' THEN 1 ELSE 0 END) AS turns,
               SUM(u.input_tokens) AS input_tokens,
               SUM(u.output_tokens) AS output_tokens,
               SUM(u.cache_read_input_tokens) AS cache_read_input_tokens,
               SUM(u.cache_write_input_tokens) AS cache_write_input_tokens,
               SUM(u.input_tokens + u.output_tokens) AS total_tokens
        FROM usage_unique_turns u
        JOIN usage_threads t ON t.thread_id = u.origin_thread_id
        GROUP BY t.thread_id
        ORDER BY total_tokens DESC, t.updated_at DESC
        LIMIT ?
      `)
      .all(threadCount) as unknown as ThreadRow[]
    return {
      generatedAt: now.toISOString(),
      recentAccountIds: recentAccounts.map((row) => row.provider),
      models: models.map((row) => ({
        provider: row.provider,
        model: row.model,
        ...totalsFromRow(row),
      })),
      modelDays: modelDays.map((row) => ({
        date: row.date,
        provider: row.provider,
        model: row.model,
        ...totalsFromRow(row),
      })),
      totals: totalsFromRow(totals),
      days: days.map((row) => ({
        date: row.date,
        ...totalsFromRow(row),
      })),
      threads: threads.map((row) => ({
        threadId: row.thread_id,
        title: row.title,
        updatedAt: row.updated_at,
        totalTokens: row.total_tokens ?? 0,
        ...totalsFromRow(row),
      })),
    }
  }
}

type TotalsRow = Readonly<{
  turns: number | null
  input_tokens: number | null
  output_tokens: number | null
  cache_read_input_tokens: number | null
  cache_write_input_tokens: number | null
}>

type ModelRow = TotalsRow & Readonly<{ provider: string; model: string }>

type DayRow = TotalsRow & Readonly<{ date: string }>

type ThreadRow = TotalsRow &
  Readonly<{
    thread_id: string
    title: string
    updated_at: string
    total_tokens: number | null
  }>

function totalsFromRow(row: TotalsRow) {
  return {
    turns: row.turns ?? 0,
    inputTokens: row.input_tokens ?? 0,
    outputTokens: row.output_tokens ?? 0,
    cacheReadInputTokens: row.cache_read_input_tokens ?? 0,
    cacheWriteInputTokens: row.cache_write_input_tokens ?? 0,
  }
}

function initializeDatabase(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS usage_threads (
      thread_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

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

    CREATE INDEX IF NOT EXISTS usage_turns_date
    ON usage_turns (occurred_at);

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
