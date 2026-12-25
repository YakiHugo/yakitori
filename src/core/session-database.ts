import { join, resolve } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import {
  acquireRuntimeLock,
  type RuntimeLock,
  type RuntimeLockMode,
} from "../kernel/runtime-lock.ts"
import { openSqliteDatabase } from "../kernel/sqlite.ts"
import { initializeSessionJournal } from "./sqlite-session-journal.ts"

export class SessionDatabase {
  readonly root: string
  readonly connection: DatabaseSync
  readonly #lock: RuntimeLock
  private constructor(
    root: string,
    connection: DatabaseSync,
    lock: RuntimeLock,
  ) {
    this.root = root
    this.connection = connection
    this.#lock = lock
  }

  get instanceId(): string {
    return this.#lock.token
  }

  setLockMode(mode: RuntimeLockMode): Promise<void> {
    return this.#lock.setMode(mode)
  }

  static async open(
    path: string,
    options: Readonly<{ readonly lockMode?: RuntimeLockMode }> = {},
  ) {
    const root = resolve(path)
    const lock = await acquireRuntimeLock(root, {
      ...(options.lockMode === undefined ? {} : { mode: options.lockMode }),
    })
    try {
      const connection = openSqliteDatabase(join(root, "sessions.sqlite"), {
        profile: "durable",
        incrementalVacuum: true,
      })
      try {
        initializeSessionJournal(connection)
        return new SessionDatabase(root, connection, lock)
      } catch (error) {
        connection.close()
        throw error
      }
    } catch (error) {
      await lock.release()
      throw error
    }
  }
  #threadStoreOpen = false
  claimThreadWriter() {
    if (!this.connection.isOpen || this.#threadStoreOpen)
      throw new Error("Session database already closed or has a thread writer.")
    this.#threadStoreOpen = true
    return () => {
      this.#threadStoreOpen = false
    }
  }
  async close() {
    if (this.#threadStoreOpen)
      throw new Error(
        "Close the thread store before closing its session database.",
      )
    try {
      if (this.connection.isOpen) this.connection.close()
    } finally {
      await this.#lock.release()
    }
  }
}
