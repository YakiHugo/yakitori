import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import {
  closeSqliteDatabase,
  migrateSqliteDatabase,
  reclaimSqlitePages,
  openReadOnlySqliteDatabase,
  openSqliteDatabase,
} from "../../src/kernel/sqlite.ts"

it.each([
  ["durable", 2, 0],
  ["projection", 1, 1],
] as const)("configures %s on a file-backed connection", async (profile, synchronous, checkpoint_fullfsync) => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-sqlite-"))
  try {
    const db = openSqliteDatabase(join(root, "nested", "state.sqlite"), {
      profile,
    })
    try {
      expect(db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 })
      for (const [name, expected] of Object.entries({
        journal_mode: "wal",
        synchronous,
        checkpoint_fullfsync,
        foreign_keys: 1,
        journal_size_limit: 134217728,
      })) {
        expect(db.prepare(`PRAGMA ${name}`).get()).toEqual({ [name]: expected })
      }
    } finally {
      closeSqliteDatabase(db)
      closeSqliteDatabase(db)
    }
    expect(db.isOpen).toBe(false)
  } finally {
    await rm(root, { recursive: true })
  }
})

it("reads an existing rollback journal database without changing its mode or granting writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-sqlite-"))
  const path = join(root, "state.sqlite")
  try {
    const seed = new DatabaseSync(path)
    try {
      seed.exec(
        "PRAGMA journal_mode = DELETE; CREATE TABLE items(id INTEGER); INSERT INTO items VALUES(7)",
      )
    } finally {
      seed.close()
    }
    const db = openReadOnlySqliteDatabase(path)
    try {
      expect(db.prepare("PRAGMA journal_mode").get()).toEqual({
        journal_mode: "delete",
      })
      expect(db.prepare("SELECT id FROM items").get()).toEqual({ id: 7 })
      expect(() => db.exec("DELETE FROM items")).toThrow(/readonly/i)
    } finally {
      closeSqliteDatabase(db)
    }
  } finally {
    await rm(root, { recursive: true })
  }
})

it("keeps the previous schema and version when an upgrade fails", () => {
  const db = openSqliteDatabase(":memory:", { profile: "durable" })
  try {
    const first = "CREATE TABLE stable(id INTEGER)"
    migrateSqliteDatabase(db, [first])
    expect(() =>
      migrateSqliteDatabase(db, [
        first,
        "CREATE TABLE pending(id INTEGER); SELECT * FROM missing",
      ]),
    ).toThrow()
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(1)
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all(),
    ).toEqual([{ name: "stable" }])
    migrateSqliteDatabase(db, [first, "CREATE TABLE pending(id INTEGER)"])
    expect(() => migrateSqliteDatabase(db, [first])).toThrow(
      "Unsupported SQLite schema",
    )
  } finally {
    db.close()
  }
})

it("reclaims a bounded number of free pages from a new incremental-vacuum database", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-sqlite-vacuum-"))
  try {
    const db = openSqliteDatabase(join(root, "sessions.sqlite"), {
      profile: "durable",
      incrementalVacuum: true,
    })
    try {
      db.exec(
        "CREATE TABLE blocks(data BLOB); INSERT INTO blocks VALUES(zeroblob(1048576)); DELETE FROM blocks",
      )
      const { before, after } = reclaimSqlitePages(db, 3)
      expect(before).toBeGreaterThan(3)
      expect(before - after).toBe(3)
    } finally {
      db.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
