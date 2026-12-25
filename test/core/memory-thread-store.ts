import { compareRecentSessions } from "../../src/shared/session-order.ts"
import { DatabaseSync } from "node:sqlite"
import {
  emptyVisualizationState,
  type VisualizationAddress,
  type VisualizationDocument,
  type VisualizationState,
  type VisualizationUpdateResult,
} from "../../src/protocol/visualization.ts"
import { SessionSidebarStore } from "../../src/server/session-sidebar-store.ts"
import {
  modelContextAt,
  publishedVisualization,
} from "../../src/core/thread-history.ts"
import {
  displayRecord,
  selectDisplayWindow,
} from "../../src/core/display-window.ts"
import type {
  RolloutItem,
  StoredRolloutItem,
  StoredThread,
  ThreadSummary,
} from "../../src/core/rollout.ts"
import {
  initializeSessionJournal,
  SqliteSessionJournal,
} from "../../src/core/sqlite-session-journal.ts"
import { SqliteThreadHistoryProjection } from "../../src/core/sqlite-thread-history-projection.ts"
import { SqliteThreadSearchProjection } from "../../src/core/sqlite-thread-search-projection.ts"
import { SqliteThreadUsageProjection } from "../../src/core/sqlite-thread-usage-projection.ts"
import {
  startAfterThreadCursor,
  threadCursor,
} from "../../src/core/thread-search.ts"
import { advanceThreadStatus } from "../../src/core/thread-status.ts"
import type {
  CompletedTurnsQuery,
  CreateForkInput,
  CreateThreadMetadata,
  PersistContext,
  PreparedFork,
  PrepareForkInput,
  RevertThreadInput,
  RevertThreadResult,
  ThreadInputAdmissionsRead,
  ThreadStore,
  ThreadStoreListInput,
  ThreadStoreOccurrenceSearchInput,
  ThreadStoreSearchInput,
} from "../../src/core/thread-store.ts"

type Writer = {
  readonly pending: RolloutItem[]
  readonly rolloutId: string
  tail: Promise<void>
  nextSeq: number
}

export class MemoryThreadStore implements ThreadStore {
  async close(): Promise<void> {}
  readonly sidebar = new SessionSidebarStore(this)
  async listThreadMetadata() {
    return {
      durable: [...this.#threads.values()].map((e) => e.metadata),
      staged: [],
    }
  }
  async listSideThreadSummaries(parents: readonly string[]) {
    return (await this.listThreadSummaries()).filter(
      (t) =>
        t.placement === "side" &&
        t.parentThreadId !== undefined &&
        parents.includes(t.parentThreadId),
    )
  }
  async listThreadSummaries() {
    return (await this.listThreads({ limit: Number.MAX_SAFE_INTEGER })).threads
  }
  readonly #threads = new Map<string, StoredThread>()
  readonly #visualizations = new Map<string, Map<string, VisualizationState>>()
  readonly #versions = new Map<string, StoredThread>()
  readonly #writers = new Map<string, Writer>()
  readonly #forks = new Map<
    string,
    {
      readonly sourceThreadId: string
      readonly prefix: readonly StoredRolloutItem[]
    }
  >()
  failNextAppend = false
  failNextFlush = false
  failNextShutdown = false
  failNextCreateFork = false
  failNextDeleteThreadId: string | undefined
  flushBarrier: Promise<void> | undefined
  flushStarted: (() => void) | undefined
  resumeBarrier: Promise<void> | undefined
  prepareForkStarted: (() => void) | undefined
  createForkBarrier: Promise<void> | undefined

  async readThreadMetadata(threadId: string) {
    const metadata = this.#threads.get(threadId)?.metadata
    return metadata === undefined ? undefined : structuredClone(metadata)
  }

  async createThread(metadata: CreateThreadMetadata): Promise<StoredThread> {
    if ("previousRolloutId" in metadata) {
      throw new Error("New Threads cannot provide previous versions.")
    }
    if (this.#threads.has(metadata.id))
      throw new Error("Thread already exists.")
    const storedMetadata = {
      ...structuredClone(metadata),
      rolloutId: metadata.id,
    }
    const thread: StoredThread = {
      metadata: storedMetadata,
      rollout: [
        record(metadata.id, metadata.id, 0, {
          type: "session_meta",
          metadata: storedMetadata,
        }),
      ],
    }
    this.#threads.set(metadata.id, thread)
    this.#writers.set(metadata.id, {
      pending: [],
      rolloutId: metadata.id,
      tail: Promise.resolve(),
      nextSeq: 1,
    })
    return structuredClone(thread)
  }

  async resumeThread(threadId: string): Promise<StoredThread | undefined> {
    await this.resumeBarrier
    if (this.#writers.has(threadId))
      throw new Error(`Thread ${threadId} already has a live writer.`)
    const thread = this.#threads.get(threadId)
    if (thread === undefined) return undefined
    const last = thread.rollout.at(-1)
    this.#writers.set(threadId, {
      pending: [],
      rolloutId: thread.metadata.rolloutId,
      tail: Promise.resolve(),
      nextSeq: last === undefined ? 1 : last.seq + 1,
    })
    return structuredClone(thread)
  }

  appendItems(
    threadId: string,
    items: readonly RolloutItem[],
  ): Promise<import("../../src/core/thread-store.ts").RolloutAppend> {
    const writer = this.#requireWriter(threadId)
    const pending = structuredClone([...items])
    return this.#enqueue(writer, async () => {
      writer.pending.push(...pending)
      await this.#drain(threadId, writer, "append")
      return {
        throughSeq: writer.nextSeq,
        records:
          pending.length === 0
            ? []
            : structuredClone(
                this.#requireThread(threadId).rollout.slice(-pending.length),
              ),
      }
    })
  }

  persistThread(threadId: string, _context: PersistContext): Promise<void> {
    const writer = this.#requireWriter(threadId)
    return this.#enqueue(writer, () => this.#drain(threadId, writer, "flush"))
  }

  flushThread(threadId: string): Promise<void> {
    const writer = this.#requireWriter(threadId)
    return this.#enqueue(writer, () => this.#drain(threadId, writer, "flush"))
  }

  async shutdownThread(threadId: string): Promise<void> {
    const writer = this.#requireWriter(threadId)
    await this.#enqueue(writer, () => this.#drain(threadId, writer, "shutdown"))
    this.#writers.delete(threadId)
  }

  async discardThread(threadId: string): Promise<void> {
    this.#writers.delete(threadId)
  }

  reidentifyRollout(threadId: string, rolloutId: string): void {
    if (this.#writers.has(threadId)) {
      throw new Error("Thread writer must be shut down before reidentifying.")
    }
    const source = this.#requireThread(threadId)
    const metadata = { ...source.metadata, rolloutId }
    this.#threads.set(threadId, {
      metadata,
      rollout: source.rollout.map((record) => ({
        ...record,
        rolloutId,
        item:
          record.item.type === "session_meta"
            ? { type: "session_meta", metadata }
            : record.item,
      })),
    })
  }

  async prepareFork(input: PrepareForkInput): Promise<PreparedFork> {
    this.prepareForkStarted?.()
    let source = this.#requireThread(input.sourceThreadId)
    if (
      input.boundary.type === "completed_snapshot" &&
      source.metadata.rolloutId !== input.boundary.rolloutId
    ) {
      const version = this.#versions.get(input.boundary.rolloutId)
      if (version?.metadata.id !== input.sourceThreadId)
        throw new Error("Invalid captured rollout.")
      source = version
    }
    const boundary = forkBoundaryIndex(source, input)
    if (boundary === -1) throw new Error("Fork boundary was not found.")
    const reservationId = `fork_${globalThis.crypto.randomUUID()}`
    const prefix = structuredClone(source.rollout.slice(1, boundary))
    const last = prefix.at(-1)
    this.#forks.set(reservationId, {
      sourceThreadId: input.sourceThreadId,
      prefix,
    })
    return {
      reservationId,
      sourceThreadId: input.sourceThreadId,
      ...(last === undefined
        ? {}
        : {
            historyPosition: {
              rolloutId: last.rolloutId,
              endSeqExclusive: last.seq + 1,
            },
          }),
      modelContext: modelContextAt(
        prefix,
        input.boundary.type === "completed_snapshot"
          ? input.boundary.throughSeq
          : source.metadata.inheritedThroughSeq,
      ),
    }
  }

  async createFork(input: CreateForkInput) {
    await this.createForkBarrier
    if (this.failNextCreateFork) {
      this.failNextCreateFork = false
      throw new Error("create fork failed")
    }
    const reservation = this.#forks.get(input.prepared.reservationId)
    if (reservation === undefined)
      throw new Error("Fork reservation was not found.")
    const inherited = structuredClone(reservation.prefix)
    const target = structuredClone(input.target)
    if (
      "rolloutId" in target ||
      "historyBase" in target ||
      "previousRolloutId" in target
    ) {
      throw new Error(
        "Fork targets cannot provide physical rollout or inherited history.",
      )
    }
    const metadata = {
      ...target,
      ...(target.inheritedThroughSeq === undefined
        ? {}
        : {
            inheritedThroughSeq: Math.min(
              target.inheritedThroughSeq,
              input.prepared.historyPosition?.endSeqExclusive ?? 0,
            ),
          }),
      rolloutId: input.target.id,
      ...(input.prepared.historyPosition === undefined
        ? {}
        : { historyBase: input.prepared.historyPosition }),
    }
    const thread: StoredThread = {
      metadata,
      rollout: [
        record(input.target.id, input.target.id, 0, {
          type: "session_meta",
          metadata,
        }),
        ...inherited,
      ],
    }
    this.#threads.set(input.target.id, thread)
    this.#writers.set(input.target.id, {
      pending: [],
      rolloutId: input.target.id,
      tail: Promise.resolve(),
      nextSeq: input.prepared.historyPosition?.endSeqExclusive ?? 1,
    })
    this.#forks.delete(input.prepared.reservationId)
    return {
      thread: structuredClone(thread),
      ...(input.prepared.historyPosition === undefined
        ? {}
        : {
            historyEndSeqExclusive:
              input.prepared.historyPosition.endSeqExclusive,
          }),
    }
  }

  async promoteSideThread(threadId: string) {
    if (this.#writers.has(threadId))
      throw new Error("Promotion requires a closed writer.")
    const thread = this.#requireThread(threadId)
    if (thread.metadata.placement !== "side")
      throw new Error("Only a side conversation can be promoted.")
    const {
      placement: _placement,
      parentThreadId: _parent,
      ...metadata
    } = thread.metadata
    this.#threads.set(threadId, {
      metadata,
      rollout: [
        record(threadId, metadata.rolloutId, 0, {
          type: "session_meta",
          metadata,
        }),
        ...thread.rollout.slice(1),
      ],
    })
  }

  async releasePreparedFork(prepared: PreparedFork): Promise<void> {
    const reservation = this.#forks.get(prepared.reservationId)
    if (reservation?.sourceThreadId === prepared.sourceThreadId) {
      this.#forks.delete(prepared.reservationId)
    }
  }

  async revertThread(input: RevertThreadInput): Promise<RevertThreadResult> {
    if (this.#writers.has(input.threadId)) {
      throw new Error(`Thread ${input.threadId} still has a live writer.`)
    }
    const source = this.#requireThread(input.threadId)
    if (source.metadata.rolloutId !== input.expectedRolloutId) {
      throw new Error(`Thread ${input.threadId} rollout changed before revert.`)
    }
    const prepared = await this.prepareFork({
      sourceThreadId: input.threadId,
      boundary: { type: "before_turn", turnId: input.beforeTurnId },
    })
    try {
      await this.createForkBarrier
      if (this.failNextCreateFork) {
        this.failNextCreateFork = false
        throw new Error("create fork failed")
      }
      if (this.#writers.has(input.threadId)) {
        throw new Error(`Thread ${input.threadId} still has a live writer.`)
      }
      const current = this.#requireThread(input.threadId)
      if (current.metadata.rolloutId !== input.expectedRolloutId) {
        throw new Error(
          `Thread ${input.threadId} rollout changed before revert.`,
        )
      }
      const reservation = this.#forks.get(prepared.reservationId)
      if (reservation === undefined)
        throw new Error("Fork reservation was not found.")
      const { historyBase: _historyBase, ...identity } = current.metadata
      const metadata = {
        ...identity,
        ...(identity.inheritedThroughSeq === undefined
          ? {}
          : {
              inheritedThroughSeq: Math.min(
                identity.inheritedThroughSeq,
                prepared.historyPosition?.endSeqExclusive ?? 0,
              ),
            }),
        rolloutId: `rollout_${globalThis.crypto.randomUUID()}`,
        previousRolloutId: current.metadata.rolloutId,
        updatedAt: new Date().toISOString(),
        ...(prepared.historyPosition === undefined
          ? {}
          : { historyBase: prepared.historyPosition }),
      }
      const thread: StoredThread = {
        metadata,
        rollout: [
          record(input.threadId, metadata.rolloutId, 0, {
            type: "session_meta",
            metadata,
          }),
          ...structuredClone(reservation.prefix),
        ],
      }
      this.#versions.set(current.metadata.rolloutId, structuredClone(current))
      this.#threads.set(input.threadId, thread)
      this.#writers.set(input.threadId, {
        pending: [],
        rolloutId: metadata.rolloutId,
        tail: Promise.resolve(),
        nextSeq: prepared.historyPosition?.endSeqExclusive ?? 1,
      })
      return {
        thread: structuredClone(thread),
        ...(prepared.historyPosition === undefined
          ? {}
          : {
              historyEndSeqExclusive: prepared.historyPosition.endSeqExclusive,
            }),
      }
    } finally {
      await this.releasePreparedFork(prepared)
    }
  }

  async readThread(threadId: string): Promise<StoredThread | undefined> {
    const thread = this.#threads.get(threadId)
    return thread === undefined ? undefined : structuredClone(thread)
  }

  async readThreadVersions(threadId: string): Promise<readonly StoredThread[]> {
    const current = this.#threads.get(threadId)
    if (current === undefined) return []
    const versions = [current]
    const seen = new Set([current.metadata.rolloutId])
    let rolloutId = current.metadata.previousRolloutId
    while (rolloutId !== undefined) {
      if (seen.has(rolloutId))
        throw new Error("Thread versions contain a cycle.")
      seen.add(rolloutId)
      const version = this.#versions.get(rolloutId)
      if (version?.metadata.id !== threadId) {
        throw new Error("Thread version belongs to a different Thread.")
      }
      versions.push(version)
      rolloutId = version.metadata.previousRolloutId
    }
    return structuredClone(versions)
  }

  readProjectedThreadSummary(threadId: string) {
    return this.readThreadSummary(threadId)
  }

  async readThreadSummary(
    threadId: string,
  ): Promise<ThreadSummary | undefined> {
    const thread = this.#threads.get(threadId)
    return thread === undefined
      ? undefined
      : {
          ...thread.metadata,
          ...advanceThreadStatus(
            {},
            thread.metadata.placement === "side"
              ? thread.rollout.filter((r) => r.threadId === thread.metadata.id)
              : thread.rollout,
          ),
          seq: Math.max(0, thread.rollout.length - 1),
        }
  }

  async readDisplayWindow(threadId: string, beforeSeqExclusive?: number) {
    const thread = this.#threads.get(threadId)
    if (thread === undefined) return undefined
    const window = selectDisplayWindow(
      thread.rollout.flatMap((record) => displayRecord(record) ?? []),
      beforeSeqExclusive,
    )
    return {
      metadata: structuredClone(thread.metadata),
      records: window.records,
      lookbehind: window.lookbehind,
      hasEarlier: window.hasEarlier,
      endSeq: thread.rollout.at(-1)?.seq ?? 0,
    }
  }

  async readDisplayActivity() {
    return undefined
  }

  #visualization({
    sessionId,
    rolloutId,
    turnId,
    id,
  }: VisualizationAddress): VisualizationDocument | undefined {
    const stored = this.#threads.get(sessionId)
    if (stored?.metadata.rolloutId !== rolloutId) return undefined
    const terminal = stored.rollout.findLast(
      ({ item }) => item.type === "turn_completed" && item.turnId === turnId,
    )
    const html = publishedVisualization(
      terminal,
      id,
      (itemId, before) =>
        stored.rollout.findLast(
          ({ item, seq }) =>
            seq < before &&
            item.type === "item_completed" &&
            item.turnId === turnId &&
            item.item.itemId === itemId,
        )?.item,
    )
    if (html === undefined) return undefined
    const state =
      this.#visualizations.get(sessionId)?.get(JSON.stringify([turnId, id])) ??
      emptyVisualizationState
    return { html, state: structuredClone(state) }
  }

  async readVisualization(address: VisualizationAddress) {
    return this.#visualization(address)
  }

  async updateVisualization(
    input: VisualizationAddress & VisualizationState,
  ): Promise<VisualizationUpdateResult | undefined> {
    const document = this.#visualization(input)
    if (!document) return undefined
    if (document.state.revision !== input.revision)
      return { updated: false, state: document.state }
    const states =
      this.#visualizations.get(input.sessionId) ??
      new Map<string, VisualizationState>()
    const state = { revision: input.revision + 1, content: input.content }
    states.set(JSON.stringify([input.turnId, input.id]), structuredClone(state))
    this.#visualizations.set(input.sessionId, states)
    return { updated: true, state }
  }

  async readInputAdmissions(
    threadId: string,
    requestIds: readonly string[],
  ): Promise<ThreadInputAdmissionsRead | undefined> {
    const thread = this.#threads.get(threadId)
    if (thread === undefined) return undefined
    const ids = new Set(requestIds)
    return structuredClone({
      metadata: thread.metadata,
      records: thread.rollout.filter(
        (record) =>
          record.threadId === threadId &&
          record.item.type === "response_item" &&
          ids.has(record.item.item.turnId) &&
          displayRecord(record) !== undefined,
      ),
      endSeq: thread.rollout.at(-1)?.seq ?? 0,
    })
  }

  async listThreadIds(): Promise<readonly string[]> {
    return [...this.#threads.keys()].sort()
  }

  async listThreads(input: ThreadStoreListInput = {}) {
    const limit = input.limit ?? 50
    const summaries: ThreadSummary[] = [...this.#threads.values()]
      .filter(
        (thread) =>
          (input.workingDirectory === undefined ||
            thread.metadata.workingDirectory === input.workingDirectory) &&
          (input.projectId === undefined ||
            thread.metadata.projectId === input.projectId),
      )
      .map((thread) => ({
        ...thread.metadata,
        ...advanceThreadStatus(
          {},
          thread.metadata.placement === "side"
            ? thread.rollout.filter((r) => r.threadId === thread.metadata.id)
            : thread.rollout,
        ),
        seq: thread.rollout.length,
      }))
      .sort(compareRecentSessions)
    const threads = summaries
    const start = startAfterThreadCursor(threads, input.cursor)
    const page = threads.slice(start, start + limit)
    const last = page.at(-1)
    return {
      threads: structuredClone(page),
      ...(last !== undefined && start + limit < threads.length
        ? {
            nextCursor: threadCursor(last),
          }
        : {}),
    }
  }

  async searchThreads(input: ThreadStoreSearchInput) {
    using db = new DatabaseSync(":memory:")
    return this.#searchProjection(db).searchThreads(input)
  }
  async searchThreadOccurrences(input: ThreadStoreOccurrenceSearchInput) {
    using db = new DatabaseSync(":memory:")
    return this.#searchProjection(db).searchThreadOccurrences(input)
  }
  async readCompletedTurns(threadId: string, query: CompletedTurnsQuery) {
    const stored = this.#threads.get(threadId)
    if (stored === undefined) return undefined
    using db = new DatabaseSync(":memory:")
    initializeSessionJournal(db)
    db.exec(
      "CREATE TABLE projection_threads(thread_id TEXT PRIMARY KEY, metadata_json TEXT, status_json TEXT, title TEXT, updated_at TEXT, seq INTEGER)",
    )
    const { metadata, rollout } = stored
    const insertSegment = db.prepare(
      "INSERT OR IGNORE INTO segments VALUES (?, ?, NULL, NULL)",
    )
    const events = rollout.filter((entry) => entry.seq > 0)
    for (const entry of events) {
      insertSegment.run(entry.rolloutId, JSON.stringify({ id: entry.threadId }))
    }
    new SqliteSessionJournal(db).append(events)
    db.prepare("INSERT INTO projection_threads VALUES(?,?,?,?,?,?)").run(
      metadata.id,
      JSON.stringify(metadata),
      JSON.stringify(advanceThreadStatus({}, rollout)),
      metadata.title ?? "",
      metadata.updatedAt,
      rollout.length - 1,
    )
    const history = new SqliteThreadHistoryProjection(db)
    history.applyEntries(metadata.id, rollout, {})
    return history.readCompletedTurns(threadId, query)
  }
  #searchProjection(db: DatabaseSync) {
    db.exec(
      "CREATE TABLE projection_threads(thread_id TEXT PRIMARY KEY, metadata_json TEXT,status_json TEXT,title TEXT,updated_at TEXT,seq INTEGER)",
    )
    const index = new SqliteThreadSearchProjection(db)
    for (const { metadata, rollout } of this.#threads.values()) {
      db.prepare("INSERT INTO projection_threads VALUES(?,?,?,?,?,?)").run(
        metadata.id,
        JSON.stringify(metadata),
        JSON.stringify(advanceThreadStatus({}, rollout)),
        metadata.title ?? "",
        metadata.updatedAt,
        rollout.length - 1,
      )
      index.applyEntries(metadata.id, rollout, {})
    }
    return index
  }
  async readRawUsageRecords() {
    using db = new DatabaseSync(":memory:")
    const projection = new SqliteThreadUsageProjection(db)
    for (const stored of this.#threads.values()) {
      const records = new Map<string, StoredRolloutItem>()
      const versions = await this.readThreadVersions(stored.metadata.id)
      for (const version of versions.toReversed()) {
        for (const record of version.rollout) {
          records.set(`${record.rolloutId}:${record.seq}`, record)
        }
      }
      projection.rebuild({ ...stored, rollout: [...records.values()] })
    }
    return projection.readRawUsageRecords()
  }

  async deleteThread(threadId: string): Promise<void> {
    if (this.failNextDeleteThreadId === threadId) {
      this.failNextDeleteThreadId = undefined
      throw new Error("thread delete failed")
    }
    if (
      [...this.#forks.values()].some(
        (reservation) => reservation.sourceThreadId === threadId,
      )
    ) {
      throw new Error("Thread has an active fork reservation.")
    }
    await this.sidebar.delete(threadId, async () => {
      this.#writers.delete(threadId)
      this.#threads.delete(threadId)
      this.#visualizations.delete(threadId)
      for (const [rolloutId, version] of this.#versions) {
        if (version.metadata.id === threadId) this.#versions.delete(rolloutId)
      }
    })
  }

  #enqueue<T>(writer: Writer, operation: () => Promise<T>): Promise<T> {
    const result = writer.tail.then(operation)
    writer.tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  async #drain(
    threadId: string,
    writer: Writer,
    operation: "append" | "flush" | "shutdown",
  ): Promise<void> {
    if (operation === "flush") {
      this.flushStarted?.()
      await this.flushBarrier
    }
    if (operation === "append" && this.failNextAppend) {
      this.failNextAppend = false
      throw new Error("append failed")
    }
    if (operation === "flush" && this.failNextFlush) {
      this.failNextFlush = false
      throw new Error("flush failed")
    }
    if (operation === "shutdown" && this.failNextShutdown) {
      this.failNextShutdown = false
      throw new Error("shutdown failed")
    }
    if (writer.pending.length === 0) return
    const thread = this.#requireThread(threadId)
    const pending = writer.pending.splice(0)
    const rollout = [...thread.rollout]
    for (const item of pending) {
      rollout.push(record(threadId, writer.rolloutId, writer.nextSeq, item))
      writer.nextSeq += 1
    }
    this.#threads.set(threadId, {
      metadata: {
        ...thread.metadata,
        updatedAt: new Date().toISOString(),
      },
      rollout,
    })
  }

  #requireWriter(threadId: string): Writer {
    const writer = this.#writers.get(threadId)
    if (writer === undefined) throw new Error("Thread writer is not live.")
    return writer
  }

  #requireThread(threadId: string): StoredThread {
    const thread = this.#threads.get(threadId)
    if (thread === undefined) throw new Error("Thread was not found.")
    return thread
  }
}

function forkBoundaryIndex(
  source: StoredThread,
  input: PrepareForkInput,
): number {
  if (input.boundary.type === "latest") return source.rollout.length
  if (input.boundary.type === "completed_snapshot") {
    const { throughSeq } = input.boundary
    if (throughSeq === 0) return 1
    const item = source.rollout[throughSeq - 1]?.item
    return item?.type === "turn_completed" && item.outcome === "completed"
      ? throughSeq
      : -1
  }
  const turnId = input.boundary.turnId
  if (input.boundary.type === "before_turn") {
    return source.rollout.findIndex(
      (entry) =>
        entry.item.type === "turn_started" && entry.item.turnId === turnId,
    )
  }
  const terminal = findLastIndex(
    source.rollout,
    (entry) =>
      entry.item.type === "turn_completed" && entry.item.turnId === turnId,
  )
  return terminal === -1 ? -1 : terminal + 1
}

function record(
  threadId: string,
  rolloutId: string,
  seq: number,
  item: RolloutItem,
): StoredRolloutItem {
  return {
    threadId,
    rolloutId,
    seq,
    createdAt: new Date().toISOString(),
    item: structuredClone(item),
  }
}

function findLastIndex<T>(
  values: readonly T[],
  predicate: (value: T) => boolean,
): number {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index]
    if (value !== undefined && predicate(value)) return index
  }
  return -1
}
