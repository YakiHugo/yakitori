import type { DatabaseSync, SQLOutputValue } from "node:sqlite"
import type { EngineSessionSummary } from "../protocol/engine.ts"
import {
  externalChangeCursor,
  externalSessionActivity,
} from "./external-session-changes.ts"

// Both the startup catalog and live summary pushes use the workbench's
// top-level membership, presentation overrides and unambiguous project root.
export const externalCatalogSql = `
  SELECT e.id, e.engine_id, e.cwd, e.updated_at, json_extract(e.data,'$.createdAt') AS created_at,
    json_extract(e.data,'$.selectedModel') AS selected_model,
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
  return {
    id,
    engineId: String(row.engine_id),
    cwd: String(row.cwd),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    ...(typeof row.title === "string" ? { title: row.title } : {}),
    ...(typeof row.project === "string" ? { projectId: row.project } : {}),
    ...(typeof row.selected_model === "string"
      ? { selectedModel: row.selected_model }
      : {}),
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
    ORDER BY updated_at DESC,id DESC`)
  return (id === undefined ? query.all() : query.all(id)).map((row) =>
    externalCatalogSummary(db, row),
  )
}
