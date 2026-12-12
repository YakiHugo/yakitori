import type { ResponseItemEnvelope } from "../../core/rollout.ts"
import {
  type JsonObject,
  MISSING_TOOL_RESULT_TEXT,
} from "../../kernel/index.ts"
import type {
  ModelAssistantMessage,
  ModelMessage,
  ModelToolCallBlock,
  ModelToolResultMessage,
} from "./model.ts"
import {
  ModelHistoryScopeError,
  projectCompactionSummary,
} from "./model-native.ts"

// Messages APIs carry all output from one sampling attempt in one assistant
// message. Durable history stays append-only even when tools finish between
// streamed output items; grouping belongs to this wire projection.
export function groupModelResponses(
  messages: readonly ModelMessage[],
): Exclude<ModelMessage, { role: "compaction" }>[] {
  const groups = new Map<string, ModelAssistantMessage>()
  for (const message of messages) {
    if (message.role !== "assistant" || message.response === undefined) continue
    const id = message.response.attemptId
    const previous = groups.get(id)
    if (
      previous !== undefined &&
      JSON.stringify(previous.response) !== JSON.stringify(message.response)
    ) {
      throw new Error("Model output changed its sampling attempt identity.")
    }
    groups.set(
      id,
      previous === undefined
        ? message
        : {
            ...previous,
            content: [...previous.content, ...message.content],
            ...(previous.native === undefined && message.native === undefined
              ? {}
              : {
                  native: [
                    ...(previous.native ?? []),
                    ...(message.native ?? []),
                  ],
                }),
          },
    )
  }
  const emitted = new Set<string>()
  return messages.flatMap((entry) => {
    const message = projectCompactionSummary(entry)
    if (message.role === "compaction")
      throw new ModelHistoryScopeError(
        "This wire adapter cannot replay opaque compaction.",
      )
    if (message.role !== "assistant" || message.response === undefined)
      return [message]
    const id = message.response.attemptId
    if (emitted.has(id)) return []
    emitted.add(id)
    const group = groups.get(id)
    if (group === undefined) throw new Error("Missing model response group.")
    return [group]
  })
}

export function envelope(
  turnId: string,
  item: ModelMessage,
  providerMetadata?: JsonObject,
  id = `message_${globalThis.crypto.randomUUID()}`,
): ResponseItemEnvelope {
  return {
    id,
    turnId,
    createdAt: new Date().toISOString(),
    item,
    ...(providerMetadata === undefined ? {} : { providerMetadata }),
  }
}

// A child must still detect changes to files seen by its parent. Keep the
// revision and aliases without granting full-read formatting equivalence.
export function inheritedModelMessage(item: ModelMessage): ModelMessage {
  if (item.role !== "tool" || item.fileObservations === undefined) return item
  return {
    ...item,
    fileObservations: item.fileObservations.map((grant) => {
      if (grant.kind === "delete" || grant.kind === "invalidate") return grant
      const { path, aliases, sha256 } = grant
      return {
        path,
        kind: "ranged_read" as const,
        complete: false,
        ...(sha256 === undefined ? {} : { sha256 }),
        ...(aliases === undefined ? {} : { aliases }),
      }
    }),
  }
}

export function historyMessageForRequest({
  item,
  submissionMetadata,
}: ResponseItemEnvelope): ModelMessage {
  return submissionMetadata?.metadata?.inheritedFromThreadId === undefined
    ? item
    : inheritedModelMessage(item)
}

export function completeToolCallHistory(
  messages: readonly ModelMessage[],
  exposes: (name: string) => boolean,
): readonly ModelMessage[] {
  const completed: ModelMessage[] = []
  let pending: Array<
    Readonly<{ id: string; toolKind: ModelToolCallBlock["toolKind"] }>
  > = []
  const flushMissing = () => {
    completed.push(
      ...pending.map(({ id: toolCallId, toolKind }) => ({
        role: "tool" as const,
        toolCallId,
        content: [{ type: "text" as const, text: MISSING_TOOL_RESULT_TEXT }],
        isError: true,
        ...(toolKind === "tool_search" ? { toolSearch: { tools: [] } } : {}),
      })),
    )
    pending = []
  }
  for (const message of messages) {
    if (
      message.role === "tool" &&
      pending.some(({ id }) => id === message.toolCallId)
    ) {
      completed.push(replayToolResult(message, exposes))
      pending = pending.filter(({ id }) => id !== message.toolCallId)
      continue
    }
    if (message.role === "tool") continue
    if (message.role !== "assistant" && pending.length > 0) flushMissing()
    completed.push(message)
    if (message.role === "assistant") {
      pending.push(
        ...message.content.flatMap((block) =>
          block.type === "tool_call"
            ? [{ id: block.id, toolKind: block.toolKind }]
            : [],
        ),
      )
    }
  }
  if (pending.length > 0) flushMissing()
  return completed
}

// Native discovery results advertise callable tools on replay. Preserve the
// exact historical schemas of available tools, even after a catalog refresh.
function replayToolResult(
  message: ModelToolResultMessage,
  exposes: (name: string) => boolean,
): ModelToolResultMessage {
  if (message.toolSearch === undefined) return message
  const tools = message.toolSearch.tools.filter(({ name }) => exposes(name))
  if (tools.length === message.toolSearch.tools.length) return message
  const toolSearch = { tools }
  return {
    ...message,
    toolSearch,
    content: [{ type: "text", text: JSON.stringify(toolSearch) }],
  }
}
