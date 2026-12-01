import { onTestFinished } from "vitest"
import { SessionDatabase } from "../../src/core/session-database.ts"
import { createSessionStorage } from "../../src/server/session-sidebar-store.ts"
const fixtures = new Map<string, () => Promise<void>>()
export async function createTestSessionStorage({ root }: { root: string }) {
  await fixtures.get(root)?.()
  const db = await SessionDatabase.open(root)
  try {
    const { store, sidebar } = await createSessionStorage(db)
    const closeStore = store.close.bind(store)
    const close = async () => {
      try {
        await closeStore()
      } finally {
        await db.close()
      }
    }
    fixtures.set(root, close)
    onTestFinished(async () => {
      await close()
      if (fixtures.get(root) === close) fixtures.delete(root)
    })
    return Object.assign(store, { sidebar, close })
  } catch (error) {
    await db.close()
    throw error
  }
}
