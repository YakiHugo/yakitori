import { isSidebarInput } from "../shared/session-order.ts"
import type {
  RolloutItem,
  StoredRolloutItem,
  ThreadMetadata,
  ThreadStatusProjection,
} from "./rollout.ts"

export function advanceActiveTurn(
  active: string | undefined,
  item: RolloutItem,
): string | undefined {
  if (item.type === "turn_started") return item.turnId
  if (item.type === "turn_completed" && item.turnId === active) return undefined
  return active
}

// A steered input's envelope carries its submission ID for request replay.
// Resolve ownership before filtering or paging the journal.
export function* transcriptRecords(records: readonly StoredRolloutItem[]) {
  let active: string | undefined
  const receipts = new Map<string, string>()
  for (const record of records) {
    const { item } = record
    active = advanceActiveTurn(active, item)
    if (item.type === "thread_message_admitted")
      receipts.set(item.inputItemId, item.targetTurnId)
    if (item.type !== "response_item" && item.type !== "agent_message") continue
    const envelope = item.item
    const message = envelope.item
    const turnId =
      item.type === "response_item" &&
      message.role === "user" &&
      message.context === undefined
        ? (active ?? envelope.turnId)
        : (receipts.get(envelope.id) ?? envelope.turnId)
    yield { record, envelope, turnId }
  }
}

export function advanceThreadStatus(
  previous: ThreadStatusProjection,
  records: readonly StoredRolloutItem[],
  metadata: ThreadMetadata,
): ThreadStatusProjection {
  let sidebarAt = previous.sidebarAt ?? metadata.createdAt
  let activeTurnId = previous.activeTurnId
  let latestTurnOutcome = previous.latestTurnOutcome
  let latestCompletionSeq = previous.latestCompletionSeq
  const displayCounts = {
    ...(previous.displayCounts ?? { inputs: 0, turns: 0, items: 0, tools: 0 }),
  }
  for (const { item, seq, createdAt, threadId } of records) {
    if (metadata.placement === "side" && threadId !== metadata.id) continue
    activeTurnId = advanceActiveTurn(activeTurnId, item)
    if (item.type === "turn_started") {
      latestTurnOutcome = undefined
      displayCounts.turns++
    } else if (item.type === "turn_completed") {
      latestTurnOutcome = item.outcome
      if (item.outcome === "completed") latestCompletionSeq = seq + 1
    } else if (item.type === "item_completed") {
      displayCounts.items++
      if (
        item.item.type !== "agent_message" &&
        item.item.type !== "reasoning" &&
        item.item.type !== "context_compaction"
      )
        displayCounts.tools++
    } else if (
      item.type === "response_item" &&
      item.item.item.role === "user" &&
      item.item.item.context === undefined
    ) {
      const { id, submissionMetadata } = item.item
      const initial = id.startsWith("input_")
      if (initial) displayCounts.inputs++
      // Steers are message_ records. Inherited history and automated inputs
      // can also have a user role, but must not move this thread.
      if (threadId === metadata.id && isSidebarInput(id, submissionMetadata))
        sidebarAt = createdAt
    }
  }
  return {
    sidebarAt,
    displayCounts,
    ...(activeTurnId === undefined ? {} : { activeTurnId }),
    ...(latestTurnOutcome === undefined ? {} : { latestTurnOutcome }),
    ...(latestCompletionSeq === undefined ? {} : { latestCompletionSeq }),
  }
}
