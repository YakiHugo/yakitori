import { constants } from "node:fs"
import { copyFile, mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { missing } from "./files.ts"

// Even a readOnly SQLite handle can create a WAL/SHM in the database's
// directory and update the SHM read marks. Query an owned copy. A reflink
// avoids duplicating database pages on filesystems that support cloning.
export async function readUsageDatabase<T>(
  path: string,
  scratchDir: string,
  signal: AbortSignal,
  read: (db: DatabaseSync) => T,
): Promise<T> {
  const directory = await mkdtemp(join(scratchDir, "sqlite-"))
  const copy = join(directory, "snapshot.db")
  try {
    await copyFile(path, copy, constants.COPYFILE_FICLONE)
    // Let SQLite recognize a hot rollback journal. A PERSIST-mode database
    // can legitimately retain an inactive journal after every commit.
    for (const suffix of ["-wal", "-journal"]) {
      try {
        await copyFile(path + suffix, copy + suffix, constants.COPYFILE_FICLONE)
      } catch (error) {
        if (!missing(error)) throw error
      }
    }
    signal.throwIfAborted()
    // The source signature (including its WAL) is checked again after parsing.
    // Limit lock waits independently of the worker's overall scan deadline.
    const db = new DatabaseSync(copy, { readOnly: true, timeout: 100 })
    try {
      db.exec("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;")
      return read(db)
    } finally {
      db.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
