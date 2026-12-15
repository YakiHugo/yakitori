import type { DatabaseSync } from "node:sqlite"
import {
  CLIENT_STATE_MAX_BATCH_SIZE,
  CLIENT_STATE_MAX_KEY_LENGTH,
  CLIENT_STATE_MAX_VALUE_LENGTH,
  type ClientStateWriteParams,
} from "../protocol/client-state.ts"

export type ClientStateStore = Readonly<{
  read(): Readonly<Record<string, string>>
  write(input: ClientStateWriteParams): Readonly<{
    entries: Readonly<Record<string, string>>
    changed: Readonly<Record<string, string | null>>
  }>
}>

export function initializeClientStateTable(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS client_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT
  `)
}

export function createClientStateStore(
  database: DatabaseSync,
  now: () => number = Date.now,
): ClientStateStore {
  initializeClientStateTable(database)

  const selectAll = database.prepare("SELECT key, value FROM client_state")
  const selectOne = database.prepare(
    "SELECT value FROM client_state WHERE key = ?",
  )
  const upsertOne = database.prepare(
    `INSERT INTO client_state (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at`,
  )
  const deleteOne = database.prepare("DELETE FROM client_state WHERE key = ?")

  const read = (): Readonly<Record<string, string>> => {
    const entries: Record<string, string> = Object.create(null)
    for (const row of selectAll.all() as Array<{ key: string; value: string }>) {
      entries[row.key] = row.value
    }
    return entries
  }

  return {
    read,
    write(input) {
      const regularEntries = Object.entries(input.entries ?? {})
      const monotonicEntries = Object.entries(input.monotonicMax ?? {})
      if (
        regularEntries.length + monotonicEntries.length >
        CLIENT_STATE_MAX_BATCH_SIZE
      ) {
        throw new RangeError("clientState/write batch exceeds maximum size.")
      }
      for (const [key, value] of regularEntries) {
        assertValidKey(key)
        if (value !== null && value.length > CLIENT_STATE_MAX_VALUE_LENGTH) {
          throw new RangeError(`client_state value too large for key "${key}".`)
        }
      }
      for (const [key, value] of monotonicEntries) {
        assertValidKey(key)
        if (!Number.isSafeInteger(value) || value <= 0) {
          throw new RangeError(
            `client_state monotonic value must be a positive safe integer for key "${key}".`,
          )
        }
      }

      const changed: Record<string, string | null> = Object.create(null)
      const timestamp = now()
      database.exec("BEGIN IMMEDIATE")
      try {
        for (const [key, value] of regularEntries) {
          if (value === null) {
            const previous = selectOne.get(key) as
              | { value: string }
              | undefined
            if (previous !== undefined) {
              deleteOne.run(key)
              changed[key] = null
            }
          } else {
            const previous = selectOne.get(key) as
              | { value: string }
              | undefined
            if (previous?.value !== value) {
              upsertOne.run(key, value, timestamp)
              changed[key] = value
            }
          }
        }
        for (const [key, incoming] of monotonicEntries) {
          const previousRow = selectOne.get(key) as
            | { value: string }
            | undefined
          const previous = previousRow ? Number(previousRow.value) : 0
          const current =
            Number.isSafeInteger(previous) && previous > 0 ? previous : 0
          const next = Math.max(current, incoming)
          const serialized = String(next)
          if (previousRow?.value !== serialized) {
            upsertOne.run(key, serialized, timestamp)
            changed[key] = serialized
          }
        }
        database.exec("COMMIT")
      } catch (error) {
        if (database.isTransaction) database.exec("ROLLBACK")
        throw error
      }
      return { entries: read(), changed }
    },
  }
}

function assertValidKey(key: string): void {
  if (
    key.length === 0 ||
    key.length > CLIENT_STATE_MAX_KEY_LENGTH ||
    key === "__proto__" ||
    key === "constructor" ||
    key === "prototype"
  ) {
    throw new RangeError("client_state key is invalid.")
  }
}
