import { existsSync } from "node:fs"
import { join } from "node:path"
import type { StoredRolloutItem } from "../core/rollout.ts"
import { SqliteSessionJournal } from "../core/sqlite-session-journal.ts"
import { openReadOnlySqliteDatabase } from "../kernel/sqlite.ts"

export type ReadOnlySessionSummary = Readonly<{
  id: string
  rolloutId: string
  title?: string
  workingDirectory?: string
  projectId?: string
  archived: boolean
  createdAt: string
  updatedAt: string
  engine: "yakitori"
}>

export type ReadOnlySessionDetail = ReadOnlySessionSummary &
  Readonly<{
    seq: number
    itemCount: number
  }>

export type ReadOnlyExportFormat = "jsonl" | "markdown"

export function defaultSessionDatabasePath(sessionStoreRoot: string): string {
  return join(sessionStoreRoot, "sessions.sqlite")
}

export function listReadOnlySessions(
  databasePath: string,
  options: Readonly<{ readonly limit?: number; readonly archived?: boolean }> = {},
): readonly ReadOnlySessionSummary[] {
  if (!existsSync(databasePath)) return []
  const limit = options.limit ?? 50
  using db = openReadOnlySqliteDatabase(databasePath)
  db.exec("BEGIN")
  try {
    const hasSessions = Boolean(
      db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sessions'",
        )
        .get(),
    )
    if (!hasSessions) {
      db.exec("COMMIT")
      return []
    }
    const journal = new SqliteSessionJournal(db)
    const heads = journal.heads()
    const sidebarMap = new Map<
      string,
      { readonly title?: string; readonly archived: boolean }
    >()
    const hasSidebar = Boolean(
      db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sidebar_entries'",
        )
        .get(),
    )
    if (hasSidebar) {
      const rows = db
        .prepare("SELECT thread_id, title, archived FROM sidebar_entries")
        .all() as Record<string, unknown>[]
      for (const row of rows) {
        if (typeof row.thread_id !== "string") continue
        sidebarMap.set(row.thread_id, {
          ...(typeof row.title === "string" ? { title: row.title } : {}),
          archived: Number(row.archived ?? 0) === 1,
        })
      }
    }
    db.exec("COMMIT")
    const wantArchived = options.archived === true
    return heads
      .filter(
        (head) =>
          head.parentThreadId === undefined && head.placement === undefined,
      )
      .map((head) => {
        const entry = sidebarMap.get(head.id)
        const title = entry?.title ?? head.title
        return {
          id: head.id,
          rolloutId: head.rolloutId,
          ...(title === undefined ? {} : { title }),
          ...(head.workingDirectory === undefined
            ? {}
            : { workingDirectory: head.workingDirectory }),
          ...(head.projectId === undefined
            ? {}
            : { projectId: head.projectId }),
          archived: entry?.archived ?? false,
          createdAt: head.createdAt,
          updatedAt: head.updatedAt,
          engine: "yakitori" as const,
        }
      })
      .filter((item) => item.archived === wantArchived)
      .sort(
        (a, b) =>
          b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id),
      )
      .slice(0, limit)
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK")
    throw error
  }
}

export function readReadOnlySession(
  databasePath: string,
  sessionId: string,
): ReadOnlySessionDetail | undefined {
  if (!existsSync(databasePath)) return undefined
  using db = openReadOnlySqliteDatabase(databasePath)
  db.exec("BEGIN")
  try {
    const journal = new SqliteSessionJournal(db)
    const head = journal.head(sessionId)
    if (!head) {
      db.exec("COMMIT")
      return undefined
    }
    const thread = journal.read(head.rolloutId)
    const sidebarRow = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name='sidebar_entries'")
      .get()
      ? (db
          .prepare(
            "SELECT title, archived FROM sidebar_entries WHERE thread_id=?",
          )
          .get(sessionId) as Record<string, unknown> | undefined)
      : undefined
    db.exec("COMMIT")
    const title =
      typeof sidebarRow?.title === "string"
        ? sidebarRow.title
        : thread.metadata.title
    return {
      id: thread.metadata.id,
      rolloutId: thread.metadata.rolloutId,
      ...(title === undefined ? {} : { title }),
      ...(thread.metadata.workingDirectory === undefined
        ? {}
        : { workingDirectory: thread.metadata.workingDirectory }),
      ...(thread.metadata.projectId === undefined
        ? {}
        : { projectId: thread.metadata.projectId }),
      archived: Number(sidebarRow?.archived ?? 0) === 1,
      createdAt: thread.metadata.createdAt,
      updatedAt: thread.metadata.updatedAt,
      seq: thread.rollout.at(-1)?.seq ?? 0,
      itemCount: thread.rollout.length,
      engine: "yakitori",
    }
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK")
    throw error
  }
}

export function exportReadOnlySessionLines(
  databasePath: string,
  sessionId: string,
  format: ReadOnlyExportFormat,
): readonly string[] | undefined {
  if (!existsSync(databasePath)) return undefined
  using db = openReadOnlySqliteDatabase(databasePath)
  db.exec("BEGIN")
  try {
    const journal = new SqliteSessionJournal(db)
    const head = journal.head(sessionId)
    if (!head) {
      db.exec("COMMIT")
      return undefined
    }
    const thread = journal.read(head.rolloutId)
    const sidebarTitle =
      format === "markdown" &&
      db
        .prepare("SELECT 1 FROM sqlite_schema WHERE name='sidebar_entries'")
        .get()
        ? db
            .prepare("SELECT title FROM sidebar_entries WHERE thread_id=?")
            .get(sessionId)?.title
        : undefined
    db.exec("COMMIT")
    const title = typeof sidebarTitle === "string" ? sidebarTitle : undefined
    return thread.rollout.map((record) =>
      format === "jsonl" ? JSON.stringify(record) : formatMarkdown(record, title),
    )
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK")
    throw error
  }
}

function formatMarkdown({ seq, item }: StoredRolloutItem, title?: string) {
  if (item.type === "session_meta")
    return `# ${title ?? item.metadata.title ?? item.metadata.id}\n\nSession \`${item.metadata.id}\` · rollout \`${item.metadata.rolloutId}\`\n`
  if (item.type === "response_item" || item.type === "agent_message") {
    const message = item.item.item
    return `## ${seq}. ${message.role}\n\n${"content" in message ? message.content.map((part) => ("text" in part ? part.text : JSON.stringify(part))).join("\n") : JSON.stringify(message)}\n`
  }
  const body = JSON.stringify(item, null, 2)
  const fence = "`".repeat(
    Array.from(body.matchAll(/`+/g)).reduce(
      (width, match) => Math.max(width, match[0].length + 1),
      3,
    ),
  )
  return `## ${seq}. ${item.type}\n\n${fence}json\n${body}\n${fence}\n`
}
