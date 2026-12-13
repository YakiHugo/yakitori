import {
  cpSync,
  closeSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs"
import { isRecord } from "../core/rollout-schema.ts"
import { initializeSidebarTables } from "./session-directory.ts"
import { isStorageKey } from "../kernel/ids.ts"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import {
  closeSqliteDatabase,
  openReadOnlySqliteDatabase,
} from "../kernel/sqlite.ts"
import { initializeAgentGraphTables } from "../core/sqlite-agent-graph-store.ts"
import { initializeGoalTables } from "../core/sqlite-goal-store.ts"
import { initializeMateTables } from "../mates/sqlite-mate-store.ts"
import { initializeExternalSessionTables } from "./external-session-schema.ts"
import {
  initializeInputQueueTables,
  initializeInputQueueRevisions,
} from "./input-queue.ts"
import { initializeProjectTables } from "./sqlite-project-store.ts"

type LegacyStorePaths = Readonly<{
  rootDir: string
  sessionStoreRoot: string
  mateDatabasePath?: string | undefined
  projectDatabasePath?: string | undefined
}>

// The caller holds the session runtime lock across import and startup. The
// version and copied rows commit together, even if a later source is unreadable.
export function initializeAppStateDatabase(
  database: DatabaseSync,
  paths: LegacyStorePaths,
): void {
  database.exec("BEGIN IMMEDIATE")
  try {
    database.exec(
      "CREATE TABLE IF NOT EXISTS app_state_import (version INTEGER PRIMARY KEY CHECK(version=1)) STRICT",
    )
    initializeExternalSessionTables(database)
    // The import marker can predate goal reviews. Check the current schema
    // on every open without copying legacy data again.
    initializeGoalTables(database)
    if (!database.prepare("SELECT 1 FROM app_state_import").get()) {
      initializeMateTables(database)
      initializeProjectTables(database)
      initializeAgentGraphTables(database)
      initializeInputQueueTables(database)

      const previous = join(paths.sessionStoreRoot, "app-state.sqlite")
      if (statSync(previous, { throwIfNoEntry: false })) {
        importLegacyStore(
          database,
          previous,
          [
            "mate_events",
            "mate_summaries",
            "projects",
            "project_roots",
            "project_idempotency_keys",
            "external_sessions",
            "external_events",
            "external_requests",
            "thread_spawn_edges",
            "thread_goals",
            "goal_usage_receipts",
            "goal_continuation_deferrals",
            "input_queue",
            "input_queue_revisions",
          ],
          1,
        )
      } else {
        importLegacyStore(
          database,
          paths.mateDatabasePath ?? join(paths.rootDir, "mates.sqlite"),
          ["mate_events", "mate_summaries"],
        )
        importLegacyStore(
          database,
          paths.projectDatabasePath ?? join(paths.rootDir, "projects.sqlite"),
          ["projects", "project_roots", "project_idempotency_keys"],
        )
        importLegacyStore(
          database,
          join(paths.rootDir, "external-sessions.sqlite"),
          ["external_sessions", "external_events", "external_requests"],
        )
        importLegacyStore(
          database,
          join(paths.sessionStoreRoot, "agent-graph.sqlite"),
          ["thread_spawn_edges"],
        )
        importLegacyStore(
          database,
          join(paths.sessionStoreRoot, "thread-goals.sqlite"),
          [
            "thread_goals",
            "goal_usage_receipts",
            "goal_continuation_deferrals",
          ],
        )
        importLegacyStore(
          database,
          join(paths.sessionStoreRoot, "input-queue.sqlite"),
          ["input_queue", "input_queue_revisions"],
        )
      }
      // External session records keep their file references across the cutover.
      // Publish a complete directory before committing the import marker.
      for (const { id } of database
        .prepare("SELECT id FROM external_sessions")
        .iterate()) {
        if (typeof id !== "string" || !isStorageKey(id))
          throw new Error("Invalid external session identity.")
        const source = join(paths.sessionStoreRoot, "rollouts", id, "files")
        const files = join(paths.sessionStoreRoot, "files")
        const target = join(files, id)
        if (!existsSync(source)) continue
        if (!existsSync(target)) {
          mkdirSync(files, { recursive: true, mode: 0o700 })
          const temporary = join(files, `.import-${id}`)
          rmSync(temporary, { recursive: true, force: true })
          cpSync(source, temporary, {
            recursive: true,
            errorOnExist: true,
            force: false,
          })
          syncCopiedTree(temporary)
          renameSync(temporary, target)
        }
        syncPath(files)
        syncPath(paths.sessionStoreRoot)
      }
      // Queue mutations normally advance per-session revisions. Install those
      // triggers after restoring the exact saved revisions and pending inputs.
      initializeInputQueueRevisions(database)
      database.exec("INSERT INTO app_state_import VALUES(1)")
    }
    const importSidebar = !database
      .prepare("SELECT 1 FROM sqlite_schema WHERE name='sidebar_sections'")
      .get()
    initializeSidebarTables(database)
    if (importSidebar) {
      importLegacySidebar(
        database,
        join(paths.sessionStoreRoot, "session-sidebar.json"),
      )
    }
    database.exec("COMMIT")
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK")
  }
}

// The database marker may outlive an unsynced rename after power loss.
function syncPath(path: string) {
  if (process.platform === "win32") return
  const fd = openSync(path, "r")
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}
function syncCopiedTree(directory: string) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) syncCopiedTree(path)
    else if (entry.isFile()) syncPath(path)
  }
  syncPath(directory)
}

function importLegacySidebar(db: DatabaseSync, path: string) {
  if (!statSync(path, { throwIfNoEntry: false })) return
  const raw = readFileSync(path, "utf8")
  let sidebar: unknown
  try {
    sidebar = JSON.parse(raw)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    process.emitWarning(`Skipping malformed legacy sidebar at ${path}`)
    return
  }
  if (
    !isRecord(sidebar) ||
    !Array.isArray(sidebar.sections) ||
    !isRecord(sidebar.entries)
  ) {
    process.emitWarning(`Skipping malformed legacy sidebar at ${path}`)
    return
  }
  const section = db.prepare(
    "INSERT OR IGNORE INTO sidebar_sections(id,name,position) VALUES(?,?,?)",
  )
  for (const [position, row] of sidebar.sections.entries()) {
    if (
      isRecord(row) &&
      typeof row.id === "string" &&
      typeof row.name === "string"
    )
      section.run(row.id, row.name, position)
  }
  const entry =
    db.prepare(`INSERT INTO sidebar_entries(thread_id,title,archived,section_id,section_position)
    SELECT id,?,?,?,? FROM sessions WHERE id=?`)
  for (const [id, row] of Object.entries(sidebar.entries)) {
    if (!isRecord(row)) continue
    entry.run(
      typeof row.title === "string" ? row.title : null,
      typeof row.archived === "boolean" ? Number(row.archived) : null,
      typeof row.sectionId === "string" ? row.sectionId : null,
      typeof row.sectionPosition === "number" &&
        Number.isSafeInteger(row.sectionPosition)
        ? row.sectionPosition
        : null,
      id,
    )
  }
}

// Resolve legacy ownership against the destination, where native history starts
// fresh and external sessions have already been restored.
function retainedOwner(column: string) {
  return `(${column} IN (SELECT id FROM sessions) OR ${column} IN (SELECT id FROM external_sessions))`
}
const importConditions: Record<string, string> = {
  thread_spawn_edges: `${retainedOwner("parent_thread_id")} AND ${retainedOwner("child_thread_id")}`,
  thread_goals: retainedOwner("thread_id"),
  goal_usage_receipts: "goal_id IN (SELECT id FROM thread_goals)",
  goal_continuation_deferrals:
    "thread_id IN (SELECT thread_id FROM thread_goals)",
  input_queue: retainedOwner("session_id"),
  input_queue_revisions: retainedOwner("session_id"),
}

function importLegacyStore(
  database: DatabaseSync,
  path: string,
  tables: string[],
  expectedVersion?: number,
): void {
  if (
    path === ":memory:" ||
    statSync(path, { throwIfNoEntry: false }) === undefined
  )
    return
  const source = openReadOnlySqliteDatabase(path)
  try {
    // A single snapshot includes WAL commits and keeps receipts/children in
    // step with their parents. Stream rows without materializing whole stores.
    source.exec("BEGIN")
    if (
      expectedVersion !== undefined &&
      source.prepare("PRAGMA user_version").get()?.user_version !==
        expectedVersion
    )
      throw new Error("Unsupported app-state schema version.")
    for (const table of tables) {
      // Generated metadata is reconstructed from the imported external fact.
      const read = source.prepare(
        table === "external_sessions"
          ? "SELECT id,engine_id,data FROM external_sessions"
          : `SELECT * FROM ${table}`,
      )
      read.setReadBigInts(true)
      const columns = read
        .columns()
        .map(({ name }) => `"${name.replaceAll('"', '""')}"`)
      const condition = importConditions[table]
      const rows = condition
        ? `SELECT * FROM (SELECT ${columns.map((c) => `? AS ${c}`).join(", ")}) WHERE ${condition}`
        : `VALUES (${columns.map(() => "?").join(", ")})`
      const insert = database.prepare(
        `INSERT INTO ${table} (${columns.join(", ")}) ${rows}`,
      )
      for (const row of read.iterate()) insert.run(...Object.values(row))
      if (table === "input_queue_revisions") {
        const sequence = source.prepare(
          "SELECT seq FROM sqlite_sequence WHERE name = ?",
        )
        sequence.setReadBigInts(true)
        const highWaterMark = sequence.get(table)?.seq
        if (highWaterMark !== undefined) {
          database
            .prepare("DELETE FROM sqlite_sequence WHERE name = ?")
            .run(table)
          database
            .prepare("INSERT INTO sqlite_sequence(name, seq) VALUES (?, ?)")
            .run(table, highWaterMark)
        }
      }
    }
  } catch (cause) {
    throw new Error(`Failed to import legacy state from ${path}`, { cause })
  } finally {
    closeSqliteDatabase(source)
  }
}
