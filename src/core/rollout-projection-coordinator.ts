import { readdir, stat } from "node:fs/promises"
import { basename, join } from "node:path"
import { isStorageKey } from "../kernel/ids.ts"
import { readJsonlBatch } from "./display-window.ts"
import type { ThreadMetadata } from "./rollout.ts"
import {
  type RolloutProjectionStamp,
  type SqliteRolloutProjection,
  ThreadProjectionChangedError,
} from "./sqlite-rollout-projection.ts"
import { SqliteThreadHistoryProjection } from "./sqlite-thread-history-projection.ts"
import { SqliteThreadSearchProjection } from "./sqlite-thread-search-projection.ts"
import {
  SqliteThreadUsageProjection,
  type ThreadUsageSummary,
} from "./sqlite-thread-usage-projection.ts"
import { readUsageHistory } from "./usage-history.ts"
import { pathExists, isMissing } from "./rollout-io.ts"
import {
  type RolloutSegment,
  parseRolloutLine,
  validateRolloutSegment,
} from "./rollout-schema.ts"

type ProjectionSource = {
  readMetadata(id: string): Promise<ThreadMetadata>
  rolloutLineage(id: string): Promise<readonly RolloutSegment[]>
}
export class RolloutProjectionCoordinator {
  readonly historyProjection: SqliteThreadHistoryProjection
  readonly searchProjectionPath: string
  #searchIndex: SqliteThreadSearchProjection | undefined
  readonly usageProjection: SqliteThreadUsageProjection
  readonly #scheduledProjectionRepairs = new Map<
    string,
    { runAgain: boolean }
  >()
  readonly searchProjectionErrors = new Map<string, unknown>()
  readonly threadHistoryProjectionTails = new Map<string, Promise<void>>()
  readonly #threadSearchProjectionTails = new Map<string, Promise<void>>()
  readonly searchProjectionPublications = new Set<Promise<void>>()
  // Startup does no global repair. The first explicit search must discover
  // every durable Thread, including unopened histories after a schema reset.
  readonly #searchChangesDuringRepair = new Set<string>()
  #searchProjectionRepair: Promise<void> | undefined
  #usageProjectionTail: Promise<void> = Promise.resolve()

  #closed = false
  #closePromise: Promise<void> | undefined
  readonly #root: string
  readonly #source: ProjectionSource
  constructor(root: string, source: ProjectionSource) {
    this.#root = root
    this.#source = source
    this.historyProjection = new SqliteThreadHistoryProjection(
      join(root, "thread-history.sqlite"),
    )
    this.searchProjectionPath = join(root, "thread-search.sqlite")
    try {
      this.usageProjection = new SqliteThreadUsageProjection(
        join(root, "thread-usage.sqlite"),
      )
    } catch (error) {
      this.historyProjection.close()
      throw error
    }
  }
  get searchProjection(): SqliteThreadSearchProjection {
    this.#searchIndex ??= new SqliteThreadSearchProjection(
      this.searchProjectionPath,
    )
    return this.#searchIndex
  }

  async #synchronizeSearchProjection(): Promise<void> {
    const threadIds = new Set(
      (await readdir(join(this.#root, "threads")))
        .filter((file) => file.endsWith(".json"))
        .map((file) => basename(file, ".json"))
        .filter(isStorageKey),
    )
    for (const threadId of threadIds) {
      if (this.#closed) throw new Error("Thread store is closed.")
      await this.withThreadSearchProjection(threadId, async () => {
        // Catch-up records unreadable histories. Continue indexing healthy ones.
        await this.catchUpSelectedSearchProjection(threadId).catch(() => {})
      })
    }
    if (this.#closed) throw new Error("Thread store is closed.")
    const knownThreadIds = new Set([
      ...this.searchProjection.indexedThreadIds(),
      ...this.searchProjectionErrors.keys(),
    ])
    for (const threadId of knownThreadIds) {
      if (threadIds.has(threadId)) continue
      if (this.#closed) throw new Error("Thread store is closed.")
      await this.withThreadSearchProjection(threadId, async () => {
        // A Thread can be created after the directory snapshot above.
        if (await pathExists(join(this.#root, "threads", `${threadId}.json`)))
          return
        this.searchProjection.delete(threadId)
        this.searchProjectionErrors.delete(threadId)
      })
    }
    while (this.#searchChangesDuringRepair.size > 0) {
      const changed = [...this.#searchChangesDuringRepair]
      this.#searchChangesDuringRepair.clear()
      for (const threadId of changed) {
        if (this.#closed) throw new Error("Thread store is closed.")
        await this.withThreadSearchProjection(threadId, () =>
          this.catchUpSelectedSearchProjection(threadId).catch(() => {}),
        )
      }
    }
  }

  scheduleProjectionRepair(threadId: string, afterWrite = false): void {
    if (this.#closed) return
    const scheduled = this.#scheduledProjectionRepairs.get(threadId)
    if (scheduled !== undefined) {
      // An append can land after a repair has checked the file length but
      // before it publishes its final stamp.
      if (afterWrite) scheduled.runAgain = true
      return
    }
    const work = { runAgain: true }
    this.#scheduledProjectionRepairs.set(threadId, work)
    const repair = this.withThreadHistoryProjection(threadId, async () => {
      try {
        while (work.runAgain) {
          work.runAgain = false
          await this.catchUpHistoryProjection(threadId)
        }
      } finally {
        this.#scheduledProjectionRepairs.delete(threadId)
      }
    })
    void repair.catch(() => {})
  }

  catchUpSelectedSearchProjection(threadId: string): Promise<void> {
    return this.#trackSearchProjectionPublication(
      this.#repairThreadSearch(threadId),
    )
  }

  async catchUpHistoryProjection(threadId: string): Promise<void> {
    for (;;) {
      try {
        await this.#catchUpProjectionOnce(threadId, this.historyProjection)
        return
      } catch (error) {
        if (!(error instanceof ThreadProjectionChangedError)) throw error
      }
    }
  }

  async #repairThreadSearch(threadId: string): Promise<void> {
    for (;;) {
      try {
        await this.#catchUpProjectionOnce(threadId, this.searchProjection)
        this.searchProjectionErrors.delete(threadId)
        return
      } catch (error) {
        if (error instanceof ThreadProjectionChangedError) continue
        // Keep committed checkpoints for retry. Searches exclude unavailable
        // histories until catch-up has published their complete projection.
        if (
          isMissing(error) &&
          !(await pathExists(join(this.#root, "threads", `${threadId}.json`)))
        ) {
          this.searchProjection.delete(threadId)
          this.searchProjectionErrors.delete(threadId)
        } else {
          this.searchProjectionErrors.set(threadId, error)
        }
        throw error
      }
    }
  }

  async #catchUpProjectionOnce(
    threadId: string,
    projection: SqliteRolloutProjection,
  ): Promise<void> {
    const metadata = await this.#source.readMetadata(threadId)
    let stamp = await this.rolloutProjectionStamp(metadata)
    if (projection.isCurrent(threadId, stamp)) return
    const summary = projection.readSummary(threadId)
    const currentCheckpoint = projection.checkpoint(
      threadId,
      metadata.rolloutId,
    )
    const canContinue =
      summary?.rolloutId === metadata.rolloutId &&
      (currentCheckpoint === undefined ||
        currentCheckpoint.endByteOffset <= stamp.rolloutSize) &&
      !projection.hasSameSizeRewrite(threadId, stamp)
    if (!canContinue) projection.begin(metadata)
    const preserveAncestors = canContinue && currentCheckpoint !== undefined
    const lineage = await this.#source.rolloutLineage(metadata.rolloutId)
    for (const segment of lineage) {
      let checkpoint = projection.checkpoint(threadId, segment.rolloutId)
      // A completed projection already contains immutable inherited prefixes.
      if (segment.position !== undefined && preserveAncestors) continue
      while (true) {
        const batch = await readJsonlBatch(
          join(this.#root, "rollouts", segment.rolloutId, "rollout.jsonl"),
          {
            ...segment.position,
            startByteOffset: checkpoint?.endByteOffset ?? 0,
            parse: parseRolloutLine,
          },
        )
        validateRolloutSegment(batch.records, segment)
        const firstContent = batch.records.find(
          ({ item }) => item.type !== "session_meta",
        )
        if (
          checkpoint !== undefined &&
          firstContent !== undefined &&
          firstContent.seq !== checkpoint.nextSeq
        )
          throw new Error("Rollout checkpoint has discontinuous sequence.")
        const last = batch.records.at(-1)
        checkpoint = {
          rolloutId: segment.rolloutId,
          endByteOffset: batch.endByteOffset,
          nextSeq:
            last === undefined || last.item.type === "session_meta"
              ? (checkpoint?.nextSeq ??
                segment.sessionMeta.item.metadata.historyBase
                  ?.endSeqExclusive ??
                1)
              : last.seq + 1,
        }
        // A projection's rows and complete-line offset commit together.
        // Stamps remain invalid until every segment has been applied.
        const locations =
          projection === this.historyProjection
            ? new Map(
                batch.records.map((record, index) => {
                  const location = batch.locations[index]
                  if (location === undefined)
                    throw new Error("Missing rollout record position.")
                  return [record.seq, location]
                }),
              )
            : undefined
        projection.append(
          metadata,
          batch.records,
          {
            metadataSize: -1,
            metadataMtimeMs: -1,
            rolloutSize: -1,
            rolloutMtimeMs: -1,
          },
          checkpoint,
          locations,
        )
        if (batch.reachedEnd) {
          if (segment.position === undefined) {
            stamp = await this.rolloutProjectionStamp(metadata)
            // Appends may finish writing while their projection update waits
            // behind this repair. Never stamp unconsumed bytes as indexed.
            if (stamp.rolloutSize !== batch.observedByteSize) continue
          }
          break
        }
      }
    }
    const checkpoint = projection.checkpoint(threadId, metadata.rolloutId)
    if (checkpoint === undefined)
      throw new Error("Current rollout checkpoint is missing.")
    const currentMetadata = await this.#source.readMetadata(threadId)
    if (currentMetadata.rolloutId !== metadata.rolloutId)
      throw new ThreadProjectionChangedError()
    projection.append(currentMetadata, [], stamp, checkpoint)
  }

  noteSearchChange(threadId: string): void {
    if (!this.#closed && this.#searchProjectionRepair !== undefined)
      this.#searchChangesDuringRepair.add(threadId)
  }

  repairSearchProjection(): Promise<void> {
    this.#searchProjectionRepair ??=
      this.#synchronizeSearchProjection().finally(() => {
        this.#searchProjectionRepair = undefined
      })
    return this.#searchProjectionRepair
  }

  async readUsageSummary(): Promise<ThreadUsageSummary> {
    return this.withUsageProjection(async () => {
      const unavailableThreads = await this.#synchronizeUsageProjection()
      return {
        ...this.usageProjection.readUsage(),
        ...(unavailableThreads === 0 ? {} : { unavailableThreads }),
      }
    })
  }

  async #synchronizeUsageProjection(): Promise<number> {
    let unavailableThreads = 0
    const threadIds = new Set(
      (await readdir(join(this.#root, "threads")))
        .filter((file) => file.endsWith(".json"))
        .map((file) => basename(file, ".json"))
        .filter(isStorageKey),
    )
    for (const threadId of threadIds) {
      try {
        const metadata = await this.#source.readMetadata(threadId)
        const stamp = await this.rolloutProjectionStamp(metadata)
        if (this.usageProjection.isCurrent(threadId, stamp)) continue
        this.usageProjection.rebuild(
          await readUsageHistory(metadata, join(this.#root, "rollouts")),
          stamp,
        )
      } catch {
        // Keep healthy histories usable, but make omissions explicit rather
        // than presenting a partial sum as complete. Never estimate lost usage.
        unavailableThreads += 1
        this.usageProjection.delete(threadId)
      }
    }
    for (const indexedThreadId of this.usageProjection.indexedThreadIds()) {
      if (!threadIds.has(indexedThreadId)) {
        this.usageProjection.delete(indexedThreadId)
      }
    }
    return unavailableThreads
  }

  withUsageProjection<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.#usageProjectionTail.then(operation)
    this.#usageProjectionTail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  async rolloutProjectionStamp(
    metadata: ThreadMetadata,
  ): Promise<RolloutProjectionStamp> {
    const [metadataStat, rolloutStat] = await Promise.all([
      stat(join(this.#root, "threads", `${metadata.id}.json`)),
      stat(join(this.#root, "rollouts", metadata.rolloutId, "rollout.jsonl")),
    ])
    return {
      metadataSize: metadataStat.size,
      metadataMtimeMs: metadataStat.mtimeMs,
      rolloutSize: rolloutStat.size,
      rolloutMtimeMs: rolloutStat.mtimeMs,
    }
  }

  withThreadHistoryProjection<T>(
    threadId: string,
    operation: () => T | Promise<T>,
  ): Promise<T> {
    return this.#withThreadProjection(
      this.threadHistoryProjectionTails,
      threadId,
      operation,
    )
  }

  withThreadSearchProjection<T>(
    threadId: string,
    operation: () => T | Promise<T>,
  ): Promise<T> {
    return this.#withThreadProjection(
      this.#threadSearchProjectionTails,
      threadId,
      operation,
    )
  }

  #withThreadProjection<T>(
    tails: Map<string, Promise<void>>,
    threadId: string,
    operation: () => T | Promise<T>,
  ): Promise<T> {
    // Keep a Thread's repair and appends ordered. Each SQLite batch commits
    // synchronously, so other Threads can write while this one reads its log.
    const result = (tails.get(threadId) ?? Promise.resolve()).then(operation)
    const tail = result.then(
      () => undefined,
      () => undefined,
    )
    tails.set(threadId, tail)
    void tail.then(() => {
      if (tails.get(threadId) === tail) tails.delete(threadId)
    })
    return result
  }

  async #trackSearchProjectionPublication<T>(
    publication: Promise<T>,
  ): Promise<T> {
    const settled = publication.then(
      () => undefined,
      () => undefined,
    )
    this.searchProjectionPublications.add(settled)
    try {
      return await publication
    } finally {
      this.searchProjectionPublications.delete(settled)
    }
  }

  stopRepairs() {
    this.#closed = true
    for (const work of this.#scheduledProjectionRepairs.values())
      work.runAgain = false
  }
  close() {
    this.stopRepairs()
    this.#closePromise ??= this.#drain()
    return this.#closePromise
  }
  async #drain() {
    const errors: unknown[] = []
    for (;;) {
      const usageTail = this.#usageProjectionTail
      const results = await Promise.allSettled([
        ...this.threadHistoryProjectionTails.values(),
        ...this.#threadSearchProjectionTails.values(),
        ...this.searchProjectionPublications,
        this.#searchProjectionRepair,
        usageTail,
      ])
      for (const result of results)
        if (result.status === "rejected") errors.push(result.reason)
      if (
        this.threadHistoryProjectionTails.size === 0 &&
        this.#threadSearchProjectionTails.size === 0 &&
        this.searchProjectionPublications.size === 0 &&
        this.#searchProjectionRepair === undefined &&
        this.#usageProjectionTail === usageTail
      )
        break
    }
    for (const projection of [
      this.historyProjection,
      this.#searchIndex,
      this.usageProjection,
    ]) {
      try {
        projection?.close()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length)
      throw new AggregateError(errors, "Failed to close rollout projections.")
  }
}
