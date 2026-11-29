import { createSessionStorage } from "../../src/server/session-sidebar-store.ts"
export function createTestSessionStorage({ root }: { root: string }) {
  const { store, sidebar } = createSessionStorage(root)
  return Object.assign(store, { sidebar })
}
