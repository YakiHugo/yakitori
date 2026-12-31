import type {
  CompletedExecutionItem,
  StartedExecutionItem,
} from "../kernel/events.ts"
import type { StoredRolloutItem } from "./rollout.ts"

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
