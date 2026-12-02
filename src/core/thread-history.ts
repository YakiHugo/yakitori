import { ContextManager } from "./context-manager.ts"
import {
  displayPageBytes,
  displayPageRecords,
  displayRecord,
  selectDisplayWindow,
  type DisplayWindowRead,
} from "./display-window.ts"
import type {
  ResponseItemEnvelope,
  StoredRolloutItem,
  StoredThread,
  ThreadMetadata,
} from "./rollout.ts"
import type { PrepareForkInput, ThreadEventRead } from "./thread-store.ts"

export function forkBoundaryIndex(
  history: readonly StoredRolloutItem[],
  input: PrepareForkInput,
): number {
  if (input.boundary.type === "latest") return history.length
  if (input.boundary.type === "completed_snapshot") {
    const { throughSeq } = input.boundary
    if (throughSeq === 0) return 0
    // The header at sequence zero is absent from this array.
    const terminal = history[throughSeq - 2]
    if (
      terminal?.seq !== throughSeq - 1 ||
      terminal.item.type !== "turn_completed" ||
      terminal.item.outcome !== "completed"
    )
      return -1
    return throughSeq - 1
  }
  if (input.boundary.type === "before_turn") {
    const turnId = input.boundary.turnId
    return history.findIndex(
      (entry) =>
        entry.item.type === "turn_started" && entry.item.turnId === turnId,
    )
  }
  const turnId = input.boundary.turnId
  const terminal = history.findLastIndex(
    (entry) =>
      entry.item.type === "turn_completed" && entry.item.turnId === turnId,
  )
  return terminal === -1 ? -1 : terminal + 1
}

export function modelContextAt(
  rollout: readonly StoredRolloutItem[],
  inheritedThroughSeq?: number,
): readonly ResponseItemEnvelope[] {
  // A fork sees exactly the model history of its selected rollout prefix.
  // Pending queue receipts must not become conversation items in that prefix.
  return ContextManager.fromStoredThread({
    rollout,
    ...(inheritedThroughSeq === undefined
      ? {}
      : { metadata: { inheritedThroughSeq } }),
  }).snapshot().history
}

export function windowFromRecords(
  metadata: ThreadMetadata,
  records: readonly StoredRolloutItem[],
  beforeSeqExclusive: number | undefined,
  reachedRoot: boolean,
): DisplayWindowRead {
  const window = selectDisplayWindow(
    records.flatMap((record) => {
      const display = displayRecord(record)
      return display === undefined ? [] : [display]
    }),
    beforeSeqExclusive,
  )
  return {
    metadata,
    records: window.records,
    lookbehind: window.lookbehind,
    hasEarlier: window.hasEarlier || !reachedRoot,
    endSeq: records.at(-1)?.seq ?? 0,
  }
}

export function eventsFromRecords(
  stored: StoredThread,
  input: Readonly<{ after: number; through?: number; limit: number }>,
  endSeq = stored.rollout.at(-1)?.seq ?? 0,
  more = false,
): ThreadEventRead {
  const through = Math.max(
    input.after,
    Math.min(input.through ?? endSeq, endSeq),
  )
  const eligible = stored.rollout.flatMap((record) => {
    const display =
      record.item.type === "session_meta"
        ? record
        : record.item.type === "turn_context"
          ? undefined
          : displayRecord(record)
    return display !== undefined &&
      record.seq > input.after &&
      record.seq <= through
      ? [display]
      : []
  })
  const records: StoredRolloutItem[] = []
  let bytes = 0
  for (const record of eligible) {
    const size = Buffer.byteLength(JSON.stringify(record))
    if (
      records.length > 0 &&
      (records.length >= Math.min(input.limit, displayPageRecords) ||
        bytes + size > displayPageBytes)
    )
      break
    records.push(record)
    bytes += size
  }
  const hasMore = more || records.length < eligible.length
  return structuredClone({
    metadata: stored.metadata,
    records,
    endSeq,
    nextAfter: hasMore ? (records.at(-1)?.seq ?? input.after) : through,
    hasMore,
  })
}
