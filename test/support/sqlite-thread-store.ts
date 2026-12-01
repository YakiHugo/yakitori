import { onTestFinished } from "vitest"
import { SqliteThreadStore } from "../../src/core/sqlite-thread-store.ts"

// Fixtures that restart the host must close the previous runtime lock first.
const fixtures = new Map<string, SqliteThreadStore>()
export async function openTestSqliteThreadStore(root: string) {
  await fixtures.get(root)?.close()
  const store = await SqliteThreadStore.open(root)
  fixtures.set(root, store)
  onTestFinished(async () => {
    await store.close()
    if (fixtures.get(root) === store) fixtures.delete(root)
  })
  return store
}
