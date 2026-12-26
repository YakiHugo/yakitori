import { ensureRolloutAssetDirectory } from "./rollout-assets.ts"
import { existsSync } from "node:fs"
import { readdir, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { createYakitoriError, YakitoriErrorCode } from "../kernel/errors.ts"
import { isStorageKey } from "../kernel/ids.ts"
import {
  emptyVisualizationState,
  isVisualizationContent,
  type VisualizationAddress,
  type VisualizationDocument,
  type VisualizationState,
  type VisualizationUpdateResult,
} from "../protocol/visualization.ts"
import { SessionDatabase } from "./session-database.ts"
import { SqliteSessionProjections } from "./sqlite-session-projections.ts"
import { reclaimSqlitePages } from "../kernel/sqlite.ts"
import {
  isStoredRolloutItem,
  isThreadMetadata,
  requireThreadId,
} from "./rollout-schema.ts"
import type {
  HistoryPosition,
  RolloutItem,
  StoredRolloutItem,
  StoredThread,
  ThreadMetadata,
} from "./rollout.ts"
import {
  SqliteSessionJournal,
  sessionHeader,
} from "./sqlite-session-journal.ts"
import { SqliteThreadReads } from "./sqlite-thread-reads.ts"
import { forkBoundaryIndex, modelContextAt } from "./thread-history.ts"
import type {
  CreateForkInput,
  CreateThreadMetadata,
  PrepareForkInput,
  PreparedFork,
  PersistContext,
  RevertThreadInput,
  ThreadStore,
} from "./thread-store.ts"

// Bound synchronous maintenance to 1 MiB at the default 4 KiB page size.
const vacuumPageBudget = 256

// Match libuv's default filesystem worker pool. Each write can hold an open
// descriptor and a copy of a potentially large tool result while syncing it.
const maxConcurrentToolWrites = 4

export class SqliteThreadStore
  extends SqliteThreadReads
  implements ThreadStore
{
  readonly #db: DatabaseSync
  readonly #storage: SqliteSessionJournal
  readonly #releaseWriter: () => void
  readonly #owner?: SessionDatabase
  protected readonly indexes: SqliteSessionProjections
  readonly #files: string
  readonly #writers = new Map<string, { rolloutId: string; next: number }>()
  readonly #reservations = new Map<
    PreparedFork,
    { source: string; position?: HistoryPosition }
  >()
  readonly #ephemeral = new Map<string, () => void>()
  readonly #assetWrites = new Map<string, number>()
  readonly #toolWrites = new Map<string, Promise<void>>()
  #fileWork: Promise<void> = Promise.resolve()
  readonly #discarding = new Map<string, Promise<void>>()
  #initialized: Promise<void> | undefined
  #closing?: Promise<void>

  static async open(root: string): Promise<SqliteThreadStore> {
    const owner = await SessionDatabase.open(root)
    try {
      return new SqliteThreadStore(owner, true)
    } catch (error) {
      await owner.close()
      throw error
    }
  }
  static using(
    owner: SessionDatabase,
    onProjectionProgress?: (processed: number) => void,
  ) {
    return new SqliteThreadStore(owner, false, onProjectionProgress)
  }
  private constructor(
    owner: SessionDatabase,
    ownsConnection: boolean,
    onProjectionProgress?: (processed: number) => void,
  ) {
    super()
    if (ownsConnection) this.#owner = owner
    this.#db = owner.connection
    this.#storage = new SqliteSessionJournal(this.#db)
    this.#releaseWriter = owner.claimThreadWriter()
    try {
      this.indexes = this.#storage.transaction(() => {
        // UI choices survive projection rebuilds and follow a visible prefix
        // across a revert. A fork has a different session and starts clean.
        this.#db.exec(`CREATE TABLE IF NOT EXISTS visualization_states (
          thread_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          turn_id TEXT NOT NULL,
          visualization_id TEXT NOT NULL,
          revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}),
          content TEXT NOT NULL,
          PRIMARY KEY (thread_id, turn_id, visualization_id)
        ) STRICT`)
        return new SqliteSessionProjections(
          this.#db,
          this.#storage,
          onProjectionProgress,
        )
      })
      if (this.indexes.rebuilt) this.reclaimUnusedPages()
    } catch (error) {
      this.#releaseWriter()
      throw error
    }
    this.#files = join(owner.root, "files")
  }

  protected get journal() {
    this.assertOpen()
    return this.#storage
  }

  protected assertOpen() {
    if (this.#closing) throw new Error("Thread store is closed.")
  }

  #visualizationSource({
    sessionId,
    rolloutId,
    turnId,
    id,
  }: VisualizationAddress) {
    return this.journal.head(sessionId)?.rolloutId === rolloutId
      ? this.indexes.history.readVisualization(sessionId, turnId, id)
      : undefined
  }

  #visualizationState({
    sessionId,
    turnId,
    id,
  }: VisualizationAddress): VisualizationState {
    const row = this.#db
      .prepare(`SELECT revision, content FROM visualization_states
      WHERE thread_id=? AND turn_id=? AND visualization_id=?`)
      .get(sessionId, turnId, id)
    if (!row) return emptyVisualizationState
    const content: unknown = JSON.parse(String(row.content))
    if (!isVisualizationContent(content))
      throw new Error("Invalid stored visualization state.")
    return { revision: Number(row.revision), content }
  }

  async readVisualization(
    address: VisualizationAddress,
  ): Promise<VisualizationDocument | undefined> {
    const html = this.#visualizationSource(address)
    if (html === undefined) return undefined
    return { html, state: this.#visualizationState(address) }
  }

  async updateVisualization(
    input: VisualizationAddress & VisualizationState,
  ): Promise<VisualizationUpdateResult | undefined> {
    // BEGIN IMMEDIATE keeps the current rollout, receipt and revision check
    // in the same transaction as the write. No turn or journal event is added.
    return this.journal.transaction(() => {
      if (this.#visualizationSource(input) === undefined) return undefined
      const current = this.#visualizationState(input)
      if (current.revision !== input.revision)
        return { updated: false, state: current }
      if (!isVisualizationContent(input.content))
        throw new Error("Invalid visualization content.")
      const state = { revision: current.revision + 1, content: input.content }
      this.#db
        .prepare(`INSERT INTO visualization_states
        (thread_id,turn_id,visualization_id,revision,content) VALUES (?,?,?,?,?)
        ON CONFLICT(thread_id,turn_id,visualization_id) DO UPDATE SET
          revision=excluded.revision, content=excluded.content`)
        .run(
          input.sessionId,
          input.turnId,
          input.id,
          state.revision,
          JSON.stringify(state.content),
        )
      return { updated: true, state }
    })
  }

  close(): Promise<void> {
    this.#closing ??= this.#close()
    return this.#closing
  }

  async #close() {
    await this.#fileWork
    await Promise.all(this.#toolWrites.values())
    this.staged.clear()
    this.#writers.clear()
    this.#reservations.clear()
    try {
      await this.#collectFiles()
    } finally {
      this.#releaseWriter()
      await this.#owner?.close()
    }
  }

  #newMetadata(input: CreateThreadMetadata): ThreadMetadata {
    this.assertOpen()
    if (
      "rolloutId" in input ||
      "historyBase" in input ||
      "previousRolloutId" in input
    )
      throw new Error(
        "New threads cannot provide physical rollout or inherited history.",
      )
    const metadata = { ...structuredClone(input), rolloutId: input.id }
    if (!isThreadMetadata(metadata)) throw new Error("Invalid thread metadata.")
    if (
      this.staged.has(input.id) ||
      this.#discarding.has(input.id) ||
      this.#storage.hasSegment(input.id) ||
      this.#ephemeral.has(input.id) ||
      this.#assetWrites.has(input.id) ||
      existsSync(join(this.#files, input.id))
    )
      throw new Error(`Thread ${input.id} already exists.`)
    return metadata
  }

  async createThread(input: CreateThreadMetadata) {
    const metadata = this.#newMetadata(input)
    const stored = { metadata, rollout: [sessionHeader(metadata)] }
    if (metadata.parentThreadId === undefined)
      this.staged.set(metadata.id, stored)
    else this.#publish(stored)
    this.#writers.set(metadata.id, { rolloutId: metadata.rolloutId, next: 1 })
    return structuredClone(stored)
  }

  async resumeThread(id: string) {
    const metadata = this.journal.head(id)
    if (!metadata) return undefined
    if (this.#writers.has(id))
      throw new Error(`Thread ${id} already has a live writer.`)
    const stored = this.#storage.read(metadata.rolloutId)
    this.#writers.set(id, {
      rolloutId: metadata.rolloutId,
      next: stored.rollout.length,
    })
    return stored
  }

  #writer(id: string) {
    this.assertOpen()
    const writer = this.#writers.get(id)
    if (!writer) throw new Error(`Thread ${id} does not have a live writer.`)
    return writer
  }

  async appendItems(id: string, items: readonly RolloutItem[]) {
    const writer = this.#writer(id)
    const createdAt = new Date().toISOString()
    const records = structuredClone(items).map((item, index) => ({
      threadId: id,
      rolloutId: writer.rolloutId,
      seq: writer.next + index,
      createdAt,
      item,
    }))
    if (
      records.some(
        (r) => r.item.type === "session_meta" || !isStoredRolloutItem(r),
      )
    )
      throw new Error("Invalid rollout append.")
    const staged = this.staged.get(id)
    if (staged) {
      const next = { ...staged, rollout: [...staged.rollout, ...records] }
      if (
        items.some(
          (i) => i.type === "agent_message" || i.type === "agent_status",
        )
      )
        this.#publish(next)
      else this.staged.set(id, next)
    } else if (records.length)
      this.#storage.transaction(() => {
        this.#storage.append(records)
        const metadata = this.#storage.head(id)
        if (!metadata) throw new Error("Missing session head.")
        this.indexes.append(metadata, records)
      })
    writer.next += records.length
    return { throughSeq: writer.next, records: structuredClone(records) }
  }

  #publish(stored: StoredThread) {
    this.#storage.transaction(() => this.#writeStaged(stored))
    this.staged.delete(stored.metadata.id)
  }

  #writeStaged(stored: StoredThread) {
    this.#storage.createSegment(stored.metadata)
    this.#storage.append(stored.rollout.slice(1))
    this.indexes.replace(
      {
        metadata: this.#storage.head(stored.metadata.id) ?? stored.metadata,
        rollout: stored.rollout,
      },
      [],
    )
  }

  async persistThread(id: string, context: PersistContext) {
    this.assertOpen()
    const staged = this.staged.get(id)
    if (context === "standard") this.#writer(id)
    else if (staged) this.#publish(staged)
  }

  async flushThread(id: string) {
    // Every durable append has already committed under synchronous=FULL.
    this.#writer(id)
  }

  onDiscardStaged?: (id: string) => void
  isStaged(id: string) {
    return this.staged.has(id)
  }

  shutdownThread(id: string): Promise<void> {
    this.assertOpen()
    const pending = this.#discarding.get(id)
    if (pending) return pending
    this.#writers.delete(id)
    if (!this.staged.delete(id)) return Promise.resolve()
    this.onDiscardStaged?.(id)
    const cleanup = this.#queueFiles(() => this.#collectFiles()).finally(() =>
      this.#discarding.delete(id),
    )
    this.#discarding.set(id, cleanup)
    return cleanup
  }

  discardThread(id: string) {
    return this.shutdownThread(id)
  }

  async prepareFork(input: PrepareForkInput): Promise<PreparedFork> {
    const metadata = this.journal.head(input.sourceThreadId)
    let stored: StoredThread
    if (input.boundary.type === "completed_snapshot") {
      const { rolloutId } = input.boundary
      const draft = this.staged.get(input.sourceThreadId)
      if (draft?.metadata.rolloutId === rolloutId) stored = draft
      else if (
        this.#db
          .prepare(
            "SELECT 1 FROM session_versions WHERE thread_id=? AND segment_id=?",
          )
          .get(input.sourceThreadId, rolloutId)
      )
        stored = this.#storage.read(rolloutId)
      else
        throw createYakitoriError({
          code: YakitoriErrorCode.InvalidArgument,
          message:
            "The captured rollout does not belong to the source conversation.",
        })
    } else {
      if (!metadata) throw new Error("Fork source is not durable.")
      stored = this.#storage.read(metadata.rolloutId)
    }
    const prefix = forkPrefix(stored, input)
    const position = prefixPosition(prefix)
    const inheritedThroughSeq =
      input.boundary.type === "completed_snapshot"
        ? input.boundary.throughSeq
        : stored.metadata.inheritedThroughSeq
    const prepared = {
      reservationId: `fork_${crypto.randomUUID()}`,
      sourceThreadId: input.sourceThreadId,
      ...(position ? { historyPosition: { ...position } } : {}),
      // Reference-backed forks only need the segment position. Materialize the
      // model view if a caller actually requests it.
      get modelContext() {
        return modelContextAt(prefix, inheritedThroughSeq)
      },
    }
    this.#reservations.set(prepared, {
      source: input.sourceThreadId,
      ...(position ? { position } : {}),
    })
    return prepared
  }

  async createFork({ prepared, target }: CreateForkInput) {
    this.assertOpen()
    const reservation = this.#reservations.get(prepared)
    if (!reservation)
      throw new Error("Fork reservation is not live in this store.")
    const metadata = {
      ...this.#newMetadata(target),
      ...(target.inheritedThroughSeq === undefined
        ? {}
        : {
            inheritedThroughSeq: Math.min(
              target.inheritedThroughSeq,
              reservation.position?.endSeqExclusive ?? 0,
            ),
          }),
      ...(reservation.position ? { historyBase: reservation.position } : {}),
    }
    const result = this.#replaceWriter(
      metadata,
      metadata.placement === "side"
        ? this.staged.get(reservation.source)
        : undefined,
    )
    this.#reservations.delete(prepared)
    return result
  }

  async promoteSideThread(id: string) {
    this.assertOpen()
    if (this.#writers.has(id))
      throw new Error("Promotion requires a closed writer.")
    this.#storage.transaction(() => {
      const metadata = this.#storage.head(id)
      if (metadata?.placement !== "side")
        throw createYakitoriError({
          code: YakitoriErrorCode.InvalidState,
          message: "Only a side conversation can be promoted.",
        })
      this.#db
        .prepare(
          "UPDATE segments SET identity=json_remove(identity, '$.placement', '$.parentThreadId') WHERE id=?",
        )
        .run(metadata.rolloutId)
      const thread = this.#storage.read(metadata.rolloutId)
      this.indexes.replace(thread, this.#storage.versions(id))
    })
  }

  async releasePreparedFork(prepared: PreparedFork) {
    this.assertOpen()
    this.#reservations.delete(prepared)
  }

  async revertThread(input: RevertThreadInput) {
    const metadata = this.journal.head(input.threadId)
    if (this.#writers.has(input.threadId))
      throw new Error("Thread still has a live writer.")
    if (!metadata || metadata.rolloutId !== input.expectedRolloutId)
      throw new Error("Thread rollout changed before revert.")
    const prefix = forkPrefix(this.#storage.read(metadata.rolloutId), {
      sourceThreadId: input.threadId,
      boundary: { type: "before_turn", turnId: input.beforeTurnId },
    })
    const { historyBase: _old, ...identity } = metadata
    const position = prefixPosition(prefix)
    return this.#replaceWriter({
      ...identity,
      ...(identity.inheritedThroughSeq === undefined
        ? {}
        : {
            inheritedThroughSeq: Math.min(
              identity.inheritedThroughSeq,
              position?.endSeqExclusive ?? 0,
            ),
          }),
      rolloutId: `rollout_${crypto.randomUUID()}`,
      previousRolloutId: metadata.rolloutId,
      updatedAt: new Date().toISOString(),
      ...(position ? { historyBase: position } : {}),
    })
  }

  #replaceWriter(metadata: ThreadMetadata, publishParent?: StoredThread) {
    const thread = this.#storage.transaction(() => {
      if (publishParent) this.#writeStaged(publishParent)
      this.#storage.createSegment(metadata)
      const thread = this.#storage.read(metadata.rolloutId)
      this.indexes.replace(
        thread,
        metadata.previousRolloutId ? this.#storage.versions(metadata.id) : [],
      )
      return thread
    })
    if (publishParent) this.staged.delete(publishParent.metadata.id)
    this.#writers.set(metadata.id, {
      rolloutId: metadata.rolloutId,
      next: thread.rollout.length,
    })
    return {
      thread,
      ...(metadata.historyBase
        ? { historyEndSeqExclusive: metadata.historyBase.endSeqExclusive }
        : {}),
    }
  }

  async deleteThread(id: string) {
    this.assertOpen()
    if (this.staged.has(id)) return this.shutdownThread(id)
    if (this.#writers.has(id))
      throw new Error("Thread still has a live writer.")
    if ([...this.#reservations.values()].some((r) => r.source === id))
      throw new Error("Thread has an active fork reservation.")
    this.#storage.transaction(() => {
      this.#storage.delete(id)
      this.indexes.usage.delete(id)
    })
    try {
      this.reclaimUnusedPages()
    } finally {
      await this.#queueFiles(() => this.#collectFiles())
    }
  }

  reclaimUnusedPages(maxPages = vacuumPageBudget) {
    this.assertOpen()
    return reclaimSqlitePages(this.#db, maxPages)
  }

  retainEphemeralRolloutAssets(id: string) {
    this.assertOpen()
    requireThreadId(id)
    if (this.#ephemeral.has(id))
      throw new Error("Ephemeral rollout already has an owner.")
    const release = () => {
      if (this.#ephemeral.get(id) === release) this.#ephemeral.delete(id)
    }
    this.#ephemeral.set(id, release)
    return release
  }

  initialize() {
    this.assertOpen()
    this.#initialized ??= this.#queueFiles(() =>
      this.#collectFiles(true),
    ).catch((error: unknown) => {
      this.#initialized = undefined
      throw error
    })
    return this.#initialized
  }

  async withRolloutAssetMutation<T>(
    id: string,
    mutate: () => Promise<T>,
    toolDirectory?: string,
  ): Promise<T> {
    this.assertOpen()
    requireThreadId(id)
    if (
      !this.staged.has(id) &&
      !this.#ephemeral.has(id) &&
      !this.#storage.isCurrentSegment(id)
    )
      throw createYakitoriError({
        code: YakitoriErrorCode.NotFound,
        message: `Physical rollout ${id} is not owned by a Thread.`,
        details: { rolloutId: id },
      })
    // Pin the physical identity at admission, including while mkdir or an
    // earlier mutation is pending. A new thread cannot reuse it during deletion.
    this.#assetWrites.set(id, (this.#assetWrites.get(id) ?? 0) + 1)
    try {
      if (toolDirectory === undefined) {
        return await this.#queueFiles(async () => {
          await ensureRolloutAssetDirectory(dirname(this.#files), id)
          return mutate()
        })
      }
      // Serialize creation and sync of shared parents, then allow distinct
      // call directories to publish independently, even on case-folding disks.
      const key = join(id, toolDirectory).toLowerCase()
      const { writing } = await this.#scheduleFiles(async () => {
        await this.#toolWrites.get(key)
        if (this.#toolWrites.size >= maxConcurrentToolWrites)
          await Promise.race(this.#toolWrites.values())
        await ensureRolloutAssetDirectory(dirname(this.#files), id, true)
        const writing = mutate()
        const release = () => {
          this.#toolWrites.delete(key)
        }
        this.#toolWrites.set(key, writing.then(release, release))
        return { writing }
      })
      return await writing
    } finally {
      const remaining = Number(this.#assetWrites.get(id)) - 1
      if (remaining > 0) this.#assetWrites.set(id, remaining)
      else this.#assetWrites.delete(id)
    }
  }

  // Collection, deletion and attachment mutations still require exclusive access.
  #queueFiles<T>(work: () => Promise<T>) {
    return this.#scheduleFiles(async () => {
      await Promise.all(this.#toolWrites.values())
      return work()
    })
  }

  #scheduleFiles<T>(work: () => Promise<T>) {
    const result = this.#fileWork.then(work)
    this.#fileWork = result.then(
      () => {},
      () => {},
    )
    return result
  }

  async #collectFiles(cleanStaging = false) {
    if (!existsSync(this.#files)) return
    const external = this.#db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name='external_sessions'")
      .get()
      ? this.#db.prepare("SELECT 1 FROM external_sessions WHERE id=?")
      : undefined
    for (const entry of await readdir(this.#files, { withFileTypes: true })) {
      if (cleanStaging && entry.isDirectory() && isStorageKey(entry.name))
        await rm(join(this.#files, entry.name, "attachments", "staging"), {
          recursive: true,
          force: true,
        })
      if (
        entry.isDirectory() &&
        isStorageKey(entry.name) &&
        !this.staged.has(entry.name) &&
        !this.#ephemeral.has(entry.name) &&
        !this.#assetWrites.has(entry.name) &&
        !this.#storage.hasSegment(entry.name) &&
        !external?.get(entry.name)
      )
        await rm(join(this.#files, entry.name), {
          recursive: true,
          force: true,
        })
    }
  }
}

function forkPrefix(stored: StoredThread, input: PrepareForkInput) {
  const history = stored.rollout.slice(1)
  const boundary = forkBoundaryIndex(history, input)
  if (boundary < 0) {
    if (input.boundary.type === "completed_snapshot")
      throw createYakitoriError({
        code: YakitoriErrorCode.InvalidArgument,
        message: "The captured boundary is not a completed turn.",
      })
    throw new Error("Fork boundary was not found.")
  }
  return history.slice(0, boundary)
}

function prefixPosition(
  prefix: readonly StoredRolloutItem[],
): HistoryPosition | undefined {
  const last = prefix.at(-1)
  return last && { rolloutId: last.rolloutId, endSeqExclusive: last.seq + 1 }
}
