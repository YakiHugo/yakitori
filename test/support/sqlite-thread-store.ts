import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { onTestFinished } from "vitest"
import { createRolloutAssets } from "../../src/core/rollout-assets.ts"
import { SqliteSessionJournal } from "../../src/core/sqlite-session-journal.ts"
import { SqliteThreadStore } from "../../src/core/sqlite-thread-store.ts"

// Observe committed rows without closing the writer and flushing pending work.
export function readJournal(root: string, rolloutId: string) {
  using db = new DatabaseSync(join(root, "sessions.sqlite"), { readOnly: true })
  return new SqliteSessionJournal(db).read(rolloutId).rollout
}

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

export async function openTestMediaStore(root: string) {
  const store = await openTestSqliteThreadStore(root)
  const rolloutAssets = createRolloutAssets(root, {
    withMutationLease: store.withRolloutAssetMutation.bind(store),
  })
  return { store, rolloutAssets }
}
