import { create } from "zustand"
import type { ApiSessionSummary } from "../../protocol/application.ts"
import {
  listClientStateByPrefix,
  subscribeClientState,
  updateClientStateMax,
} from "./client-state-store.ts"

const STORAGE_PREFIX = "sessionReadSeq:"

export function sessionReadKey(sessionId: string, rolloutId: string): string {
  return JSON.stringify([sessionId, rolloutId])
}

export function hasUnreadReply(
  readSeqs: Readonly<Record<string, number>>,
  session: Pick<ApiSessionSummary, "id" | "rolloutId" | "latestCompletionSeq">,
): boolean {
  return (
    (session.latestCompletionSeq ?? 0) >
    (readSeqs[sessionReadKey(session.id, session.rolloutId)] ?? 0)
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
  markRead(sessionId: string, rolloutId: string, completionSeq: number): void
  markManyRead(entries: readonly SessionReadMark[]): void
}

export const useSessionReadStore = create<SessionReadStore>((_set, get) => ({
  readSeqs: readStoredSeqs(),
  markRead(sessionId, rolloutId, completionSeq) {
    get().markManyRead([{ sessionId, rolloutId, completionSeq }])
  },
  markManyRead(entries) {
    if (entries.length === 0) return
    const current = get().readSeqs
    const monotonicUpdates: Record<string, number> = Object.create(null)
    for (const { sessionId, rolloutId, completionSeq } of entries) {
      if (completionSeq <= 0) continue
      const key = sessionReadKey(sessionId, rolloutId)
      // Reverting keeps the session ID but starts a new sequence space.
      const next = Math.max(current[key] ?? 0, completionSeq)
      const storageKey = STORAGE_PREFIX + key
      if (next > (monotonicUpdates[storageKey] ?? 0)) {
        monotonicUpdates[storageKey] = next
      }
    }
    if (Object.keys(monotonicUpdates).length > 0) {
      updateClientStateMax(monotonicUpdates)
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
