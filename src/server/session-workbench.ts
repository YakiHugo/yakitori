import {
  compareSectionSessions,
  compareRecentSessions,
  compareUpdatedSessions,
  sidebarTime,
} from "../shared/session-order.ts"
import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import {
  parseThreadCursor,
  snippetForMatch,
  threadCursor,
} from "../core/thread-search.ts"
import type {
  ApiListSessionsResponse,
  ApiSearchSessionsResponse,
} from "../protocol/application.ts"
import {
  externalWorkbenchSession,
  type WorkbenchListResponse,
  type WorkbenchSearchResponse,
} from "../protocol/workbench.ts"
import type { SessionListParams } from "../protocol/rpc-methods.ts"
import { literalMatches } from "../shared/literal-matches.ts"
import {
  externalCatalogSql,
  externalCatalogSummary,
} from "./external-session-catalog.ts"
import { refreshExternalSearch } from "./external-session-search.ts"
import { parseSidebarCursor, sidebarCursor } from "./session-sidebar.ts"
import {
  liveProjectIds,
  mapThreadSummary,
  sideChatsByParent,
} from "./session-dto.ts"
import type { ThreadServerHandlerOptions } from "./session-handler-contract.ts"
import {
  decodeSearchCursor,
  decodeSessionListCursor,
  encodeSearchCursor,
  encodeSessionListCursor,
  requireListSessionsRequest,
  requireSearchSessionsRequest,
} from "./session-request-validation.ts"

function readExternalRows(
  db: DatabaseSync,
  filter: Omit<SessionListParams, "sectionId"> & {
    sectionId?: string | null | undefined
    searchTerm?: string
    toolActivity?: boolean
  },
  anchor:
    | Readonly<{ id: string; time: string; sectionPosition?: number }>
    | undefined,
  limit: number,
) {
  const values: Record<string, SQLInputValue> = {
    limit,
  }
  const conditions: string[] = []
  if (filter.archived !== undefined) {
    values.archived = Number(filter.archived)
    conditions.push("coalesce(e.archived,0)=$archived")
  }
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
  const time = filter.searchTerm === undefined ? "e.sidebar_at" : "e.updated_at"
  const chronological = `(${time},e.id)<($at,$id)`
  const ordered = typeof filter.sectionId === "string"
  if (anchor) {
    values.id = anchor.id
    if (ordered && anchor.sectionPosition !== undefined) {
      values.pos = anchor.sectionPosition
      conditions.push(
        "(e.section_position IS NULL OR (e.section_position,e.id)>($pos,$id))",
      )
    } else {
      values.at = Date.parse(anchor.time)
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
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""
  const rows = db
    .prepare(`SELECT e.*, ${match} AS matched_text FROM (${externalCatalogSql}) e
    ${where}
    ORDER BY ${ordered ? "e.section_position IS NULL,e.section_position,CASE WHEN e.section_position IS NOT NULL THEN e.id END," : ""}
      ${time} DESC,e.id DESC LIMIT $limit`)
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

async function summaryMapper(
  options: ThreadServerHandlerOptions,
  threads: readonly Parameters<typeof mapThreadSummary>[0][],
) {
  const sideChats = await sideChatsByParent(
    options,
    threads.map((thread) => thread.id),
  )
  const liveProjects = await liveProjectIds(options, threads)
  return (thread: Parameters<typeof mapThreadSummary>[0]) =>
    mapThreadSummary(thread, liveProjects, options, sideChats.get(thread.id))
}

export function listSessions(
  options: ThreadServerHandlerOptions,
  input: unknown,
  scope: "native",
): Promise<ApiListSessionsResponse>
export function listSessions(
  options: ThreadServerHandlerOptions,
  input: unknown,
  scope: "workbench",
): Promise<WorkbenchListResponse>
export async function listSessions(
  options: ThreadServerHandlerOptions,
  input: unknown,
  scope: "native" | "workbench",
): Promise<WorkbenchListResponse> {
  const request = requireListSessionsRequest(input)
  // Deleted and unknown projects cannot own either kind of session.
  if (
    request.projectId !== undefined &&
    !(await options.projectStore?.readProject(request.projectId))
  )
    return { sessions: [] }
  const { cursor, sectionId, ...filters } = request
  const key = [
    request.limit,
    request.workingDirectory,
    request.projectId,
    request.archived,
    sectionId,
  ] as const
  const anchor =
    cursor === undefined ? undefined : decodeSessionListCursor(cursor, ...key)
  const result = await options.sidebar.listSessions({
    ...filters,
    ...(sectionId === undefined ? {} : { sectionId }),
    ...(anchor === undefined ? {} : { cursor: anchor }),
  })
  const present = await summaryMapper(options, result.threads)
  const native = result.threads.map(present)
  const db = options.workbenchDatabase
  if (scope === "native" || !db)
    return {
      sessions: native,
      ...(result.nextCursor === undefined
        ? {}
        : { nextCursor: encodeSessionListCursor(result.nextCursor, ...key) }),
    }
  const position = anchor === undefined ? undefined : parseSidebarCursor(anchor)
  const external = readExternalRows(
    db,
    request,
    position && { ...position, time: sidebarTime(position) },
    request.limit + 1,
  )
  const items = [...native, ...external.map((row) => row.session)].sort(
    typeof sectionId === "string"
      ? compareSectionSessions
      : compareRecentSessions,
  )
  const sessions = items.slice(0, request.limit)
  const last = sessions.at(-1)
  return {
    sessions,
    ...(last && (result.nextCursor || items.length > request.limit)
      ? {
          nextCursor: encodeSessionListCursor(sidebarCursor(last), ...key),
        }
      : {}),
  }
}

export function searchSessions(
  options: ThreadServerHandlerOptions,
  input: unknown,
  scope: "native",
): Promise<ApiSearchSessionsResponse>
export function searchSessions(
  options: ThreadServerHandlerOptions,
  input: unknown,
  scope: "workbench",
): Promise<WorkbenchSearchResponse>
export async function searchSessions(
  options: ThreadServerHandlerOptions,
  input: unknown,
  scope: "native" | "workbench",
): Promise<WorkbenchSearchResponse> {
  const request = requireSearchSessionsRequest(input)
  const { cursor, ...filters } = request
  const resource = JSON.stringify([
    "sessions",
    request.archived ?? null,
    request.toolActivity,
  ])
  const key = [resource, request.searchTerm, request.limit] as const
  const anchor =
    cursor === undefined ? undefined : decodeSearchCursor(cursor, ...key)
  const result = await options.sidebar.searchSessions({
    ...filters,
    ...(anchor === undefined ? {} : { cursor: anchor }),
  })
  const present = await summaryMapper(
    options,
    result.matches.map((match) => match.summary),
  )
  const native = result.matches.map(({ summary, snippet, location }) => ({
    session: present(summary),
    snippet,
    ...(location === undefined ? {} : { location }),
  }))
  const unavailable =
    result.unavailableThreadCount === undefined
      ? {}
      : { unavailableSessionCount: result.unavailableThreadCount }
  const db = options.workbenchDatabase
  if (scope === "native" || !db)
    return {
      data: native,
      ...unavailable,
      ...(result.nextCursor === undefined
        ? {}
        : { nextCursor: encodeSearchCursor(...key, result.nextCursor) }),
    }
  const position = anchor === undefined ? undefined : parseThreadCursor(anchor)
  const external = readExternalRows(
    db,
    request,
    position && { id: position.id, time: position.updatedAt },
    request.limit + 1,
  )
  const items = [...native, ...external].sort((a, b) =>
    compareUpdatedSessions(a.session, b.session),
  )
  const data = items.slice(0, request.limit)
  const last = data.at(-1)?.session
  return {
    data,
    ...unavailable,
    ...(last && (result.nextCursor || items.length > request.limit)
      ? { nextCursor: encodeSearchCursor(...key, threadCursor(last)) }
      : {}),
  }
}
