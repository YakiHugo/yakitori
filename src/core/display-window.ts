import type {
  CompletedExecutionItem,
  StartedExecutionItem,
} from "../kernel/events.ts"
import type { StoredRolloutItem, ThreadMetadata } from "./rollout.ts"

export type DisplayWindow = Readonly<{
  // Supplemental state never advances the cursor. Transcript pages have
  // separate coverage because they omit activity within the selected turns.
  records: readonly StoredRolloutItem[]
  lookbehind: readonly StoredRolloutItem[]
  hasEarlier: boolean
  transcriptStart?: number
  activityTurnIds?: readonly string[]
}>

export type DisplayWindowRead = DisplayWindow &
  Readonly<{
    metadata: ThreadMetadata
    // Last stored sequence, even when reading a page before that sequence.
    endSeq: number
  }>

// Implementation safety boundaries, not conversation or Turn limits. A single
// indivisible record may exceed the byte budget and is returned on its own.
export const displayPageRecords = 200
export const displayPageBytes = 256 * 1024

// Only the journal receipt owns the source. Display pages and live activity
// should never carry a second copy or the model's internal placement link.
export function displayStartedItem(
  item: StartedExecutionItem,
): StartedExecutionItem {
  return item.type === "visualization"
    ? { ...item, input: { title: item.title } }
    : item
}

export function displayCompletedItem(
  item: CompletedExecutionItem,
): CompletedExecutionItem {
  if (item.type !== "visualization") return item
  const { output: _output, ...summary } = item
  return {
    ...summary,
    input: { title: item.title },
    content: item.error ? item.content : { kind: "text", text: item.title },
  }
}

export function isTranscriptRecord({ item }: StoredRolloutItem): boolean {
  if (item.type === "item_started")
    return item.item.type === "context_compaction"
  if (item.type !== "item_completed") return true
  const execution = item.item
  return (
    execution.type === "agent_message" ||
    execution.type === "context_compaction" ||
    execution.type === "image_output" ||
    (execution.type === "reasoning" && execution.text === "") ||
    ("name" in execution &&
      (execution.name === "request_user_input_async" ||
        (execution.content.kind === "tool_result" &&
          execution.content.parts.some((part) => part.type !== "text")) ||
        (execution.content.kind === "text" &&
          (execution.content.attachments?.length ?? 0) > 0)))
  )
}

export function displayRecord(
  record: StoredRolloutItem,
): StoredRolloutItem | undefined {
  const { item } = record
  if (item.type === "item_started" && item.item.type === "visualization")
    return { ...record, item: { ...item, item: displayStartedItem(item.item) } }
  if (item.type === "item_completed" && item.item.type === "visualization")
    return {
      ...record,
      item: { ...item, item: displayCompletedItem(item.item) },
    }
  if (item.type === "response_item") {
    const envelope = item.item
    const message = envelope.item
    if (
      !(
        envelope.id.startsWith("input_") || envelope.id.startsWith("message_")
      ) ||
      !(
        (message.role === "user" && message.context === undefined) ||
        (message.role === "developer" &&
          message.context?.type === "thread_message" &&
          envelope.submissionMetadata?.content !== undefined &&
          envelope.submissionMetadata.provenance !== undefined)
      )
    )
      return undefined
    const { providerMetadata: _providerMetadata, ...input } = envelope
    return { ...record, item: { type: "response_item", item: input } }
  }
  return item.type === "turn_started" ||
    item.type === "turn_context" ||
    item.type === "turn_completed" ||
    item.type === "item_started" ||
    item.type === "item_completed" ||
    item.type === "token_count"
    ? record
    : undefined
}

export function isDisplayInput(record: StoredRolloutItem): boolean {
  if (
    record.item.type !== "response_item" ||
    !record.item.item.id.startsWith("input_")
  )
    return false
  const message = record.item.item.item
  const submission = record.item.item.submissionMetadata
  return (
    (message.role === "user" && message.context === undefined) ||
    (message.role === "developer" &&
      message.context?.type === "thread_message" &&
      submission?.content !== undefined &&
      submission.provenance !== undefined)
  )
}

function displayStart(records: readonly StoredRolloutItem[]): {
  index: number
  hasTurnStart: boolean
  hasTurnContext: boolean
} {
  const promptIndex = records.findLastIndex(isDisplayInput)
  const prompt = records[promptIndex]
  if (prompt?.item.type !== "response_item") {
    return { index: 0, hasTurnStart: false, hasTurnContext: false }
  }
  const turnId = prompt.item.item.turnId
  const turnStart = records.findLastIndex(
    (record, index) =>
      index <= promptIndex &&
      record.item.type === "turn_started" &&
      record.item.turnId === turnId,
  )
  const contextIndex = records.findLastIndex(
    (record, index) =>
      index <= promptIndex &&
      record.item.type === "turn_context" &&
      record.item.context.turnId === turnId,
  )
  return {
    index:
      turnStart >= 0
        ? turnStart
        : contextIndex >= 0
          ? contextIndex
          : promptIndex,
    hasTurnStart: turnStart >= 0,
    hasTurnContext: contextIndex >= 0,
  }
}

function lastCacheState(records: readonly StoredRolloutItem[]): {
  completion: StoredRolloutItem | undefined
  context: StoredRolloutItem | undefined
} {
  const completion = records.findLast(
    (record) =>
      record.item.type === "turn_completed" &&
      record.item.outcome === "completed",
  )
  if (completion?.item.type !== "turn_completed") {
    return { completion: undefined, context: undefined }
  }
  const turnId = completion.item.turnId
  const context = records.findLast(
    (record) =>
      record.seq < completion.seq &&
      record.item.type === "turn_context" &&
      record.item.context.turnId === turnId,
  )
  return { completion, context }
}

// Include the owning Turn's start and context before its latest prompt. The
// preceding cache policy can belong to a different Turn and model.
export function selectDisplayWindow(
  records: readonly StoredRolloutItem[],
  beforeSeqExclusive?: number,
): DisplayWindow {
  const visible = records.filter(
    (record) =>
      record.item.type !== "session_meta" &&
      (beforeSeqExclusive === undefined || record.seq < beforeSeqExclusive),
  )
  const { index: start } = displayStart(visible)
  let boundedStart = visible.length
  let bytes = 0
  while (boundedStart > start) {
    const record = visible[boundedStart - 1]
    if (record === undefined) break
    const size = Buffer.byteLength(JSON.stringify(record))
    if (
      boundedStart < visible.length &&
      (visible.length - boundedStart >= displayPageRecords ||
        bytes + size > displayPageBytes)
    )
      break
    bytes += size
    boundedStart -= 1
  }
  const selected = visible.slice(boundedStart)
  const preceding = visible.slice(0, boundedStart)
  const supplemental = new Map<number, StoredRolloutItem>()
  const add = (record: StoredRolloutItem | undefined) => {
    if (record !== undefined && record.seq < (selected[0]?.seq ?? 0)) {
      supplemental.set(record.seq, record)
    }
  }
  if (!selected.some((record) => record.item.type === "token_count")) {
    add(preceding.findLast((record) => record.item.type === "token_count"))
  }
  if (!selected.some((record) => record.item.type === "turn_context")) {
    add(preceding.findLast((record) => record.item.type === "turn_context"))
  }
  const first = selected[0]?.item
  const turnId =
    first === undefined
      ? undefined
      : first.type === "response_item"
        ? first.item.turnId
        : first.type === "turn_context"
          ? first.context.turnId
          : "turnId" in first
            ? first.turnId
            : undefined
  if (turnId !== undefined) {
    add(
      preceding.findLast(
        ({ item }) => item.type === "turn_started" && item.turnId === turnId,
      ),
    )
    add(
      preceding.findLast(
        ({ item }) =>
          item.type === "turn_context" && item.context.turnId === turnId,
      ),
    )
  }
  const cache = lastCacheState(visible)
  add(cache.completion)
  add(cache.context)
  return {
    records: selected,
    lookbehind: [...supplemental.values()].sort((a, b) => a.seq - b.seq),
    hasEarlier: preceding.length > 0,
  }
}
