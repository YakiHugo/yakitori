import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { DatabaseSync } from "node:sqlite"

type SqliteProfile = "durable" | "projection"

export function openSqliteDatabase(
  databasePath: string,
  options: { profile: SqliteProfile; incrementalVacuum?: boolean },
): DatabaseSync {
  if (databasePath !== ":memory:")
    mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 })
  return openDatabase(databasePath, options.profile, options.incrementalVacuum)
}

export function openReadOnlySqliteDatabase(databasePath: string): DatabaseSync {
  return openDatabase(databasePath, "readonly")
}

function openDatabase(
  databasePath: string,
  profile: SqliteProfile | "readonly",
  incrementalVacuum = false,
): DatabaseSync {
  const database = new DatabaseSync(databasePath, {
    readOnly: profile === "readonly",
    timeout: 5_000,
    enableDoubleQuotedStringLiterals: false,
  })
  try {
    database.enableDefensive?.(true)
    if (profile !== "readonly") {
      if (
        incrementalVacuum &&
        database.prepare("PRAGMA page_count").get()?.page_count === 0
      )
        database.exec("PRAGMA auto_vacuum = INCREMENTAL")
      // Bound the retained journal after checkpoint/reset to 128 MiB.
      database.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA busy_timeout = 5000;
        PRAGMA foreign_keys = ON;
        PRAGMA journal_size_limit = 134217728;
      `)
      database.exec(
        profile === "durable"
          ? "PRAGMA synchronous = FULL"
          : "PRAGMA synchronous = NORMAL; PRAGMA checkpoint_fullfsync = ON",
      )
    }
    return database
  } catch (error) {
    closeSqliteDatabase(database)
    throw error
  }
}

// One database owns the version counter. DDL and its version advance together.
export function migrateSqliteDatabase(
  db: DatabaseSync,
  migrations: readonly string[],
): void {
  db.exec("BEGIN IMMEDIATE")
  try {
    const version = Number(
      db.prepare("PRAGMA user_version").get()?.user_version,
    )
    if (
      !Number.isSafeInteger(version) ||
      version < 0 ||
      version > migrations.length
    )
      throw new Error(`Unsupported SQLite schema version: ${version}`)
    for (const migration of migrations.slice(version)) db.exec(migration)
    if (version !== migrations.length)
      db.exec(`PRAGMA user_version = ${migrations.length}`)
    db.exec("COMMIT")
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK")
  }
}

export function reclaimSqlitePages(db: DatabaseSync, maxPages: number) {
  if (!Number.isSafeInteger(maxPages) || maxPages <= 0)
    throw new Error("Incremental vacuum requires a positive page count.")
  const freePages = db.prepare("PRAGMA freelist_count")
  const before = Number(freePages.get()?.freelist_count)
  if (before > 0) db.exec(`PRAGMA incremental_vacuum(${maxPages})`)
  return { before, after: Number(freePages.get()?.freelist_count) }
}

export function closeSqliteDatabase(database: DatabaseSync): void {
  if (database.isOpen) database.close()
}

// Standalone stores own the connection they open. The application supplies
// one connection whose schema and lifetime are owned by its startup boundary.
export function connectStateStore(
  source: string | DatabaseSync,
  initialize: (database: DatabaseSync) => void,
): { database: DatabaseSync; close(): void } {
  if (typeof source !== "string") return { database: source, close() {} }
  const database = openSqliteDatabase(source, { profile: "durable" })
  try {
    initialize(database)
    return { database, close: () => closeSqliteDatabase(database) }
  } catch (error) {
    closeSqliteDatabase(database)
    throw error
  }
}
