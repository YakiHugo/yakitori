import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import { parseThreadCursor, snippetForMatch } from "../core/thread-search.ts"
import type {
  ApiListSessionsResponse,
  ApiSearchSessionsResponse,
} from "../protocol/application.ts"
import {
  externalWorkbenchSession,
  type WorkbenchListResponse,
  type WorkbenchSearchResponse,
  type WorkbenchSession,
} from "../protocol/workbench.ts"
import type { SessionListParams } from "../protocol/rpc-methods.ts"
import { literalMatches } from "../shared/literal-matches.ts"
import {
  externalCatalogSql,
  externalCatalogSummary,
} from "./external-session-catalog.ts"
import { refreshExternalSearch } from "./external-session-search.ts"
import {
  compareSectionSessions,
  sectionSessionCursor,
} from "./session-sidebar.ts"
import {
  decodeSearchCursor,
  decodeSessionListCursor,
  encodeSearchCursor,
  encodeSessionListCursor,
  type requireListSessionsRequest,
  type requireSearchSessionsRequest,
} from "./session-request-validation.ts"

type Anchor = Readonly<{
  id: string
  updatedAt: string
  sectionPosition?: number
}>

function readExternalRows(
  db: DatabaseSync,
  filter: Omit<SessionListParams, "sectionId"> & {
    sectionId?: string | null | undefined
    searchTerm?: string
    toolActivity?: boolean
  },
  anchor: Anchor | undefined,
  limit: number,
) {
  const values: Record<string, SQLInputValue> = {
    archived: Number(filter.archived === true),
    limit,
  }
  const conditions = ["coalesce(e.archived,0)=$archived"]
  if (filter.sectionId === null) conditions.push("e.section_id IS NULL")
  if (typeof filter.sectionId === "string") {
    values.section = filter.sectionId
    conditions.push("e.section_id=$section")
  }
  if (filter.workingDirectory !== undefined) {
    values.cwd = filter.workingDirectory
    conditions.push("e.cwd=$cwd")
  }
  if (filter.projectId !== undefined) {
    values.project = filter.projectId
    conditions.push(
      "(e.claimed_project=$project OR e.claimed_project IS NULL) AND e.project=$project",
    )
  }
  const chronological = "(e.updated_at,e.id)<($at,$id)"
  const ordered = typeof filter.sectionId === "string"
  if (anchor) {
    values.id = anchor.id
    if (ordered && anchor.sectionPosition !== undefined) {
      values.pos = anchor.sectionPosition
      conditions.push(
        "(e.section_position IS NULL OR (e.section_position,e.id)>($pos,$id))",
      )
    } else {
      values.at = new Date(anchor.updatedAt).getTime()
      conditions.push(
        ordered
          ? `(e.section_position IS NULL AND ${chronological})`
          : chronological,
      )
    }
  }
  let match = "NULL"
  if (filter.searchTerm !== undefined) {
    refreshExternalSearch(db)
    values.term = filter.searchTerm
    const table = filter.toolActivity
      ? "external_search_tools"
      : "external_search_messages"
    const body = `(SELECT text FROM ${table} m WHERE m.session_id=e.id
      AND external_literal_match(m.text,$term) ORDER BY m.first_seq LIMIT 1)`
    match = filter.toolActivity
      ? body
      : `CASE WHEN external_literal_match(e.title,$term) THEN e.title ELSE ${body} END`
    conditions.push("matched_text IS NOT NULL")
  }
  const rows = db
    .prepare(`SELECT e.*, ${match} AS matched_text FROM (${externalCatalogSql}) e
    WHERE ${conditions.join(" AND ")}
    ORDER BY ${ordered ? "e.section_position IS NULL,e.section_position,CASE WHEN e.section_position IS NOT NULL THEN e.id END," : ""}
      e.updated_at DESC,e.id DESC LIMIT $limit`)
    .all(values)
  return rows.map((row) => {
    const session = {
      ...externalWorkbenchSession(externalCatalogSummary(db, row)),
      ...(row.archived === 1 ? { archived: true } : {}),
      ...(typeof row.section_id === "string"
        ? { sectionId: row.section_id }
        : {}),
      ...(typeof row.section_position === "number"
        ? { sectionPosition: row.section_position }
        : {}),
    }
    const text = String(row.matched_text ?? "")
    const hit =
      filter.searchTerm === undefined
        ? undefined
        : literalMatches(text, filter.searchTerm, 1)[0]
    return { session, snippet: hit ? snippetForMatch(text, hit).snippet : "" }
  })
}

const compareRecent = (a: WorkbenchSession, b: WorkbenchSession) =>
  b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id)

export function listWorkbench(
  db: DatabaseSync,
  native: ApiListSessionsResponse,
  request: ReturnType<typeof requireListSessionsRequest>,
): WorkbenchListResponse {
  const key = [
    request.limit,
    request.workingDirectory,
    request.projectId,
    request.archived,
    request.sectionId,
  ] as const
  const raw =
    request.cursor === undefined
      ? undefined
      : decodeSessionListCursor(request.cursor, ...key)
  const anchor = raw === undefined ? undefined : (JSON.parse(raw) as Anchor)
  const external = readExternalRows(db, request, anchor, request.limit + 1)
  const items = [
    ...native.sessions,
    ...external.map((row) => row.session),
  ].sort(
    typeof request.sectionId === "string"
      ? compareSectionSessions
      : compareRecent,
  )
  const sessions = items.slice(0, request.limit)
  const last = sessions.at(-1)
  return {
    sessions,
    ...(last && (native.nextCursor || items.length > request.limit)
      ? {
          nextCursor: encodeSessionListCursor(
            sectionSessionCursor(last),
            ...key,
          ),
        }
      : {}),
  }
}

export function searchWorkbench(
  db: DatabaseSync,
  native: ApiSearchSessionsResponse,
  request: ReturnType<typeof requireSearchSessionsRequest>,
): WorkbenchSearchResponse {
  const resource = JSON.stringify([
    "sessions",
    request.archived,
    request.toolActivity,
  ])
  const key = [resource, request.searchTerm, request.limit] as const
  const anchor =
    request.cursor === undefined
      ? undefined
      : parseThreadCursor(decodeSearchCursor(request.cursor, ...key))
  const items = [
    ...native.data,
    ...readExternalRows(db, request, anchor, request.limit + 1),
  ].sort((a, b) => compareRecent(a.session, b.session))
  const data = items.slice(0, request.limit)
  const last = data.at(-1)?.session
  return {
    data,
    ...(native.unavailableSessionCount === undefined
      ? {}
      : { unavailableSessionCount: native.unavailableSessionCount }),
    ...(last && (native.nextCursor || items.length > request.limit)
      ? { nextCursor: encodeSearchCursor(...key, sectionSessionCursor(last)) }
      : {}),
  }
}
