import { create } from "zustand"
import type { ApiSessionSummary } from "../../protocol/application.ts"
import {
  listClientStateByPrefix,
  subscribeClientState,
  updateClientStateMax,
} from "./client-state-store.ts"

const STORAGE_PREFIX = "sessionReadSeq:"

// Store watermarks without apiBase so ephemeral desktop ports never invalidate
// read state; the key still preserves the signature expected by callers.
export function sessionReadKey(
  _apiBase: string,
  sessionId: string,
  rolloutId: string,
): string {
  return JSON.stringify([sessionId, rolloutId])
}

export function hasUnreadReply(
  readSeqs: Readonly<Record<string, number>>,
  apiBase: string,
  session: Pick<ApiSessionSummary, "id" | "rolloutId" | "latestCompletionSeq">,
): boolean {
  return (
    (session.latestCompletionSeq ?? 0) >
    (readSeqs[sessionReadKey(apiBase, session.id, session.rolloutId)] ?? 0)
  )
}

function readStoredSeqs(): Record<string, number> {
  const stored = listClientStateByPrefix(STORAGE_PREFIX)
  const readSeqs: Record<string, number> = {}
  for (const [key, raw] of Object.entries(stored)) {
    const seq = Number(raw)
    if (Number.isSafeInteger(seq) && seq > 0) readSeqs[key] = seq
  }
  return readSeqs
}

export type SessionReadMark = Readonly<{
  sessionId: string
  rolloutId: string
  completionSeq: number
}>

type SessionReadStore = {
  readSeqs: Record<string, number>
  markRead(
    apiBase: string,
    sessionId: string,
    rolloutId: string,
    completionSeq: number,
  ): void
  markManyRead(apiBase: string, entries: readonly SessionReadMark[]): void
  syncFromStorage(): void
}

export const useSessionReadStore = create<SessionReadStore>((set, get) => ({
  readSeqs: readStoredSeqs(),
  markRead(apiBase, sessionId, rolloutId, completionSeq) {
    get().markManyRead(apiBase, [{ sessionId, rolloutId, completionSeq }])
  },
  markManyRead(apiBase, entries) {
    if (entries.length === 0) return
    const current = get().readSeqs
    const stored = readStoredSeqs()
    const monotonicUpdates: Record<string, number> = Object.create(null)
    let nextReadSeqs: Record<string, number> | undefined
    for (const { sessionId, rolloutId, completionSeq } of entries) {
      if (completionSeq <= 0) continue
      const key = sessionReadKey(apiBase, sessionId, rolloutId)
      const persisted = stored[key] ?? 0
      const active = (nextReadSeqs ?? current)[key] ?? 0
      const next = Math.max(active, persisted, completionSeq)
      // Reverting keeps the session ID but starts a new sequence space.
      if (next > persisted) monotonicUpdates[STORAGE_PREFIX + key] = next
      if (next > active) {
        nextReadSeqs ??= { ...current }
        nextReadSeqs[key] = next
      }
    }
    if (Object.keys(monotonicUpdates).length > 0) {
      updateClientStateMax(monotonicUpdates)
    }
    if (nextReadSeqs !== undefined) set({ readSeqs: nextReadSeqs })
  },
  syncFromStorage() {
    const stored = readStoredSeqs()
    const current = get().readSeqs
    const readSeqs: Record<string, number> = { ...stored }
    const monotonicUpdates: Record<string, number> = Object.create(null)
    for (const [key, seq] of Object.entries(current)) {
      const merged = Math.max(seq, stored[key] ?? 0)
      readSeqs[key] = merged
      // Concurrent writes of the same session converge on the highest read.
      if (seq > (stored[key] ?? 0)) monotonicUpdates[STORAGE_PREFIX + key] = seq
    }
    if (Object.keys(monotonicUpdates).length > 0) {
      updateClientStateMax(monotonicUpdates)
    }
    const keys = new Set([...Object.keys(current), ...Object.keys(readSeqs)])
    for (const key of keys) {
      if (current[key] !== readSeqs[key]) {
        set({ readSeqs })
        return
      }
    }
  },
}))

subscribeClientState((changedKeys) => {
  if (
    changedKeys !== undefined &&
    ![...changedKeys].some((key) => key.startsWith(STORAGE_PREFIX))
  ) {
    return
  }
  const stored = readStoredSeqs()
  const current = useSessionReadStore.getState().readSeqs
  const keys = new Set([...Object.keys(current), ...Object.keys(stored)])
  for (const key of keys) {
    if (current[key] !== stored[key]) {
      useSessionReadStore.setState({ readSeqs: stored })
      return
    }
  }
})
