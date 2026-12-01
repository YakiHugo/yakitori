import {
  cpSync,
  closeSync,
  fsyncSync,
  openSync,
  readdirSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs"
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
import { initializeExternalSessionTables } from "./external-session-service.ts"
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
    if (!database.prepare("SELECT 1 FROM app_state_import").get()) {
      initializeMateTables(database)
      initializeProjectTables(database)
      initializeAgentGraphTables(database)
      initializeGoalTables(database)
      initializeInputQueueTables(database)
      initializeExternalSessionTables(database)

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
            "thread_spawn_edges",
            "thread_goals",
            "goal_usage_receipts",
            "goal_continuation_deferrals",
            "input_queue",
            "input_queue_revisions",
            "external_sessions",
            "external_events",
            "external_requests",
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
        importLegacyStore(
          database,
          join(paths.rootDir, "external-sessions.sqlite"),
          ["external_sessions", "external_events", "external_requests"],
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
      const read = source.prepare(`SELECT * FROM ${table}`)
      read.setReadBigInts(true)
      const columns = read
        .columns()
        .map(({ name }) => `"${name.replaceAll('"', '""')}"`)
      const insert = database.prepare(
        `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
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
