import {
  EventType,
  isJsonObject,
  isKernelEvent,
  isModelMessage,
  isModelSelection,
  isSessionConfigurationSnapshot,
  isTokenUsage,
  isTurnCompletion,
  isTurnMetrics,
} from "../kernel/events.ts"
import { isStorageKey } from "../kernel/ids.ts"
import { isThreadMessageProvenance } from "../protocol/input-queue.ts"
import type {
  HistoryPosition,
  ResponseItemEnvelope,
  RolloutItem,
  StoredRolloutItem,
  ThreadMetadata,
} from "./rollout.ts"
import { isInputContent } from "./user-input.ts"

export type RolloutSegment = Readonly<{
  rolloutId: string
  sessionMeta: StoredRolloutItem & {
    item: Extract<RolloutItem, { type: "session_meta" }>
  }
  position?: HistoryPosition
}>

export function requireThreadId(threadId: string): void {
  if (!isStorageKey(threadId)) {
    throw new Error("Thread id contains unsupported characters.")
  }
}

export function normalizeMetadata(metadata: ThreadMetadata): ThreadMetadata {
  const copy = structuredClone(metadata)
  requireThreadId(copy.id)
  requireThreadId(copy.rolloutId)
  return copy
}

export class InvalidThreadMetadataError extends Error {
  constructor(threadId: string, options?: ErrorOptions) {
    super(`Thread ${threadId} has invalid metadata.`, options)
  }
}

export function isThreadMetadata(value: unknown): value is ThreadMetadata {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, [
      "id",
      "rolloutId",
      "conversationId",
      "createdAt",
      "updatedAt",
      "title",
      "workingDirectory",
      "gitInfo",
      "projectId",
      "mateId",
      "mateRevisionId",
      "parentThreadId",
      "forkedFromTurnId",
      "historyBase",
      "previousRolloutId",
      "metadata",
    ]) &&
    isStorageKey(value.id) &&
    isStorageKey(value.rolloutId) &&
    typeof value.conversationId === "string" &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string" &&
    optionalString(value.title) &&
    optionalString(value.workingDirectory) &&
    (value.gitInfo === undefined || isGitInfo(value.gitInfo)) &&
    optionalString(value.projectId) &&
    optionalString(value.mateId) &&
    optionalString(value.mateRevisionId) &&
    optionalString(value.parentThreadId) &&
    optionalString(value.forkedFromTurnId) &&
    (value.historyBase === undefined || isHistoryPosition(value.historyBase)) &&
    (value.previousRolloutId === undefined ||
      isStorageKey(value.previousRolloutId)) &&
    (value.metadata === undefined || isJsonObject(value.metadata))
  )
}

export function isJsonlThreadMetadata(value: unknown): value is ThreadMetadata {
  return isThreadMetadata(value) && hasJsonlPosition(value)
}

function hasJsonlPosition(metadata: ThreadMetadata): boolean {
  return (
    metadata.historyBase === undefined ||
    metadata.historyBase.endByteOffset !== undefined
  )
}

function isGitInfo(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ["sha", "branch", "originUrl"]) &&
    optionalString(value.sha) &&
    optionalString(value.branch) &&
    optionalString(value.originUrl) &&
    (value.sha !== undefined ||
      value.branch !== undefined ||
      value.originUrl !== undefined)
  )
}

export function parseRolloutLine(line: string): StoredRolloutItem {
  const value = normalizeStoredModelContent(JSON.parse(line))
  if (!isJsonlStoredRolloutItem(value)) {
    throw new Error("Rollout contains an invalid item.")
  }
  return value
}

export function validateRolloutSegment(
  records: readonly StoredRolloutItem[],
  segment: RolloutSegment,
): void {
  const metadata = segment.sessionMeta.item.metadata
  const startSeq = metadata.historyBase?.endSeqExclusive ?? 1
  let expectedSeq: number | undefined
  for (const record of records) {
    if (record.item.type === "session_meta") {
      if (expectedSeq !== undefined || record.seq !== 0) {
        throw new Error(
          `Rollout ${segment.rolloutId} has invalid local ordering.`,
        )
      }
      expectedSeq = startSeq
      continue
    }
    if (
      record.rolloutId !== segment.rolloutId ||
      record.threadId !== metadata.id ||
      record.seq < startSeq ||
      (expectedSeq !== undefined && record.seq !== expectedSeq) ||
      (segment.position !== undefined &&
        record.seq >= segment.position.endSeqExclusive)
    ) {
      throw new Error(
        `Rollout ${segment.rolloutId} has invalid local ordering.`,
      )
    }
    expectedSeq = record.seq + 1
  }
}

export function normalizeStoredModelContent(value: unknown): unknown {
  if (!isRecord(value) || !isRecord(value.item)) return value
  const rollout = value.item
  const normalizeReasoning = (block: unknown): unknown => {
    if (
      !isRecord(block) ||
      block.type !== "reasoning" ||
      !("representation" in block)
    )
      return block
    const { representation, ...reasoning } = block
    return { ...reasoning, format: reasoning.format ?? representation }
  }
  if (
    rollout.type === "item_completed" &&
    isRecord(rollout.item) &&
    rollout.item.type === "reasoning"
  ) {
    return {
      ...value,
      item: { ...rollout, item: normalizeReasoning(rollout.item) },
    }
  }
  const normalize = (envelope: unknown): unknown => {
    if (!isRecord(envelope) || !isRecord(envelope.item)) return envelope
    const message = envelope.item
    if (message.role === "assistant" && Array.isArray(message.content)) {
      return {
        ...envelope,
        item: { ...message, content: message.content.map(normalizeReasoning) },
      }
    }
    if (message.role === "tool" && typeof message.content === "string") {
      const { images, documents, ...tool } = message
      if (
        (images !== undefined && !Array.isArray(images)) ||
        (documents !== undefined && !Array.isArray(documents))
      )
        return envelope
      if (
        (images ?? []).some(
          (block: unknown) => !isRecord(block) || block.type !== "image",
        ) ||
        (documents ?? []).some(
          (block: unknown) => !isRecord(block) || block.type !== "document",
        )
      )
        return envelope
      // The old format already lost interleaving; preserve its actual text,
      // images, documents order without guessing or rewriting stored bytes.
      const canonical = {
        ...tool,
        content: [
          { type: "text", text: message.content },
          ...(images ?? []),
          ...(documents ?? []),
        ],
      }
      return isModelMessage(canonical)
        ? { ...envelope, item: canonical }
        : envelope
    }
    if (
      message.role !== "user" ||
      !Array.isArray(message.images) ||
      !message.images.every(
        (block) => isRecord(block) && block.type === "image",
      ) ||
      !Array.isArray(message.content) ||
      !message.content.every(
        (block) => isRecord(block) && block.type === "text",
      )
    )
      return envelope
    const { images, ...user } = message
    // Validate the original text-only portion as well as the combined result.
    // Mixed new content plus a legacy side array is ambiguous and stays invalid.
    if (!isModelMessage(user)) return envelope
    const canonical = { ...user, content: [...message.content, ...images] }
    return isModelMessage(canonical)
      ? { ...envelope, item: canonical }
      : envelope
  }
  if (rollout.type === "response_item" || rollout.type === "agent_message") {
    return { ...value, item: { ...rollout, item: normalize(rollout.item) } }
  }
  if (rollout.type === "compacted" && Array.isArray(rollout.replacement)) {
    return {
      ...value,
      item: { ...rollout, replacement: rollout.replacement.map(normalize) },
    }
  }
  return value
}

export function isStoredRolloutItem(
  value: unknown,
): value is StoredRolloutItem {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ["threadId", "rolloutId", "seq", "createdAt", "item"]) &&
    isStorageKey(value.threadId) &&
    isStorageKey(value.rolloutId) &&
    typeof value.seq === "number" &&
    Number.isSafeInteger(value.seq) &&
    value.seq >= 0 &&
    typeof value.createdAt === "string" &&
    isRolloutItem(value.item)
  )
}

export function isJsonlStoredRolloutItem(
  value: unknown,
): value is StoredRolloutItem {
  return (
    isStoredRolloutItem(value) &&
    (value.item.type !== "session_meta" ||
      hasJsonlPosition(value.item.metadata))
  )
}

function isRolloutItem(value: unknown): value is RolloutItem {
  if (!isRecord(value) || typeof value.type !== "string") return false
  if (value.type === "session_meta") {
    return (
      hasOnlyKeys(value, ["type", "metadata"]) &&
      isThreadMetadata(value.metadata)
    )
  }
  if (value.type === "response_item") {
    return hasOnlyKeys(value, ["type", "item"]) && isResponseItem(value.item)
  }
  if (value.type === "turn_context") {
    return (
      hasOnlyKeys(value, ["type", "context"]) &&
      isRecord(value.context) &&
      hasOnlyKeys(value.context, ["turnId", "configuration", "selection"]) &&
      typeof value.context.turnId === "string" &&
      isSessionConfigurationSnapshot(value.context.configuration) &&
      isModelSelection(value.context.selection)
    )
  }
  if (value.type === "model_context") {
    return (
      hasOnlyKeys(value, ["type", "settings"]) &&
      isRecord(value.settings) &&
      hasOnlyKeys(value.settings, ["provider", "model", "compactionHash"]) &&
      typeof value.settings.provider === "string" &&
      value.settings.provider.length > 0 &&
      typeof value.settings.model === "string" &&
      value.settings.model.length > 0 &&
      (value.settings.compactionHash === undefined ||
        typeof value.settings.compactionHash === "string")
    )
  }
  if (
    value.type === "thread_message_admitted" ||
    value.type === "thread_message_consumed"
  ) {
    const base = [
      "type",
      "sourceThreadId",
      "sourceRequestId",
      "submissionId",
      "targetTurnId",
      "inputItemId",
    ]
    if (
      ![
        value.sourceThreadId,
        value.sourceRequestId,
        value.submissionId,
        value.targetTurnId,
        value.inputItemId,
      ].every((id) => typeof id === "string" && id.trim().length > 0)
    )
      return false
    if (value.type === "thread_message_consumed")
      return hasOnlyKeys(value, base)
    return (
      hasOnlyKeys(value, [
        ...base,
        "requestFingerprint",
        "input",
        "delivery",
      ]) &&
      typeof value.requestFingerprint === "string" &&
      /^[a-f0-9]{64}$/.test(value.requestFingerprint) &&
      (value.delivery === "started" || value.delivery === "steered") &&
      isRecord(value.input) &&
      hasOnlyKeys(value.input, [
        "submissionId",
        "content",
        "provenance",
        "source",
        "purpose",
        "modelSelection",
        "metadata",
        "parentInputId",
      ]) &&
      value.input.submissionId === value.submissionId &&
      isInputSource(value.input.source) &&
      isInputPurpose(value.input.purpose) &&
      isThreadMessageProvenance(value.input.provenance) &&
      value.input.provenance.sourceThreadId === value.sourceThreadId &&
      value.input.provenance.sourceRequestId === value.sourceRequestId &&
      isInputContent(value.input.content) &&
      value.input.content.attachments.length === 0 &&
      (value.input.content.references?.length ?? 0) === 0 &&
      (value.input.modelSelection === undefined ||
        isModelSelection(value.input.modelSelection)) &&
      (value.input.metadata === undefined ||
        isJsonObject(value.input.metadata)) &&
      optionalString(value.input.parentInputId)
    )
  }
  if (value.type === "turn_started") {
    return (
      hasOnlyKeys(value, [
        "type",
        "turnId",
        "inputItemId",
        "requestFingerprint",
        "source",
        "purpose",
      ]) &&
      typeof value.turnId === "string" &&
      (value.purpose === "continuation"
        ? value.inputItemId === undefined && value.source === "runtime"
        : typeof value.inputItemId === "string") &&
      isInputSource(value.source) &&
      isInputPurpose(value.purpose) &&
      (value.requestFingerprint === undefined ||
        typeof value.requestFingerprint === "string")
    )
  }
  if (value.type === "auxiliary_usage") {
    return (
      hasOnlyKeys(value, [
        "type",
        "source",
        "occurredAt",
        "requestId",
        "provider",
        "model",
        "usage",
      ]) &&
      value.source === "session_title" &&
      typeof value.occurredAt === "string" &&
      Number.isFinite(Date.parse(value.occurredAt)) &&
      typeof value.requestId === "string" &&
      value.requestId.length > 0 &&
      typeof value.provider === "string" &&
      value.provider.length > 0 &&
      typeof value.model === "string" &&
      value.model.length > 0 &&
      isTokenUsage(value.usage)
    )
  }
  if (value.type === "model_attempt") {
    const attempt = value.attempt
    return (
      hasOnlyKeys(value, ["type", "turnId", "attempt"]) &&
      typeof value.turnId === "string" &&
      isRecord(attempt) &&
      hasOnlyKeys(attempt, [
        "origin",
        "wireApi",
        "outcome",
        "providerResponseId",
        "providerRequestId",
        "responseMetadata",
        "stopReason",
        "rawStopReason",
        "lengthReason",
        "incompleteToolCalls",
        "usage",
        "error",
      ]) &&
      isRecord(attempt.origin) &&
      isModelMessage({
        role: "assistant",
        content: [],
        response: attempt.origin,
      }) &&
      typeof attempt.wireApi === "string" &&
      ["completed", "failed", "retry", "cancelled"].includes(
        String(attempt.outcome),
      ) &&
      [
        "providerResponseId",
        "providerRequestId",
        "stopReason",
        "rawStopReason",
      ].every(
        (key) => attempt[key] === undefined || typeof attempt[key] === "string",
      ) &&
      (attempt.lengthReason === undefined ||
        ["output", "context", "unknown"].includes(
          String(attempt.lengthReason),
        )) &&
      (attempt.incompleteToolCalls === undefined ||
        typeof attempt.incompleteToolCalls === "boolean") &&
      (attempt.responseMetadata === undefined ||
        isModelMessage({
          role: "assistant",
          content: [],
          native: [attempt.responseMetadata],
        })) &&
      (attempt.usage === undefined ||
        (isRecord(attempt.usage) &&
          hasOnlyKeys(attempt.usage, [
            "inputTokens",
            "outputTokens",
            "cacheReadInputTokens",
            "cacheWriteInputTokens",
            "activeContextTokens",
            "rolloutBudgetUnits",
          ]) &&
          Object.values(attempt.usage).every(
            (value) =>
              typeof value === "number" && Number.isFinite(value) && value >= 0,
          ))) &&
      (attempt.error === undefined || isRolloutError(attempt.error))
    )
  }
  if (value.type === "turn_usage") {
    return (
      hasOnlyKeys(value, ["type", "turnId", "usage"]) &&
      typeof value.turnId === "string" &&
      isTokenUsage(value.usage)
    )
  }
  if (value.type === "turn_completed") {
    return (
      hasOnlyKeys(value, [
        "type",
        "turnId",
        "outcome",
        "lastRequestStartedAt",
        "completion",
        "usage",
        "metrics",
        "error",
      ]) &&
      typeof value.turnId === "string" &&
      (value.outcome === "completed" ||
        value.outcome === "failed" ||
        value.outcome === "interrupted") &&
      (value.lastRequestStartedAt === undefined ||
        (typeof value.lastRequestStartedAt === "string" &&
          !Number.isNaN(Date.parse(value.lastRequestStartedAt)) &&
          new Date(value.lastRequestStartedAt).toISOString() ===
            value.lastRequestStartedAt)) &&
      (value.completion === undefined ||
        (value.outcome === "completed" &&
          isTurnCompletion(value.completion))) &&
      (value.usage === undefined || isTokenUsage(value.usage)) &&
      (value.metrics === undefined || isTurnMetrics(value.metrics)) &&
      (value.error === undefined || isRolloutError(value.error))
    )
  }
  if (value.type === "agent_status") {
    return (
      hasOnlyKeys(value, ["type", "status", "error"]) &&
      value.status === "errored" &&
      typeof value.error === "string"
    )
  }
  if (value.type === "agent_message") {
    return (
      hasOnlyKeys(value, ["type", "messageId", "item"]) &&
      typeof value.messageId === "string" &&
      isResponseItem(value.item)
    )
  }
  if (value.type === "item_started" || value.type === "item_completed") {
    return (
      hasOnlyKeys(value, ["type", "turnId", "item"]) &&
      typeof value.turnId === "string" &&
      isKernelEvent({
        type:
          value.type === "item_started"
            ? EventType.ItemStarted
            : EventType.ItemCompleted,
        data: { turnId: value.turnId, item: value.item },
      })
    )
  }
  if (value.type === "world_state") {
    return (
      hasOnlyKeys(value, ["type", "turnId", "full", "state"]) &&
      typeof value.turnId === "string" &&
      typeof value.full === "boolean" &&
      isJsonObject(value.state)
    )
  }
  if (value.type === "compacted") {
    return (
      hasOnlyKeys(value, ["type", "turnId", "replacement", "summary"]) &&
      typeof value.turnId === "string" &&
      typeof value.summary === "string" &&
      Array.isArray(value.replacement) &&
      value.replacement.every(isResponseItem)
    )
  }
  if (value.type === "token_count") {
    return (
      hasOnlyKeys(value, [
        "type",
        "turnId",
        "activeContextTokens",
        "autoCompactPrefillTokens",
        "autoCompactPrefillEstimated",
        "historyAnchorItemId",
        "historyAnchorTokens",
        "provider",
        "model",
        "capacityTokens",
      ]) &&
      typeof value.turnId === "string" &&
      typeof value.activeContextTokens === "number" &&
      Number.isSafeInteger(value.activeContextTokens) &&
      value.activeContextTokens >= 0 &&
      (value.autoCompactPrefillTokens === undefined ||
        (typeof value.autoCompactPrefillTokens === "number" &&
          Number.isSafeInteger(value.autoCompactPrefillTokens) &&
          value.autoCompactPrefillTokens >= 0)) &&
      (value.autoCompactPrefillEstimated === undefined ||
        typeof value.autoCompactPrefillEstimated === "boolean") &&
      (value.historyAnchorTokens === undefined ||
        (typeof value.historyAnchorTokens === "number" &&
          Number.isSafeInteger(value.historyAnchorTokens) &&
          value.historyAnchorTokens >= 0)) &&
      (value.historyAnchorItemId === undefined ||
        typeof value.historyAnchorItemId === "string") &&
      (value.provider === undefined || typeof value.provider === "string") &&
      (value.model === undefined || typeof value.model === "string") &&
      (value.capacityTokens === undefined ||
        (typeof value.capacityTokens === "number" &&
          Number.isSafeInteger(value.capacityTokens) &&
          value.capacityTokens >= 0))
    )
  }
  return false
}

function isResponseItem(value: unknown): value is ResponseItemEnvelope {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, [
      "id",
      "turnId",
      "createdAt",
      "item",
      "providerMetadata",
      "submissionMetadata",
      "historyOutputBudget",
      "toolContentBlockCount",
    ]) &&
    typeof value.id === "string" &&
    typeof value.turnId === "string" &&
    typeof value.createdAt === "string" &&
    isModelMessage(value.item) &&
    (value.toolContentBlockCount === undefined ||
      (typeof value.toolContentBlockCount === "number" &&
        Number.isSafeInteger(value.toolContentBlockCount) &&
        value.toolContentBlockCount >= 0 &&
        value.item.role === "tool" &&
        value.toolContentBlockCount <= value.item.content.length)) &&
    (value.historyOutputBudget === undefined ||
      (isRecord(value.historyOutputBudget) &&
        hasOnlyKeys(value.historyOutputBudget, ["maxBytes", "maxLines"]) &&
        [
          value.historyOutputBudget.maxBytes,
          value.historyOutputBudget.maxLines,
        ].every(
          (limit) =>
            typeof limit === "number" &&
            Number.isSafeInteger(limit) &&
            limit >= 0,
        ))) &&
    (value.providerMetadata === undefined ||
      isJsonObject(value.providerMetadata)) &&
    (value.submissionMetadata === undefined ||
      isSubmissionMetadata(value.submissionMetadata))
  )
}

function isSubmissionMetadata(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, [
      "content",
      "modelSelection",
      "parentInputId",
      "metadata",
      "requestFingerprint",
      "provenance",
      "source",
      "purpose",
    ]) &&
    (value.provenance === undefined ||
      isThreadMessageProvenance(value.provenance)) &&
    isInputSource(value.source) &&
    isInputPurpose(value.purpose) &&
    (value.content === undefined || isInputContent(value.content)) &&
    (value.modelSelection === undefined ||
      isModelSelection(value.modelSelection)) &&
    optionalString(value.parentInputId) &&
    (value.requestFingerprint === undefined ||
      (typeof value.requestFingerprint === "string" &&
        /^[a-f0-9]{64}$/.test(value.requestFingerprint))) &&
    (value.metadata === undefined || isJsonObject(value.metadata))
  )
}

function isRolloutError(
  value: unknown,
): value is import("../kernel/index.ts").KernelError {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ["message", "code", "details"]) &&
    typeof value.message === "string" &&
    optionalString(value.code) &&
    (value.details === undefined || isJsonObject(value.details))
  )
}

function isHistoryPosition(value: unknown): value is HistoryPosition {
  return (
    isRecord(value) &&
    isStorageKey(value.rolloutId) &&
    Number.isInteger(value.endSeqExclusive) &&
    Number(value.endSeqExclusive) >= 1 &&
    (value.endByteOffset === undefined ||
      (Number.isSafeInteger(value.endByteOffset) &&
        Number(value.endByteOffset) > 0))
  )
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return Object.keys(value).every((key) => keys.includes(key))
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string"
}

function isInputSource(value: unknown): boolean {
  return (
    value === undefined ||
    value === "human" ||
    value === "agent" ||
    value === "runtime"
  )
}

function isInputPurpose(value: unknown): boolean {
  return (
    value === undefined ||
    value === "message" ||
    value === "task" ||
    value === "question_answer" ||
    value === "continuation"
  )
}
