import type { DatabaseSync } from "node:sqlite"
import type { ApiSideChatSummary } from "../protocol/application.ts"
import type {
  EngineInheritedContext,
  EngineSessionSummary,
} from "../protocol/engine.ts"
import type { InputContent } from "../protocol/user-input.ts"
import type {
  EngineBinding,
  EngineEvent,
  EngineInput,
} from "./engines/engine.ts"
import { normalizeSessionTitle } from "./session-title.ts"

export type ExternalAppSession = Readonly<{
  id: string
  title?: string
  projectId?: string
  placement?: "side"
  parentSessionId?: string
  inheritedContext?: EngineInheritedContext
  latestCompletionSeq?: number
  sideActivity?: ApiSideChatSummary
  binding: EngineBinding
  createdAt: number
  updatedAt: number
}>
export type ObservedEngineEvent = Readonly<{
  seq: number
  createdAt: number
  event:
    | EngineEvent
    | Readonly<{
        type: "input.submitted"
        requestId: string
        turnId: string
        text: string
        content?: InputContent
      }>
    | Readonly<{
        type: "permission.resolved"
        requestId: string
        turnId?: string
        optionId: string
      }>
}>
export type ExternalRequest = Readonly<{
  requestId: string
  input: EngineInput
  status: "pending" | "accepted" | "rejected" | "terminal" | "unknown"
  turnId?: string
  reason?: string
}>
export type ExternalSessionRead = Readonly<{
  session: ExternalAppSession
  events: readonly ObservedEngineEvent[]
  requests: readonly ExternalRequest[]
  history: "observed"
}>
export function externalSessionSummary(
  session: ExternalAppSession,
): EngineSessionSummary {
  const { binding, ...metadata } = session
  return { ...metadata, engineId: binding.engineId, cwd: binding.cwd }
}

export class ExternalSessionJournal {
  readonly #database: DatabaseSync
  readonly #engineId: string

  constructor(database: DatabaseSync, engineId: string) {
    this.#database = database
    this.#engineId = engineId
  }

  insert(session: ExternalAppSession): void {
    const id = session.id
    // The context is immutable and can be much larger than the catalog row
    // updated for every streamed chunk. Commit both records before publishing.
    const { inheritedContext, ...catalog } = session
    this.#database.exec("BEGIN IMMEDIATE")
    try {
      this.#database
        .prepare(
          "INSERT INTO external_sessions (id, engine_id, data) VALUES (?, ?, ?)",
        )
        .run(id, this.#engineId, JSON.stringify(catalog))
      if (inheritedContext)
        this.#database
          .prepare(
            "INSERT INTO external_side_contexts (session_id, data) VALUES (?, ?)",
          )
          .run(id, JSON.stringify(inheritedContext))
      this.#database.exec("COMMIT")
    } finally {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK")
    }
  }

  saveCatalog(session: ExternalAppSession): void {
    this.#database
      .prepare("UPDATE external_sessions SET data = ? WHERE id = ?")
      .run(JSON.stringify(session), session.id)
  }

  deleteSessions(targets: readonly ExternalAppSession[]): void {
    this.#database.exec("BEGIN IMMEDIATE")
    try {
      for (const target of targets) {
        this.#database
          .prepare(
            "UPDATE external_creations SET params = NULL WHERE session_id = ?",
          )
          .run(target.id)
        this.#database
          .prepare("DELETE FROM external_requests WHERE session_id = ?")
          .run(target.id)
        this.#database
          .prepare("DELETE FROM external_events WHERE session_id = ?")
          .run(target.id)
        this.#database
          .prepare("DELETE FROM external_sessions WHERE id = ?")
          .run(target.id)
      }
      this.#database.exec("COMMIT")
    } catch (error) {
      this.#database.exec("ROLLBACK")
      throw error
    }
  }

  list(parentSessionId?: string): ExternalAppSession[] {
    const query = "SELECT data FROM external_sessions WHERE engine_id = ?"
    const rows =
      parentSessionId === undefined
        ? this.#database.prepare(query).all(this.#engineId)
        : this.#database
            .prepare(`${query} AND json_extract(data, '$.parentSessionId') = ?`)
            .all(this.#engineId, parentSessionId)
    return rows
      .map((row) => JSON.parse(String(row.data)) as ExternalAppSession)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  read(id: string): ExternalSessionRead | undefined {
    const session = this.session(id, true)
    if (session === undefined) return undefined
    const events = this.#database
      .prepare(
        "SELECT data FROM external_events WHERE session_id = ? ORDER BY seq",
      )
      .all(id)
      .map((row) => JSON.parse(String(row.data)) as ObservedEngineEvent)
    return {
      session,
      events,
      requests: this.requests(id),
      history: "observed",
    }
  }

  append(session: ExternalAppSession, event: ObservedEngineEvent["event"]) {
    const id = session.id
    const row = this.#database
      .prepare(
        "SELECT COALESCE(MAX(seq), 0) AS seq FROM external_events WHERE session_id = ?",
      )
      .get(id)
    const observed: ObservedEngineEvent = {
      seq: Number(row?.seq ?? 0) + 1,
      createdAt: Date.now(),
      event,
    }
    const completed =
      event.type === "turn.status" && event.status === "completed"
    let sideActivity = session.sideActivity
    let title = session.title
    if (session.placement === "side" && sideActivity) {
      if (
        event.type === "session.update" &&
        event.update.sessionUpdate === "session_info_update" &&
        "title" in event.update
      )
        title = normalizeSessionTitle(event.update.title)
      if (event.type === "input.submitted")
        title ??= normalizeSessionTitle(
          event.text ||
            event.content?.references?.[0]?.text ||
            event.content?.attachments[0]?.name,
        )
      if (event.type === "turn.status" || title !== session.title) {
        const terminal =
          event.type === "turn.status" &&
          event.status !== "accepted" &&
          event.status !== "running"
        const { title: _priorTitle, ...activity } = sideActivity
        sideActivity = {
          ...activity,
          updatedAt: new Date(observed.createdAt).toISOString(),
          ...(title ? { title } : {}),
          ...(event.type === "turn.status" ? { running: !terminal } : {}),
          ...(completed ? { latestCompletionSeq: observed.seq } : {}),
          ...(event.type === "turn.status" && terminal
            ? {
                lastTurnStatus:
                  event.status === "completed"
                    ? "completed"
                    : event.status === "failed"
                      ? "failed"
                      : "interrupted",
              }
            : {}),
        }
      }
    }
    this.#database.exec("BEGIN IMMEDIATE")
    try {
      this.#database
        .prepare(
          "INSERT INTO external_events (session_id, seq, data) VALUES (?, ?, ?)",
        )
        .run(id, observed.seq, JSON.stringify(observed))
      if (event.type === "turn.status") {
        const status =
          event.status === "disconnected"
            ? "unknown"
            : ["completed", "failed", "cancelled"].includes(event.status)
              ? "terminal"
              : undefined
        if (status !== undefined)
          for (const request of this.requests(id)) {
            if (request.turnId === event.turnId)
              this.saveRequest(id, { ...request, status })
          }
      }
      this.#database
        .prepare("UPDATE external_sessions SET data = ? WHERE id = ?")
        .run(
          JSON.stringify({
            ...session,
            ...(completed ? { latestCompletionSeq: observed.seq } : {}),
            title,
            sideActivity,
            updatedAt: observed.createdAt,
          }),
          id,
        )
      this.#database.exec("COMMIT")
    } catch (error) {
      this.#database.exec("ROLLBACK")
      throw error
    }
    return {
      observed,
      title,
      sideActivityChanged: sideActivity !== session.sideActivity,
    }
  }

  requests(id: string): ExternalRequest[] {
    return this.#database
      .prepare(
        "SELECT data FROM external_requests WHERE session_id = ? ORDER BY rowid",
      )
      .all(id)
      .map((row) => JSON.parse(String(row.data)) as ExternalRequest)
  }

  saveRequest(id: string, request: ExternalRequest): void {
    this.#database
      .prepare(
        "INSERT INTO external_requests (session_id, request_id, data) VALUES (?, ?, ?) ON CONFLICT(session_id, request_id) DO UPDATE SET data = excluded.data",
      )
      .run(id, request.requestId, JSON.stringify(request))
  }

  session(id: string, includeContext = false): ExternalAppSession | undefined {
    const row = this.#database
      .prepare(
        "SELECT data FROM external_sessions WHERE id = ? AND engine_id = ?",
      )
      .get(id, this.#engineId)
    if (!row) return undefined
    const session = JSON.parse(String(row.data)) as ExternalAppSession
    const inheritedContext = includeContext
      ? this.inheritedContext(id)
      : undefined
    return inheritedContext ? { ...session, inheritedContext } : session
  }

  inheritedContext(id: string): EngineInheritedContext | undefined {
    const row = this.#database
      .prepare("SELECT data FROM external_side_contexts WHERE session_id = ?")
      .get(id)
    return row && (JSON.parse(String(row.data)) as EngineInheritedContext)
  }
}

export function listStoredExternalEngineIds(
  database: DatabaseSync,
): readonly string[] {
  return database
    .prepare(
      "SELECT DISTINCT engine_id FROM external_sessions ORDER BY engine_id",
    )
    .all()
    .map((row) => String(row.engine_id))
}

export function initializeExternalSessionTables(database: DatabaseSync): void {
  database.exec(`
      CREATE TABLE IF NOT EXISTS external_creations (engine_id TEXT NOT NULL, scope TEXT NOT NULL, request_id TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE, params TEXT, PRIMARY KEY(engine_id, scope, request_id));
      CREATE TABLE IF NOT EXISTS external_sessions (id TEXT PRIMARY KEY, engine_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS external_side_contexts (session_id TEXT PRIMARY KEY REFERENCES external_sessions(id) ON DELETE CASCADE, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS external_session_children ON external_sessions(engine_id, json_extract(data, '$.parentSessionId'));
      CREATE TABLE IF NOT EXISTS external_events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (session_id, seq));
      CREATE TABLE IF NOT EXISTS external_requests (session_id TEXT NOT NULL, request_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (session_id, request_id));
    `)
}
