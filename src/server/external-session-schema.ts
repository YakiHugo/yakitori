import { initializeExternalSearch } from "./external-session-search.ts"
import type { DatabaseSync } from "node:sqlite"
import { initializeExternalSessionChanges } from "./external-session-changes.ts"

export function initializeExternalSessionTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS external_sessions (id TEXT PRIMARY KEY, engine_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS external_side_contexts (session_id TEXT PRIMARY KEY REFERENCES external_sessions(id) ON DELETE CASCADE, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS external_session_children ON external_sessions(engine_id, json_extract(data,'$.parentSessionId'));
    CREATE TABLE IF NOT EXISTS external_events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (session_id, seq));
    CREATE INDEX IF NOT EXISTS external_usage_events ON external_events(session_id,seq)
      WHERE json_valid(data) AND data->>'$.event.type' IN ('input.submitted','turn.usage','turn.status');
    CREATE TABLE IF NOT EXISTS external_requests (session_id TEXT NOT NULL, request_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (session_id, request_id));
    CREATE INDEX IF NOT EXISTS external_pending_requests ON external_requests(session_id,request_id)
      WHERE json_valid(data) AND json_extract(data,'$.status')='pending';
    CREATE TABLE IF NOT EXISTS external_creations (engine_id TEXT NOT NULL, scope TEXT NOT NULL, request_id TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE, params TEXT, PRIMARY KEY(engine_id, scope, request_id));
    CREATE TABLE IF NOT EXISTS external_engine_catalogs (engine_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS external_input_queues (session_id TEXT PRIMARY KEY REFERENCES external_sessions(id) ON DELETE CASCADE, data TEXT NOT NULL);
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
