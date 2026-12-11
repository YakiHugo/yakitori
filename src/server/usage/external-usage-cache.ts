import { homedir } from "node:os"
import { relative } from "node:path"
import type { DatabaseSync, SQLOutputValue } from "node:sqlite"
import type { UsageSourceId, UsageSourceStatus } from "../../protocol/usage.ts"
import { fileSignature, readFailure, UsageFileError } from "./adapters/files.ts"
import { externalAdapters } from "./adapters/index.ts"
import { scanChanges } from "./adapters/scan-changes.ts"
import type {
  ExternalSourceId,
  ExternalUsageAdapter,
} from "./adapters/types.ts"
import type { ChangedUsageFile } from "./adapters/usage-scan-worker.ts"
import type { UsageRecordSession } from "./records.ts"

type ScanStatus = Pick<UsageSourceStatus, "status" | "warning">
type CachedFile = Record<string, SQLOutputValue>
type ScanResult = {
  sessions: UsageRecordSession[]
  sources: UsageSourceStatus[]
}

export class ExternalUsageCache {
  private readonly db: DatabaseSync
  private readonly homeDir: string
  private readonly timeoutMs: number
  private readonly adapters: ExternalUsageAdapter[]
  private readonly scanning = new Map<ExternalSourceId, Promise<ScanStatus>>()
  private readonly lastStatus = new Map<ExternalSourceId, ScanStatus>()

  constructor(
    db: DatabaseSync,
    options: { homeDir?: string; timeoutMs?: number } = {},
  ) {
    this.db = db
    this.homeDir = options.homeDir ?? homedir()
    // First scans may parse substantial archives. Bound the wait per source;
    // completed file transactions let subsequent scans resume from progress.
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.adapters = Object.values(externalAdapters).map((create) =>
      create(this.homeDir),
    )
    // Keep provenance per file, including when multiple Claude subagents
    // contribute distinct events to the same parent session. Removing a
    // fragment must reveal any surviving copy rather than erase its session.
    db.exec(`
      CREATE TABLE IF NOT EXISTS external_usage_files (
        source TEXT NOT NULL, file_path TEXT NOT NULL, mtime_ms REAL NOT NULL, size INTEGER NOT NULL,
        wal TEXT NOT NULL, scanned_at INTEGER NOT NULL, parser_version INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (source, file_path)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS external_usage_sessions (
        source TEXT NOT NULL, file_path TEXT NOT NULL, session_id TEXT NOT NULL,
        title TEXT NOT NULL, cwd TEXT, project_id TEXT, started_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, metadata_only INTEGER NOT NULL,
        PRIMARY KEY (source, file_path, session_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS external_usage_turns (
        source TEXT NOT NULL, file_path TEXT NOT NULL, session_id TEXT NOT NULL, turn_key TEXT NOT NULL,
        occurred_at INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
        cache_read_input_tokens INTEGER NOT NULL, cache_write_input_tokens INTEGER NOT NULL,
        turns INTEGER NOT NULL, messages INTEGER NOT NULL, reported_cost_usd REAL,
        PRIMARY KEY (source, file_path, session_id, turn_key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS external_usage_by_time ON external_usage_turns(occurred_at);
    `)
    this.transaction("IMMEDIATE", () => {
      if (
        !db
          .prepare(
            "SELECT 1 FROM pragma_table_info('external_usage_files') WHERE name='parser_version'",
          )
          .get()
      )
        db.exec(
          "ALTER TABLE external_usage_files ADD COLUMN parser_version INTEGER NOT NULL DEFAULT 1",
        )
    })
  }

  async scan(
    options: { disabledSources?: readonly UsageSourceId[] } = {},
  ): Promise<ScanResult> {
    const disabled = new Set(options.disabledSources)
    const statuses = await Promise.all(
      this.adapters.map((adapter) =>
        disabled.has(adapter.id)
          ? this.lastStatus.get(adapter.id)
          : this.scanOnce(adapter),
      ),
    )
    // Session metadata, events and source counts share one SQLite snapshot,
    // including when another app-state connection is writing concurrently.
    return this.transaction("DEFERRED", () => this.snapshot(disabled, statuses))
  }

  private snapshot(
    disabled: Set<UsageSourceId>,
    statuses: (ScanStatus | undefined)[],
  ): ScanResult {
    const sessions: UsageRecordSession[] = []
    const sources = this.adapters.map((adapter, i): UsageSourceStatus => {
      const enabled = !disabled.has(adapter.id)
      let count = 0
      if (enabled) {
        for (const session of this.readSessions(adapter.id)) {
          sessions.push(session)
          count++
        }
      } else {
        const row = this.db
          .prepare(`SELECT count(DISTINCT session_id) AS sessions FROM external_usage_sessions
            WHERE source = ? AND metadata_only = 0`)
          .get(adapter.id)
        count = Number(row?.sessions)
      }
      return {
        id: adapter.id,
        label: adapter.label,
        kind: "external",
        enabled,
        ...(statuses[i] ?? { status: count ? "ready" : "not_found" }),
        sessions: count,
        dataPaths: adapter.dataPaths,
      }
    })
    return { sessions, sources }
  }

  private scanOnce(adapter: ExternalUsageAdapter) {
    const existing = this.scanning.get(adapter.id)
    if (existing) return existing
    const controller = new AbortController()
    // fs directory reads cannot be cancelled once dispatched. Resolve callers
    // at the deadline and guard every later write with this scan's signal.
    let timer: NodeJS.Timeout
    const timeout = new Promise<ScanStatus>((resolve) => {
      timer = setTimeout(() => {
        controller.abort()
        resolve({
          status: "error",
          warning: `Scan timed out after ${this.timeoutMs} ms`,
        })
      }, this.timeoutMs)
    })
    const scan = Promise.race([timeout, this.sync(adapter, controller.signal)])
      .then((status) => {
        this.lastStatus.set(adapter.id, status)
        return status
      })
      .finally(() => {
        clearTimeout(timer)
        this.scanning.delete(adapter.id)
      })
    this.scanning.set(adapter.id, scan)
    return scan
  }

  private async sync(
    adapter: ExternalUsageAdapter,
    signal: AbortSignal,
  ): Promise<ScanStatus> {
    const cached = new Map(
      this.db
        .prepare("SELECT * FROM external_usage_files WHERE source = ?")
        .all(adapter.id)
        .map((row) => [String(row.file_path), row]),
    )
    const parserVersion = adapter.parserVersion ?? 1
    const changed: ChangedUsageFile[] = []
    const missing = new Set(cached.keys())
    let warning: string | undefined
    let failures = 0
    const failedFile = (path: string, reason: string) => {
      warning ??= `${relative(this.homeDir, path)}: ${reason}`
      failures++
    }
    let found = 0
    try {
      for (const file of await adapter.discover(signal)) {
        const old = cached.get(file.path)
        missing.delete(file.path)
        const signature = await fileSignature(file, signal)
        found++
        if (!signature) {
          failedFile(file.path, "file disappeared during discovery")
          continue
        }
        if (
          !old ||
          old.parser_version !== parserVersion ||
          old.mtime_ms !== signature.mtimeMs ||
          old.size !== signature.size ||
          old.wal !== signature.wal
        )
          changed.push({ file, signature })
      }
    } catch (error) {
      const warning = readFailure(error)
      if (!warning) throw error
      return { status: "error", warning }
    }
    signal.throwIfAborted()
    if (changed.length) {
      try {
        await scanChanges(
          adapter.id,
          this.homeDir,
          changed,
          signal,
          (reply) => {
            if (reply.kind === "warning") failedFile(reply.path, reply.warning)
            else
              this.replaceFile(
                adapter.id,
                parserVersion,
                reply.change,
                reply.sessions,
                cached.get(reply.change.file.path),
              )
          },
        )
      } catch (error) {
        if (error instanceof UsageFileError)
          return { status: "error", warning: error.message }
        // An app-state transaction failure is not an external source warning.
        throw error
      }
    }
    signal.throwIfAborted()
    if (missing.size) {
      this.transaction("IMMEDIATE", () => {
        for (const path of missing) {
          if (this.atCachedVersion(adapter.id, path, cached.get(path)))
            this.removeFile(adapter.id, path)
        }
      })
    }
    return {
      status: !found
        ? "not_found"
        : failures === found && adapter.id !== "gemini-cli"
          ? "error"
          : "ready",
      ...(warning
        ? {
            warning:
              failures > 1 ? `${warning} (+${failures - 1} more)` : warning,
          }
        : {}),
    }
  }

  private transaction<T>(mode: "IMMEDIATE" | "DEFERRED", work: () => T): T {
    this.db.exec(`BEGIN ${mode}`)
    try {
      const result = work()
      this.db.exec("COMMIT")
      return result
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK")
    }
  }

  private atCachedVersion(
    source: ExternalSourceId,
    path: string,
    before?: CachedFile,
  ) {
    // A slow scan may have inventoried an older version of a file that
    // another server has already refreshed through its own connection.
    const now = this.db
      .prepare(
        "SELECT mtime_ms,size,wal,scanned_at,parser_version FROM external_usage_files WHERE source = ? AND file_path = ?",
      )
      .get(source, path)
    return (
      before?.mtime_ms === now?.mtime_ms &&
      before?.size === now?.size &&
      before?.wal === now?.wal &&
      before?.parser_version === now?.parser_version &&
      before?.scanned_at === now?.scanned_at
    )
  }

  private removeFile(source: ExternalSourceId, path: string) {
    this.db
      .prepare(
        "DELETE FROM external_usage_turns WHERE source = ? AND file_path = ?",
      )
      .run(source, path)
    this.db
      .prepare(
        "DELETE FROM external_usage_sessions WHERE source = ? AND file_path = ?",
      )
      .run(source, path)
    this.db
      .prepare(
        "DELETE FROM external_usage_files WHERE source = ? AND file_path = ?",
      )
      .run(source, path)
  }

  private replaceFile(
    source: ExternalSourceId,
    parserVersion: number,
    { file, signature }: ChangedUsageFile,
    sessions: UsageRecordSession[],
    before?: CachedFile,
  ) {
    this.transaction("IMMEDIATE", () => {
      if (!this.atCachedVersion(source, file.path, before)) return
      this.removeFile(source, file.path)
      this.db
        .prepare(
          "INSERT INTO external_usage_files(source,file_path,mtime_ms,size,wal,scanned_at,parser_version) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          source,
          file.path,
          signature.mtimeMs,
          signature.size,
          signature.wal,
          Date.now(),
          parserVersion,
        )
      const insertSession = this.db.prepare(
        "INSERT INTO external_usage_sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      const insertEvent =
        this.db.prepare(`INSERT INTO external_usage_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source, file_path, session_id, turn_key) DO UPDATE SET
          occurred_at=excluded.occurred_at, provider=excluded.provider, model=excluded.model,
          input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens,
          cache_read_input_tokens=excluded.cache_read_input_tokens, cache_write_input_tokens=excluded.cache_write_input_tokens,
          turns=excluded.turns, messages=excluded.messages, reported_cost_usd=excluded.reported_cost_usd
        WHERE (excluded.output_tokens,excluded.occurred_at) > (output_tokens,occurred_at)`)
      for (const s of sessions) {
        insertSession.run(
          source,
          file.path,
          s.sessionId,
          s.title,
          s.cwd ?? null,
          s.projectId ?? null,
          s.startedAt,
          s.updatedAt,
          file.metadataOnly ? 1 : 0,
        )
        for (const e of s.events) {
          insertEvent.run(
            source,
            file.path,
            s.sessionId,
            e.key,
            e.at,
            e.provider,
            e.model,
            e.inputTokens,
            e.outputTokens,
            e.cacheReadInputTokens,
            e.cacheWriteInputTokens,
            e.turns,
            e.messages,
            e.reportedCostUsd ?? null,
          )
        }
      }
    })
  }

  private readSessions(source: ExternalSourceId) {
    const sessions = new Map<string, UsageRecordSession>()
    for (const row of this.db
      .prepare(`SELECT * FROM external_usage_sessions WHERE source = ?
      ORDER BY metadata_only, CASE WHEN metadata_only THEN updated_at END, file_path`)
      .iterate(source)) {
      const id = String(row.session_id)
      const metadata = row.metadata_only === 1
      let session = sessions.get(id)
      if (!session) {
        // A summary index annotates transcripts; it can contain remote-only IDs.
        if (metadata) continue
        session = {
          source,
          sessionId: id,
          title: id,
          startedAt: Number(row.started_at),
          updatedAt: Number(row.updated_at),
          events: [],
        }
        sessions.set(id, session)
      }
      if (!metadata)
        session.startedAt = Math.min(session.startedAt, Number(row.started_at))
      session.updatedAt = Math.max(session.updatedAt, Number(row.updated_at))
      if (row.title !== id && (session.title === id || metadata))
        session.title = String(row.title)
      if (typeof row.cwd === "string" && (!session.cwd || metadata))
        session.cwd = row.cwd
      if (typeof row.project_id === "string") session.projectId = row.project_id
    }
    const events = this.db.prepare(`
      SELECT * FROM (
        SELECT *, row_number() OVER (
          PARTITION BY session_id,turn_key ORDER BY output_tokens DESC, occurred_at DESC,file_path
        ) AS copy FROM external_usage_turns WHERE source = ?
      ) WHERE copy = 1 ORDER BY session_id,occurred_at,turn_key
    `)
    for (const row of events.iterate(source)) {
      const session = sessions.get(String(row.session_id))
      if (!session) throw new Error("External usage event has no session")
      session.events.push({
        key: String(row.turn_key),
        at: Number(row.occurred_at),
        provider: String(row.provider),
        model: String(row.model),
        inputTokens: Number(row.input_tokens),
        outputTokens: Number(row.output_tokens),
        cacheReadInputTokens: Number(row.cache_read_input_tokens),
        cacheWriteInputTokens: Number(row.cache_write_input_tokens),
        turns: Number(row.turns),
        messages: Number(row.messages),
        ...(typeof row.reported_cost_usd === "number"
          ? { reportedCostUsd: row.reported_cost_usd }
          : {}),
      })
    }
    return sessions.values()
  }
}
