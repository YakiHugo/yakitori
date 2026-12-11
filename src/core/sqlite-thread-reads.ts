import { displayRecord } from "./display-window.ts"
import type { StoredThread } from "./rollout.ts"
import type { HistoryLocation } from "../protocol/application.ts"
import { advanceThreadModelRouting } from "./thread-model-routing.ts"
import type { SqliteSessionProjections } from "./sqlite-session-projections.ts"
import {
  sessionHeader,
  type SqliteSessionJournal,
} from "./sqlite-session-journal.ts"
import { eventsFromRecords, windowFromRecords } from "./thread-history.ts"
import { startAfterThreadCursor, threadCursor } from "./thread-search.ts"
import { advanceThreadStatus } from "./thread-status.ts"
import type {
  CompletedTurnsQuery,
  ThreadStoreListInput,
  ThreadStoreOccurrenceSearchInput,
  ThreadStoreSearchInput,
} from "./thread-store.ts"

export abstract class SqliteThreadReads {
  protected abstract readonly indexes: SqliteSessionProjections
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
    return this.metadataSnapshot()
  }
  metadataSnapshot() {
    const journal = this.journal
    return {
      durable: journal.heads(),
      staged: [...this.staged.values()].map((thread) =>
        structuredClone(thread.metadata),
      ),
    }
  }
  async readThreadSummary(id: string) {
    this.assertOpen()
    const stored = this.staged.get(id)
    if (!stored) return this.indexes.history.readSummary(id)
    return {
      ...stored.metadata,
      ...advanceThreadStatus({}, stored.rollout),
      seq: stored.rollout.at(-1)?.seq ?? 0,
    }
  }
  async readProjectedThreadSummary(id: string) {
    const draft = this.staged.get(id)
    if (draft) {
      const metadata = await this.readThreadMetadata(id)
      return metadata && { ...metadata, seq: 0 }
    }
    return this.readThreadSummary(id)
  }
  async listSideThreadSummaries(parentThreadIds: readonly string[]) {
    this.assertOpen()
    return this.indexes.sideSummaries(parentThreadIds)
  }
  async listThreadSummaries() {
    this.assertOpen()
    return this.indexes.summaries()
  }
  async readModelRouting(id: string) {
    this.assertOpen()
    const staged = this.staged.get(id)
    return staged
      ? advanceThreadModelRouting({}, staged.rollout)
      : this.journal.head(id) &&
          (this.indexes.history.readModelRouting(id) ?? {})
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

  async readTranscriptItem(
    id: string,
    itemId: string,
    snapshot?: { rolloutId: string; through: number },
  ) {
    const metadata = this.journal.head(id)
    if (!metadata || (snapshot && snapshot.rolloutId !== metadata.rolloutId))
      return undefined
    const found = this.indexes.history.findTranscriptItem(
      id,
      itemId,
      snapshot?.through,
    )
    if (!found) return undefined
    const { location, itemCount, anchor } = found
    const record = this.journal.transcriptRecord(
      location.rolloutId,
      location.seq,
    )
    if (
      (record.item.type !== "response_item" &&
        record.item.type !== "agent_message") ||
      record.item.item.id !== itemId
    )
      throw new Error("Indexed transcript item does not match its record.")
    return { metadata, record, itemCount, anchor }
  }
  async readDisplayLocation(
    id: string,
    location: HistoryLocation,
    page: { before?: number; after?: number },
  ) {
    const metadata = this.journal.head(id)
    if (metadata?.rolloutId !== location.rolloutId) return undefined
    const window = this.indexes.history.readDisplayLocation(id, location, page)
    return window && { ...window, metadata }
  }
  async readDisplayWindow(id: string, before?: number, transcript?: boolean) {
    if (this.staged.has(id)) {
      const snapshot = this.snapshot(id)
      return (
        snapshot &&
        windowFromRecords(snapshot.metadata, snapshot.rollout, before, true)
      )
    }
    const metadata = this.journal.head(id)
    if (!metadata) return undefined
    const summary = this.indexes.history.readSummary(id)
    return (
      summary && {
        ...this.indexes.history.readDisplayWindow(id, before, transcript),
        metadata,
        endSeq: summary.seq,
      }
    )
  }
  async readDisplayActivity(
    id: string,
    rolloutId: string,
    turnId: string,
    page: number | { aroundItemId: string },
  ) {
    return this.journal.head(id)?.rolloutId === rolloutId
      ? this.indexes.history.readDisplayActivity(id, turnId, page)
      : undefined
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
    return this.indexes.history.readCompletedTurns(id, query)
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
    this.assertOpen()
    const staged = this.staged.get(id)
    if (staged) return eventsFromRecords(staged, input)
    const metadata = this.journal.head(id)
    if (!metadata) return undefined
    const endSeq = this.indexes.history.readSummary(id)?.seq ?? 0
    const through = Math.max(
      input.after,
      Math.min(input.through ?? endSeq, endSeq),
    )
    const page = this.indexes.history.readThreadEvents(id, {
      ...input,
      through,
    })
    return input.after < 0 && through >= 0
      ? eventsFromRecords(
          { metadata, rollout: [sessionHeader(metadata), ...page.records] },
          input,
          endSeq,
          page.hasMore,
        )
      : { ...page, metadata, endSeq }
  }
  async readInputAdmissions(id: string, requestIds: readonly string[]) {
    const metadata = this.journal.head(id)
    if (metadata)
      return {
        metadata,
        endSeq: this.indexes.history.readSummary(id)?.seq ?? 0,
        records: this.indexes.history.readInputAdmissions(id, requestIds),
      }
    const stored = this.snapshot(id)
    const ids = new Set(requestIds)
    return (
      stored && {
        metadata: stored.metadata,
        endSeq: stored.rollout.length - 1,
        records: stored.rollout.flatMap((record) =>
          record.threadId === id &&
          record.item.type === "response_item" &&
          ids.has(record.item.item.turnId)
            ? (displayRecord(record) ?? [])
            : [],
        ),
      }
    )
  }
  async searchThreads(input: ThreadStoreSearchInput) {
    this.assertOpen()
    const unavailableThreadCount = this.indexes.unavailableCount(
      input.threadIds,
    )
    return {
      ...this.indexes.search.searchThreads(input),
      ...(unavailableThreadCount ? { unavailableThreadCount } : {}),
    }
  }
  async searchThreadOccurrences(input: ThreadStoreOccurrenceSearchInput) {
    this.assertOpen()
    return this.indexes.search.searchThreadOccurrences(input)
  }
  async readRawUsageRecords() {
    this.assertOpen()
    const unavailableThreads = this.indexes.unavailableCount()
    return {
      ...this.indexes.usage.readRawUsageRecords(),
      ...(unavailableThreads ? { unavailableThreads } : {}),
    }
  }
}
