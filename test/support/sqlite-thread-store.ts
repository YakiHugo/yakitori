import { onTestFinished } from "vitest"
import { SqliteThreadStore } from "../../src/core/sqlite-thread-store.ts"

export async function openTestSqliteThreadStore(root: string) {
  const store = await SqliteThreadStore.open(root)
  onTestFinished(() => store.close())
  return store
}
