import type { DatabaseSync } from "node:sqlite"
import {
  type ApprovalIntent,
  isApprovalIntent,
} from "../protocol/acp-config.ts"
import { initializeExternalSessionChanges } from "./external-session-changes.ts"
import { initializeExternalSearch } from "./external-session-search.ts"

export function initializeExternalSessionTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS external_sessions (id TEXT PRIMARY KEY, engine_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS external_side_contexts (session_id TEXT PRIMARY KEY REFERENCES external_sessions(id) ON DELETE CASCADE, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS external_session_children ON external_sessions(engine_id, json_extract(data,'$.parentSessionId'));
    CREATE TABLE IF NOT EXISTS external_events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (session_id, seq));
    CREATE INDEX IF NOT EXISTS external_usage_events ON external_events(session_id,seq)
      WHERE json_valid(data) AND data->>'$.event.type' IN ('input.submitted','turn.usage','turn.status');
    CREATE INDEX IF NOT EXISTS external_submissions ON external_events(session_id,seq DESC)
      WHERE json_valid(data) AND data->>'$.event.type'='input.submitted';
    CREATE TABLE IF NOT EXISTS external_requests (session_id TEXT NOT NULL, request_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (session_id, request_id));
    CREATE INDEX IF NOT EXISTS external_pending_requests ON external_requests(session_id,request_id)
      WHERE json_valid(data) AND json_extract(data,'$.status')='pending';
    CREATE TABLE IF NOT EXISTS external_creations (engine_id TEXT NOT NULL, scope TEXT NOT NULL, request_id TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE, params TEXT, PRIMARY KEY(engine_id, scope, request_id));
    CREATE TABLE IF NOT EXISTS external_engine_catalogs (engine_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS external_input_queues (session_id TEXT PRIMARY KEY REFERENCES external_sessions(id) ON DELETE CASCADE, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS project_approval_intents (project_id TEXT PRIMARY KEY, intent TEXT NOT NULL, updated_at INTEGER NOT NULL) STRICT;
  `)
  // Generated fields keep the immutable binding and observed metadata in their
  // existing journal representation and index old/imported rows immediately.
  const columns = new Set(
    db
      .prepare("PRAGMA table_xinfo(external_sessions)")
      .all()
      .map((row) => row.name),
  )
  for (const [name, type, expression] of [
    [
      "engine_session_id",
      "TEXT",
      "json_extract(data,'$.binding.engineSessionId')",
    ],
    ["cwd", "TEXT", "json_extract(data,'$.binding.cwd')"],
    ["project_id", "TEXT", "json_extract(data,'$.projectId')"],
    ["updated_at", "INTEGER", "json_extract(data,'$.updatedAt')"],
    [
      "title",
      "TEXT",
      "coalesce(json_extract(data,'$.title'),json_extract(data,'$.engineTitle'))",
    ],
    ["placement", "TEXT", "json_extract(data,'$.placement')"],
  ] as const) {
    if (!columns.has(name))
      db.exec(
        `ALTER TABLE external_sessions ADD COLUMN ${name} ${type} GENERATED ALWAYS AS (${expression}) VIRTUAL`,
      )
  }
  db.exec(`CREATE INDEX IF NOT EXISTS external_by_project ON external_sessions(project_id,updated_at DESC,id DESC) WHERE placement IS NULL;
    CREATE INDEX IF NOT EXISTS external_by_updated ON external_sessions(updated_at DESC,id DESC) WHERE placement IS NULL;
    CREATE INDEX IF NOT EXISTS external_by_remote ON external_sessions(engine_id,engine_session_id);
    CREATE INDEX IF NOT EXISTS external_by_engine ON external_sessions(engine_id,id);`)
  initializeExternalSessionChanges(db)
  initializeExternalSearch(db)
}

export function resolveApprovalProjectId(
  db: DatabaseSync,
  cwd: string | undefined,
  projectId: string | undefined,
): string | undefined {
  if (projectId) return projectId
  if (!cwd) return undefined
  const hasProjectRoots = db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_roots'",
    )
    .get()
  if (!hasProjectRoots) return undefined
  const row = db
    .prepare(
      "SELECT MIN(project_id) AS project_id FROM project_roots WHERE path=? HAVING COUNT(DISTINCT project_id)=1",
    )
    .get(cwd)
  return typeof row?.project_id === "string" ? row.project_id : undefined
}

export function readProjectApprovalIntent(
  db: DatabaseSync,
  projectId: string,
): ApprovalIntent | undefined {
  const hasTable = db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_approval_intents'",
    )
    .get()
  if (!hasTable) return undefined
  const row = db
    .prepare("SELECT intent FROM project_approval_intents WHERE project_id=?")
    .get(projectId)
  return isApprovalIntent(row?.intent) ? row.intent : undefined
}

export function saveProjectApprovalIntent(
  db: DatabaseSync,
  projectId: string,
  intent: ApprovalIntent,
): void {
  db.prepare(
    `INSERT INTO project_approval_intents (project_id, intent, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET intent=excluded.intent, updated_at=excluded.updated_at`,
  ).run(projectId, intent, Date.now())
}
