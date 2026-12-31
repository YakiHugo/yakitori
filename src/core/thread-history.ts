import { ContextManager } from "./context-manager.ts"
import {
  displayRecord,
  selectDisplayWindow,
  type DisplayWindowRead,
} from "./display-window.ts"
import type {
  ResponseItemEnvelope,
  RolloutItem,
  StoredRolloutItem,
  ThreadMetadata,
} from "./rollout.ts"
import { visualizationSource } from "./rollout-schema.ts"
import type { PrepareForkInput } from "./thread-store.ts"

// A placement link alone cannot authorize a read. Resolve the published item
// only inside the same visible turn, then verify the full journal receipt.
export function publishedVisualization(
  terminal: StoredRolloutItem | undefined,
  id: string,
  receipt: (itemId: string, before: number) => RolloutItem | undefined,
): string | undefined {
  if (
    terminal?.item.type !== "turn_completed" ||
    terminal.item.outcome !== "completed"
  )
    return undefined
  const { completion, turnId } = terminal.item
  if (completion?.reason || !completion?.answerItemIds?.length) return undefined
  const ref = completion.visualizations?.find((item) => item.id === id)
  if (ref?.version !== 1) return undefined
  const record = receipt(ref.itemId, terminal.seq)
  if (record?.type !== "item_completed" || record.turnId !== turnId)
    return undefined
  const tool = record.item
  if (
    tool.type !== "visualization" ||
    tool.name !== "create_visualization" ||
    tool.error ||
    tool.parentToolCallId !== undefined ||
    tool.visualizationId !== id ||
    tool.itemId !== ref.itemId ||
    tool.title !== ref.title
  )
    return undefined
  return visualizationSource(tool.input, ref.title)
}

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
