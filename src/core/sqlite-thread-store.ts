import { existsSync } from "node:fs"
import { mkdir, readdir, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { createYakitoriError, YakitoriErrorCode } from "../kernel/errors.ts"
import { isStorageKey } from "../kernel/ids.ts"
import { acquireRuntimeLock, type RuntimeLock } from "../kernel/runtime-lock.ts"
import { openSqliteDatabase, reclaimSqlitePages } from "../kernel/sqlite.ts"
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

export class SqliteThreadStore
  extends SqliteThreadReads
  implements ThreadStore
{
  readonly assetLayout = "standalone"
  readonly #db: DatabaseSync
  readonly #storage: SqliteSessionJournal
  readonly #lock: RuntimeLock
  readonly #files: string
  readonly #writers = new Map<string, { rolloutId: string; next: number }>()
  readonly #reservations = new Map<
    PreparedFork,
    { source: string; position?: HistoryPosition }
  >()
  readonly #ephemeral = new Map<string, () => void>()
  readonly #assetWrites = new Map<string, number>()
  #fileWork: Promise<void> = Promise.resolve()
  #closing?: Promise<void>

  static async open(root: string): Promise<SqliteThreadStore> {
    const directory = resolve(root)
    const lock = await acquireRuntimeLock(directory)
    try {
      const db = openSqliteDatabase(join(directory, "sessions.sqlite"), {
        profile: "durable",
        incrementalVacuum: true,
      })
      try {
        return new SqliteThreadStore(directory, lock, db)
      } catch (error) {
        db.close()
        throw error
      }
    } catch (error) {
      await lock.release()
      throw error
    }
  }

  private constructor(root: string, lock: RuntimeLock, db: DatabaseSync) {
    super()
    this.#lock = lock
    this.#db = db
    this.#storage = new SqliteSessionJournal(db)
    this.#files = join(root, "files")
  }

  protected get journal() {
    this.assertOpen()
    return this.#storage
  }

  protected assertOpen() {
    if (this.#closing) throw new Error("Thread store is closed.")
  }

  close(): Promise<void> {
    this.#closing ??= this.#close()
    return this.#closing
  }

  async #close() {
    await this.#fileWork
    this.staged.clear()
    this.#writers.clear()
    this.#reservations.clear()
    try {
      await this.#collectFiles()
    } finally {
      try {
        this.#db.close()
      } finally {
        await this.#lock.release()
      }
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
    else this.#storage.transaction(() => this.#storage.createSegment(metadata))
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
    } else this.#storage.transaction(() => this.#storage.append(records))
    writer.next += records.length
    return { throughSeq: writer.next, records: structuredClone(records) }
  }

  #publish(stored: StoredThread) {
    this.#storage.transaction(() => {
      this.#storage.createSegment(stored.metadata)
      this.#storage.append(stored.rollout.slice(1))
    })
    this.staged.delete(stored.metadata.id)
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

  async shutdownThread(id: string) {
    this.assertOpen()
    this.#writers.delete(id)
    if (this.staged.delete(id))
      await this.#queueFiles(() => this.#collectFiles())
  }

  discardThread(id: string) {
    return this.shutdownThread(id)
  }

  async prepareFork(input: PrepareForkInput): Promise<PreparedFork> {
    const metadata = this.journal.head(input.sourceThreadId)
    if (!metadata) throw new Error("Fork source is not durable.")
    const stored = this.#storage.read(metadata.rolloutId)
    const prefix = forkPrefix(stored, input)
    const position = prefixPosition(prefix)
    const prepared = {
      reservationId: `fork_${crypto.randomUUID()}`,
      sourceThreadId: metadata.id,
      ...(position ? { historyPosition: { ...position } } : {}),
      modelContext: modelContextAt(prefix),
    }
    this.#reservations.set(prepared, {
      source: metadata.id,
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
      ...(reservation.position ? { historyBase: reservation.position } : {}),
    }
    const result = this.#replaceWriter(metadata)
    this.#reservations.delete(prepared)
    return result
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
      rolloutId: `rollout_${crypto.randomUUID()}`,
      previousRolloutId: metadata.rolloutId,
      updatedAt: new Date().toISOString(),
      ...(position ? { historyBase: position } : {}),
    })
  }

  #replaceWriter(metadata: ThreadMetadata) {
    const thread = this.#storage.transaction(() => {
      this.#storage.createSegment(metadata)
      return this.#storage.read(metadata.rolloutId)
    })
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
    this.#storage.delete(id)
    await this.#queueFiles(() => this.#collectFiles())
  }

  reclaimUnusedPages(maxPages: number) {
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
    return this.#queueFiles(() => this.#collectFiles())
  }

  async withRolloutAssetMutation<T>(
    id: string,
    mutate: () => Promise<T>,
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
    return this.#queueFiles(async () => {
      try {
        await mkdir(join(this.#files, id), { recursive: true, mode: 0o700 })
        return await mutate()
      } finally {
        const remaining = Number(this.#assetWrites.get(id)) - 1
        if (remaining > 0) this.#assetWrites.set(id, remaining)
        else this.#assetWrites.delete(id)
      }
    })
  }

  // Asset callbacks span awaits. Collection and lock release must drain them.
  #queueFiles<T>(work: () => Promise<T>) {
    const result = this.#fileWork.then(work)
    this.#fileWork = result.then(
      () => {},
      () => {},
    )
    return result
  }

  async #collectFiles() {
    if (!existsSync(this.#files)) return
    for (const entry of await readdir(this.#files, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        isStorageKey(entry.name) &&
        !this.staged.has(entry.name) &&
        !this.#ephemeral.has(entry.name) &&
        !this.#assetWrites.has(entry.name) &&
        !this.#storage.hasSegment(entry.name)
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
  if (boundary < 0) throw new Error("Fork boundary was not found.")
  return history.slice(0, boundary)
}

function prefixPosition(
  prefix: readonly StoredRolloutItem[],
): HistoryPosition | undefined {
  const last = prefix.at(-1)
  return last && { rolloutId: last.rolloutId, endSeqExclusive: last.seq + 1 }
}
