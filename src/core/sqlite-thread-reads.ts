import { displayRecord } from "./display-window.ts"
import type { StoredRolloutItem, StoredThread } from "./rollout.ts"
import { SqliteThreadHistoryProjection } from "./sqlite-thread-history-projection.ts"
import { SqliteThreadSearchProjection } from "./sqlite-thread-search-projection.ts"
import { SqliteThreadUsageProjection } from "./sqlite-thread-usage-projection.ts"
import type { SqliteSessionJournal } from "./sqlite-session-journal.ts"
import { eventsFromRecords, windowFromRecords } from "./thread-history.ts"
import {
  compareThreadSummaries,
  startAfterThreadCursor,
  threadCursor,
} from "./thread-search.ts"
import { advanceThreadStatus } from "./thread-status.ts"
import type {
  CompletedTurnsQuery,
  ThreadStoreListInput,
  ThreadStoreOccurrenceSearchInput,
  ThreadStoreSearchInput,
} from "./thread-store.ts"

// Derived reads use the existing reducers over a disposable snapshot until the
// default store switches to transactionally maintained projection tables.
export abstract class SqliteThreadReads {
  protected abstract assertOpen(): void
  protected abstract get journal(): SqliteSessionJournal
  protected readonly staged = new Map<string, StoredThread>()

  protected snapshot(id: string): StoredThread | undefined {
    const journal = this.journal
    const staged = this.staged.get(id)
    if (staged) return structuredClone(staged)
    const head = journal.head(id)
    return head && journal.read(head.rolloutId)
  }

  async readThread(id: string) {
    const stored = this.snapshot(id)
    if (!stored || !this.staged.has(id)) return stored
    return {
      ...stored,
      rollout: stored.rollout.filter(
        ({ item }) =>
          item.type !== "turn_started" &&
          item.type !== "turn_context" &&
          item.type !== "response_item",
      ),
    }
  }
  async readThreadVersions(id: string) {
    if (this.staged.has(id)) {
      const current = await this.readThread(id)
      return current ? [current] : []
    }
    return this.journal.versions(id)
  }
  async readThreadMetadata(id: string) {
    return (
      this.journal.head(id) ?? structuredClone(this.staged.get(id)?.metadata)
    )
  }
  async listThreadIds() {
    return this.journal.ids()
  }
  async listThreadMetadata() {
    const journal = this.journal
    return {
      durable: journal.heads(),
      staged: [...this.staged.values()].map((thread) =>
        structuredClone(thread.metadata),
      ),
    }
  }
  async readThreadSummary(id: string) {
    const stored = this.snapshot(id)
    return (
      stored && {
        ...stored.metadata,
        ...advanceThreadStatus({}, stored.rollout),
        seq: stored.rollout.at(-1)?.seq ?? 0,
      }
    )
  }
  async readProjectedThreadSummary(id: string) {
    const draft = this.staged.get(id)
    if (draft) {
      const metadata = await this.readThreadMetadata(id)
      return metadata && { ...metadata, seq: 0 }
    }
    return this.readThreadSummary(id)
  }
  async listThreadSummaries() {
    const journal = this.journal
    return journal
      .heads()
      .map((metadata) => {
        const stored = journal.read(metadata.rolloutId)
        return {
          ...stored.metadata,
          ...advanceThreadStatus({}, stored.rollout),
          seq: stored.rollout.length - 1,
        }
      })
      .sort(compareThreadSummaries)
  }
  async listThreads(input: ThreadStoreListInput = {}) {
    const summaries = (await this.listThreadSummaries()).filter(
      (t) =>
        (input.projectId === undefined || input.projectId === t.projectId) &&
        (input.workingDirectory === undefined ||
          input.workingDirectory === t.workingDirectory),
    )
    const start = startAfterThreadCursor(summaries, input.cursor)
    const threads = summaries.slice(start, start + (input.limit ?? 50))
    const last = threads.at(-1)
    return {
      threads,
      ...(last && start + threads.length < summaries.length
        ? { nextCursor: threadCursor(last) }
        : {}),
    }
  }

  #history<T>(
    id: string,
    read: (index: SqliteThreadHistoryProjection, stored: StoredThread) => T,
  ) {
    const stored = this.snapshot(id)
    if (!stored) return undefined
    const index = new SqliteThreadHistoryProjection(":memory:")
    try {
      index.rebuild(stored)
      return read(index, stored)
    } finally {
      index.close()
    }
  }
  async readDisplayWindow(id: string, before?: number, transcript?: boolean) {
    if (this.staged.has(id)) {
      const snapshot = this.snapshot(id)
      return (
        snapshot &&
        windowFromRecords(snapshot.metadata, snapshot.rollout, before, true)
      )
    }
    return this.#history(id, (index, stored) => ({
      ...index.readDisplayWindow(id, before, transcript),
      metadata: stored.metadata,
      endSeq: stored.rollout.length - 1,
      projectionReady: true,
    }))
  }
  async readDisplayActivity(
    id: string,
    rolloutId: string,
    turnId: string,
    page: number | { aroundItemId: string },
  ) {
    return this.#history(id, (index, stored) =>
      stored.metadata.rolloutId === rolloutId
        ? index.readDisplayActivity(id, turnId, page)
        : undefined,
    )
  }
  async readCompletedTurns(id: string, query: CompletedTurnsQuery) {
    this.assertOpen()
    const staged = this.staged.get(id)
    if (staged) {
      const { rolloutId } = staged.metadata
      return query.aroundTurnId !== undefined ||
        (query.rolloutId !== undefined && query.rolloutId !== rolloutId)
        ? undefined
        : { rolloutId, seq: 1, turns: [] }
    }
    return this.#history(id, (index) => index.readCompletedTurns(id, query))
  }
  async readThreadEvents(
    id: string,
    input: { after: number; through?: number; limit: number },
  ) {
    if (
      !Number.isSafeInteger(input.after) ||
      input.after < -1 ||
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      (input.through !== undefined &&
        (!Number.isSafeInteger(input.through) || input.through < input.after))
    )
      throw new Error("Invalid Thread event range.")
    const stored = this.snapshot(id)
    return stored && eventsFromRecords(stored, input)
  }
  async readInputAdmissions(id: string, requestIds: readonly string[]) {
    const stored = this.snapshot(id)
    const ids = new Set(requestIds)
    return (
      stored && {
        metadata: stored.metadata,
        endSeq: stored.rollout.length - 1,
        records: stored.rollout.flatMap((record) =>
          record.item.type === "response_item" &&
          ids.has(record.item.item.turnId)
            ? (displayRecord(record) ?? [])
            : [],
        ),
      }
    )
  }
  #search<T>(
    ids: readonly string[],
    query: (index: SqliteThreadSearchProjection) => T,
  ) {
    const journal = this.journal
    const index = new SqliteThreadSearchProjection(":memory:")
    try {
      for (const id of ids) {
        const metadata = journal.head(id)
        if (metadata) index.rebuild(journal.read(metadata.rolloutId))
      }
      return query(index)
    } finally {
      index.close()
    }
  }
  async searchThreads(input: ThreadStoreSearchInput) {
    return this.#search(input.threadIds ?? this.journal.ids(), (index) =>
      index.searchThreads(input),
    )
  }
  async searchThreadOccurrences(input: ThreadStoreOccurrenceSearchInput) {
    return this.#search([input.threadId], (index) =>
      index.searchThreadOccurrences(input),
    )
  }
  async readUsageSummary() {
    const index = new SqliteThreadUsageProjection(":memory:")
    try {
      for (const metadata of this.journal.heads()) {
        const versions = this.journal.versions(metadata.id)
        const records = new Map<string, StoredRolloutItem>()
        for (const version of versions.toReversed())
          for (const record of version.rollout)
            records.set(`${record.rolloutId}:${record.seq}`, record)
        index.rebuild({ metadata, rollout: [...records.values()] })
      }
      return index.readUsage()
    } finally {
      index.close()
    }
  }
}
