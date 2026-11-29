import { constants } from "node:fs"
import { open, readFile, rename, rm, stat, truncate } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import type { RolloutRecordLocation } from "./display-window.ts"
import type { HistoryPosition, StoredRolloutItem } from "./rollout.ts"
import {
  normalizeStoredModelContent,
  isStoredRolloutItem,
} from "./rollout-schema.ts"
export type PendingWrite = {
  readonly entry: StoredRolloutItem
  readonly bytes: Buffer
  offset: number
  needsRecovery: boolean
}

type PhysicalRolloutRecord = {
  readonly entry: StoredRolloutItem
  readonly startByteOffset: number
  readonly endByteOffset: number
}

export async function readPhysicalRollout(
  path: string,
  expected: { readonly rolloutId: string; readonly threadId?: string },
  position?: HistoryPosition,
  locations?: Map<number, RolloutRecordLocation>,
): Promise<readonly StoredRolloutItem[]> {
  const records = await readRolloutRecords(path, position?.endByteOffset)
  if (position !== undefined) {
    const last = records.at(-1)
    if (
      position.rolloutId !== expected.rolloutId ||
      last?.entry.seq !== position.endSeqExclusive - 1 ||
      last.endByteOffset !== position.endByteOffset
    ) {
      throw new Error("Thread history contains an invalid cutoff position.")
    }
  }
  const entries = records.map((record) => record.entry)
  const sessionMeta = entries[0]
  if (sessionMeta?.item.type !== "session_meta" || sessionMeta.seq !== 0) {
    throw new Error(
      `Rollout ${expected.rolloutId} has invalid Session metadata.`,
    )
  }
  const logicalThreadId = sessionMeta.item.metadata.id
  if (
    sessionMeta.rolloutId !== expected.rolloutId ||
    sessionMeta.item.metadata.rolloutId !== expected.rolloutId ||
    (expected.threadId !== undefined && logicalThreadId !== expected.threadId)
  ) {
    throw new Error(`Rollout ${expected.rolloutId} has mismatched identity.`)
  }
  let expectedSeq = sessionMeta.item.metadata.historyBase?.endSeqExclusive ?? 1
  for (const entry of entries.slice(1)) {
    if (
      entry.item.type === "session_meta" ||
      entry.threadId !== logicalThreadId ||
      entry.rolloutId !== expected.rolloutId ||
      entry.seq !== expectedSeq
    ) {
      throw new Error(
        `Rollout ${expected.rolloutId} has invalid local ordering.`,
      )
    }
    expectedSeq += 1
  }
  if (locations !== undefined)
    for (const { entry, startByteOffset, endByteOffset } of records)
      if (entry.seq !== 0)
        locations.set(entry.seq, {
          start: startByteOffset,
          length: endByteOffset - startByteOffset,
        })
  return entries
}

export async function readRolloutRecords(
  path: string,
  endByteOffset?: number,
): Promise<readonly PhysicalRolloutRecord[]> {
  const bytes =
    endByteOffset === undefined
      ? await readFile(path)
      : await readRolloutPrefix(path, endByteOffset)
  if (bytes.length === 0) return []
  const completeLength =
    bytes.at(-1) === 10 ? bytes.length : bytes.lastIndexOf(10) + 1
  const records: PhysicalRolloutRecord[] = []
  let start = 0
  for (let index = 0; index < completeLength; index += 1) {
    if (bytes[index] !== 10) continue
    if (index === start) {
      start = index + 1
      continue
    }
    const value = normalizeStoredModelContent(
      JSON.parse(bytes.subarray(start, index).toString("utf8")),
    )
    if (!isStoredRolloutItem(value)) {
      throw new Error(`Rollout ${path} contains an invalid item.`)
    }
    records.push({
      entry: value,
      startByteOffset: start,
      endByteOffset: index + 1,
    })
    start = index + 1
  }
  return records
}

async function readRolloutPrefix(
  path: string,
  endByteOffset: number,
): Promise<Buffer> {
  const file = await open(path, "r")
  try {
    if (
      !Number.isSafeInteger(endByteOffset) ||
      endByteOffset <= 0 ||
      endByteOffset > (await file.stat()).size
    ) {
      throw new Error("Thread history contains an invalid cutoff position.")
    }
    const bytes = Buffer.alloc(endByteOffset)
    let offset = 0
    while (offset < endByteOffset) {
      const { bytesRead } = await file.read(
        bytes,
        offset,
        endByteOffset - offset,
        offset,
      )
      if (bytesRead === 0) {
        throw new Error("Thread history contains an invalid cutoff position.")
      }
      offset += bytesRead
    }
    if (bytes.at(-1) !== 10) {
      throw new Error("Thread history contains an invalid cutoff position.")
    }
    return bytes
  } finally {
    await file.close()
  }
}

export async function repairTrailingJsonLine(path: string): Promise<void> {
  const bytes = await readFile(path)
  if (bytes.length === 0 || bytes.at(-1) === 10) return
  const completeLength = bytes.lastIndexOf(10) + 1
  const trailing = bytes.subarray(completeLength)
  try {
    const value = normalizeStoredModelContent(
      JSON.parse(trailing.toString("utf8")),
    )
    if (!isStoredRolloutItem(value)) throw new Error("invalid rollout item")
  } catch {
    await truncate(path, completeLength)
    return
  }
  // A filesystem failure does not make a valid trailing record corrupt.
  // Preserve it and let resume retry rather than discarding its bytes.
  await appendFileNewline(path)
}

export async function reconcilePendingTail(
  path: string,
  pending: PendingWrite,
): Promise<boolean> {
  const bytes = await readFile(path)
  if (
    bytes.length >= pending.bytes.length &&
    bytes.subarray(bytes.length - pending.bytes.length).equals(pending.bytes)
  ) {
    return true
  }
  const completeLength = bytes.lastIndexOf(10) + 1
  if (bytes.length === completeLength) return false
  const expectedWithoutNewline = pending.bytes.subarray(
    0,
    pending.bytes.length - 1,
  )
  const trailing = bytes.subarray(completeLength)
  if (trailing.equals(expectedWithoutNewline)) {
    await appendFileNewline(path)
    return true
  }
  let value: unknown
  try {
    value = normalizeStoredModelContent(JSON.parse(trailing.toString("utf8")))
  } catch {
    await truncate(path, completeLength)
    return false
  }
  if (isStoredRolloutItem(value)) {
    throw new Error("Rollout contains an unexpected complete trailing item.")
  }
  await truncate(path, completeLength)
  return false
}

async function appendFileNewline(path: string): Promise<void> {
  const file = await open(path, "a")
  try {
    await file.writeFile("\n")
    await file.sync()
  } finally {
    await file.close()
  }
}

export async function atomicWrite(
  path: string,
  contents: string,
): Promise<void> {
  const temporary = join(
    dirname(path),
    `.${basename(path)}.${globalThis.crypto.randomUUID()}.tmp`,
  )
  try {
    const file = await open(temporary, "wx")
    try {
      await file.writeFile(contents)
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temporary, path)
    await syncDirectory(dirname(path))
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

export async function durableRemove(path: string): Promise<void> {
  try {
    await rm(path)
  } catch (error) {
    if (isMissing(error)) return
    throw error
  }
  await syncDirectory(dirname(path))
}

export async function durableRemoveTree(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true })
  } catch (error) {
    if (isMissing(error)) return
    throw error
  }
  await syncDirectory(dirname(path))
}

export async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, constants.O_RDONLY)
  try {
    await directory.sync()
  } finally {
    await directory.close()
  }
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (isMissing(error)) return false
    throw error
  }
}

export function isMissing(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as Error & { readonly code?: string }).code === "ENOENT"
  )
}

export async function settleStorageWork(
  tasks: Promise<unknown>[],
): Promise<void> {
  const results = await Promise.allSettled(tasks)
  const errors = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  )
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1)
    throw new AggregateError(errors, "Thread storage operations failed.")
}
