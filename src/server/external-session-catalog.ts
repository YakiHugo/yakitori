import type { DatabaseSync, SQLOutputValue } from "node:sqlite"
import type { ApiSideChatSummary } from "../protocol/application.ts"
import type { EngineSessionSummary } from "../protocol/engine.ts"
import {
  externalChangeCursor,
  externalSessionActivity,
} from "./external-session-changes.ts"

// Direct engines can replay imported prompts as input.submitted with synthetic
// IDs. Only a local send has a matching receipt. Agent messages use a reserved
// request namespace. The partial index covers existing and imported journals.
export const externalSidebarAtSql = `COALESCE((
  SELECT x.data->>'$.createdAt' FROM external_events x
  WHERE EXISTS (SELECT 1 FROM external_requests WHERE session_id=e.id)
    AND x.session_id=e.id AND json_valid(x.data) AND x.data->>'$.event.type'='input.submitted'
    AND EXISTS (SELECT 1 FROM external_requests r WHERE r.session_id=x.session_id
      AND r.request_id=x.data->>'$.event.requestId' AND r.request_id NOT GLOB 'thread-message:*')
  ORDER BY x.seq DESC LIMIT 1
),json_extract(e.data,'$.createdAt'))`

// Both the startup catalog and live summary pushes use the workbench's
// top-level membership, presentation overrides and unambiguous project root.
export const externalCatalogSql = `
  SELECT e.id, e.engine_id, e.cwd, e.updated_at, json_extract(e.data,'$.createdAt') AS created_at,
    ${externalSidebarAtSql} AS sidebar_at,
    json_extract(e.data,'$.selectedModel') AS selected_model,
    json_extract(e.data,'$.selectedPermissionMode') AS selected_permission_mode,
    json_extract(e.data,'$.latestCompletionSeq') AS latest_completion_seq,
    COALESCE(s.title,e.title) AS title, s.archived, s.section_id, s.section_position,
    e.project_id AS claimed_project,
    CASE WHEN e.project_id IS NULL THEN (
      SELECT MIN(project_id) FROM project_roots WHERE path=e.cwd HAVING COUNT(DISTINCT project_id)=1
    ) ELSE p.id END AS project
  FROM external_sessions e LEFT JOIN sidebar_entries s ON s.thread_id=e.id
  LEFT JOIN projects p ON p.id=e.project_id WHERE e.placement IS NULL`

export function externalCatalogSummary(
  db: DatabaseSync,
  row: Record<string, SQLOutputValue>,
): EngineSessionSummary {
  const id = String(row.id)
  const sideChats = externalSideActivities(db, String(row.engine_id), id)
  return {
    id,
    engineId: String(row.engine_id),
    cwd: String(row.cwd),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    sidebarAt: Number(row.sidebar_at),
    ...(typeof row.title === "string" ? { title: row.title } : {}),
    ...(typeof row.project === "string" ? { projectId: row.project } : {}),
    ...(typeof row.selected_model === "string"
      ? { selectedModel: row.selected_model }
      : {}),
    ...(typeof row.selected_permission_mode === "string"
      ? { selectedPermissionMode: row.selected_permission_mode }
      : {}),
    ...(typeof row.latest_completion_seq === "number"
      ? { latestCompletionSeq: row.latest_completion_seq }
      : {}),
    ...(sideChats.length ? { sideChats } : {}),
    activity: externalSessionActivity(db, id),
    revision: externalChangeCursor(db, id),
  }
}

export function externalSessionCatalog(
  db: DatabaseSync,
  id?: string,
): EngineSessionSummary[] {
  const query =
    db.prepare(`SELECT * FROM (${externalCatalogSql}) ${id === undefined ? "" : "WHERE id=?"}
    ORDER BY sidebar_at DESC,id DESC`)
  return (id === undefined ? query.all() : query.all(id)).map((row) =>
    externalCatalogSummary(db, row),
  )
}

export function externalSideActivities(
  db: DatabaseSync,
  engineId: string,
  parentSessionId: string,
): ApiSideChatSummary[] {
  return db
    .prepare(`SELECT json_extract(data,'$.sideActivity') AS activity
      FROM external_sessions
      WHERE engine_id=? AND json_extract(data,'$.parentSessionId')=? AND placement='side'
      ORDER BY updated_at DESC,id DESC`)
    .all(engineId, parentSessionId)
    .flatMap(({ activity }) =>
      typeof activity === "string"
        ? [JSON.parse(activity) as ApiSideChatSummary]
        : [],
    )
}
