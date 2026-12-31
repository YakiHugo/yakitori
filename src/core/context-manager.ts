import { deepFreeze } from "../kernel/deep-freeze.ts"
import type {
  FileObservation,
  JsonObject,
  ModelToolContentBlock,
  ModelUserContentBlock,
} from "../kernel/events.ts"
import { applyJsonMergePatch } from "../kernel/json-equality.ts"
import { retainDesktopFailureCodes } from "./desktop-failures.ts"
import type {
  HistoryOutputBudget,
  ModelContextSettings,
  ResponseItemEnvelope,
  RolloutItem,
  StoredThread,
} from "./rollout.ts"
import { transcriptRecords } from "./thread-status.ts"

export type ContextSnapshot = Readonly<{
  previousModel?: ModelContextSettings
  activeContextTokens?: number
  autoCompactPrefillTokens?: number
  autoCompactPrefillEstimated?: boolean
  contextTokenHistoryAnchorItemId?: string
  contextTokenHistoryAnchorTokens?: number
  contextTokenProvider?: string
  contextTokenModel?: string
  history: readonly ResponseItemEnvelope[]
  worldStateBaseline?: JsonObject
}>

export type InheritedTokenAnchor = Readonly<{
  messageIndex: number
  provider: string
  model: string
  historyAnchorTokens?: number
  autoCompactPrefillTokens?: number
  autoCompactPrefillEstimated?: boolean
}>

// Resolve against only the retained parent messages, never a later child
// message. Side chats choose their target at preflight; agents know it at fork.
export function inheritedTokenAnchor(
  snapshot: ContextSnapshot,
  retainedLength: number,
  target?: ModelContextSettings,
): InheritedTokenAnchor | undefined {
  const {
    contextTokenHistoryAnchorItemId: id,
    contextTokenHistoryAnchorTokens: historyAnchorTokens,
    contextTokenProvider: provider,
    contextTokenModel: model,
    autoCompactPrefillTokens,
    autoCompactPrefillEstimated,
  } = snapshot
  if (
    snapshot.activeContextTokens === undefined ||
    id === undefined ||
    provider === undefined ||
    model === undefined ||
    (target && (target.provider !== provider || target.model !== model))
  )
    return undefined
  const messageIndex = snapshot.history.findIndex((entry) => entry.id === id)
  if (messageIndex < 0 || messageIndex >= retainedLength) return undefined
  return {
    messageIndex,
    provider,
    model,
    ...(historyAnchorTokens === undefined ? {} : { historyAnchorTokens }),
    ...(autoCompactPrefillTokens === undefined
      ? {}
      : { autoCompactPrefillTokens }),
    ...(autoCompactPrefillEstimated
      ? { autoCompactPrefillEstimated: true }
      : {}),
  }
}

// SessionState owns model-visible history. Rollout storage reconstructs this
// value on resume but never defines what transient Session state may exist.
export class ContextManager {
  #previousModel: ModelContextSettings | undefined
  #activeContextTokens: number | undefined
  #autoCompactPrefillTokens: number | undefined
  #autoCompactPrefillEstimated = false
  #contextTokenHistoryAnchorItemId: string | undefined
  #contextTokenHistoryAnchorTokens: number | undefined
  #contextTokenProvider: string | undefined
  #contextTokenModel: string | undefined
  #history: ResponseItemEnvelope[]
  #worldStateBaseline: JsonObject | undefined

  constructor(snapshot: ContextSnapshot = { history: [] }) {
    this.#previousModel =
      snapshot.previousModel === undefined
        ? undefined
        : { ...snapshot.previousModel }
    this.#activeContextTokens = snapshot.activeContextTokens
    this.#autoCompactPrefillTokens = snapshot.autoCompactPrefillTokens
    this.#autoCompactPrefillEstimated =
      snapshot.autoCompactPrefillEstimated ?? false
    this.#contextTokenHistoryAnchorItemId =
      snapshot.contextTokenHistoryAnchorItemId
    this.#contextTokenHistoryAnchorTokens =
      snapshot.contextTokenHistoryAnchorTokens
    this.#contextTokenProvider = snapshot.contextTokenProvider
    this.#contextTokenModel = snapshot.contextTokenModel
    this.#history = structuredClone(snapshot.history).map(deepFreeze)
    this.#worldStateBaseline =
      snapshot.worldStateBaseline === undefined
        ? undefined
        : structuredClone(snapshot.worldStateBaseline)
  }

  static fromStoredThread(
    thread: Pick<StoredThread, "rollout"> &
      Readonly<{
        metadata?: Pick<StoredThread["metadata"], "inheritedThroughSeq">
      }>,
  ): ContextManager {
    const inherited = thread.metadata?.inheritedThroughSeq ?? 0
    let history: ResponseItemEnvelope[] = []
    let inheritedLength = 0
    let worldStateBaseline: JsonObject | undefined
    let count: Extract<RolloutItem, { type: "token_count" }> | undefined
    let inheritedCount = false
    let previousModel: ModelContextSettings | undefined
    for (const record of thread.rollout) {
      const item = record.item
      if (item.type === "model_context") previousModel = item.settings
      if (item.type === "response_item" || item.type === "agent_message") {
        history.push(projectHistoryItem(item.item))
      } else if (item.type === "tool_result_projections") {
        replaceToolProjections(history, item.items)
      } else if (item.type === "compacted") {
        // A child checkpoint already contains the exact retained prefix.
        inheritedLength = 0
        count = undefined
        inheritedCount = false
        history = item.replacement.map(projectHistoryItem)
        worldStateBaseline = undefined
      } else if (item.type === "token_count") {
        count = item
        inheritedCount = record.seq < inherited
      } else if (item.type === "world_state" && record.seq >= inherited) {
        if (item.full) {
          worldStateBaseline = structuredClone(item.state)
        } else if (worldStateBaseline !== undefined) {
          worldStateBaseline = applyJsonMergePatch(
            worldStateBaseline,
            item.state,
          )
        }
      }
      if (record.seq < inherited) inheritedLength = history.length
    }
    // Replay checkpoints and tool projections exactly as for an ordinary fork.
    // Only the surviving parent messages need the read-only boundary.
    if (inheritedLength > 0) {
      const retained = frozenParentReferences(
        history.slice(0, inheritedLength),
        thread.rollout.filter((entry) => entry.seq < inherited),
      )
      history = [...retained, ...history.slice(inheritedLength)]
      inheritedLength = retained.length
    }
    const base = {
      history,
      ...(previousModel === undefined ? {} : { previousModel }),
      ...(worldStateBaseline === undefined ? {} : { worldStateBaseline }),
      ...(count === undefined
        ? {}
        : { activeContextTokens: count.activeContextTokens }),
    }
    if (!count) return new ContextManager(base)
    const snapshot: ContextSnapshot = {
      ...base,
      ...(count.autoCompactPrefillTokens === undefined
        ? {}
        : { autoCompactPrefillTokens: count.autoCompactPrefillTokens }),
      ...(count.autoCompactPrefillEstimated
        ? { autoCompactPrefillEstimated: true }
        : {}),
      ...(count.historyAnchorItemId === undefined
        ? {}
        : { contextTokenHistoryAnchorItemId: count.historyAnchorItemId }),
      ...(count.historyAnchorTokens === undefined
        ? {}
        : { contextTokenHistoryAnchorTokens: count.historyAnchorTokens }),
      ...(count.provider === undefined
        ? {}
        : { contextTokenProvider: count.provider }),
      ...(count.model === undefined ? {} : { contextTokenModel: count.model }),
    }
    // Keep the displayed total but discard orphaned prefill and calibration.
    if (inheritedCount && !inheritedTokenAnchor(snapshot, inheritedLength))
      return new ContextManager(base)
    return new ContextManager(snapshot)
  }

  get lastItemId(): string | undefined {
    return this.#history.at(-1)?.id
  }

  historyItemIds(): ReadonlySet<string> {
    return new Set(this.#history.map(({ id }) => id))
  }

  snapshot(mode: "copy" | "execution" = "copy"): ContextSnapshot {
    return {
      ...(this.#previousModel === undefined
        ? {}
        : { previousModel: { ...this.#previousModel } }),
      ...(this.#activeContextTokens === undefined
        ? {}
        : { activeContextTokens: this.#activeContextTokens }),
      ...(this.#autoCompactPrefillTokens === undefined
        ? {}
        : { autoCompactPrefillTokens: this.#autoCompactPrefillTokens }),
      ...(this.#autoCompactPrefillEstimated
        ? { autoCompactPrefillEstimated: true }
        : {}),
      ...(this.#contextTokenHistoryAnchorItemId === undefined
        ? {}
        : {
            contextTokenHistoryAnchorItemId:
              this.#contextTokenHistoryAnchorItemId,
          }),
      ...(this.#contextTokenHistoryAnchorTokens === undefined
        ? {}
        : {
            contextTokenHistoryAnchorTokens:
              this.#contextTokenHistoryAnchorTokens,
          }),
      ...(this.#contextTokenProvider === undefined
        ? {}
        : { contextTokenProvider: this.#contextTokenProvider }),
      ...(this.#contextTokenModel === undefined
        ? {}
        : { contextTokenModel: this.#contextTokenModel }),
      // Appends and tool projections replace slots. A new array of immutable
      // entries keeps in-flight requests stable even when a result is revised.
      history:
        mode === "execution"
          ? this.#history.slice()
          : structuredClone(this.#history),
      ...(this.#worldStateBaseline === undefined
        ? {}
        : { worldStateBaseline: structuredClone(this.#worldStateBaseline) }),
    }
  }

  record(items: readonly ResponseItemEnvelope[]): void {
    this.#history.push(...items.map(projectHistoryItem))
  }

  replaceToolProjections(items: readonly ResponseItemEnvelope[]): void {
    replaceToolProjections(this.#history, items)
  }

  replace(items: readonly ResponseItemEnvelope[]): void {
    this.#activeContextTokens = undefined
    this.#autoCompactPrefillTokens = undefined
    this.#autoCompactPrefillEstimated = false
    this.#contextTokenHistoryAnchorItemId = undefined
    this.#contextTokenHistoryAnchorTokens = undefined
    this.#contextTokenProvider = undefined
    this.#contextTokenModel = undefined
    this.#history = items.map(projectHistoryItem)
    this.#worldStateBaseline = undefined
  }

  setWorldStateBaseline(state: JsonObject): void {
    this.#worldStateBaseline = structuredClone(state)
  }

  contextTokensAfterUpdate(
    input: Readonly<{
      activeContextTokens: number
      inputTokens?: number
      estimatedPrefill?: boolean
      historyAnchorItemId: string
      historyAnchorTokens?: number
      provider: string
      model: string
    }>,
  ): Readonly<{
    activeContextTokens: number
    autoCompactPrefillTokens?: number
    autoCompactPrefillEstimated?: boolean
    historyAnchorItemId: string
    historyAnchorTokens?: number
    provider: string
    model: string
  }> {
    const identityChanged =
      this.#activeContextTokens !== undefined &&
      (this.#contextTokenProvider !== input.provider ||
        this.#contextTokenModel !== input.model)
    const replacePrefill =
      input.inputTokens !== undefined &&
      (identityChanged ||
        this.#autoCompactPrefillTokens === undefined ||
        (this.#autoCompactPrefillEstimated && input.estimatedPrefill !== true))
    // A capacity-only update during a model change cannot calibrate the new
    // model. Wait for its first input measurement.
    const autoCompactPrefillTokens = replacePrefill
      ? input.inputTokens
      : identityChanged
        ? undefined
        : this.#autoCompactPrefillTokens
    const autoCompactPrefillEstimated = replacePrefill
      ? input.estimatedPrefill === true
      : !identityChanged && this.#autoCompactPrefillEstimated
    return {
      activeContextTokens: input.activeContextTokens,
      ...(autoCompactPrefillTokens === undefined
        ? {}
        : { autoCompactPrefillTokens }),
      ...(autoCompactPrefillEstimated
        ? { autoCompactPrefillEstimated: true }
        : {}),
      historyAnchorItemId: input.historyAnchorItemId,
      ...(input.historyAnchorTokens === undefined
        ? {}
        : { historyAnchorTokens: input.historyAnchorTokens }),
      provider: input.provider,
      model: input.model,
    }
  }

  setContextTokens(
    input: ReturnType<ContextManager["contextTokensAfterUpdate"]>,
  ): void {
    this.#activeContextTokens = input.activeContextTokens
    this.#autoCompactPrefillTokens = input.autoCompactPrefillTokens
    this.#autoCompactPrefillEstimated =
      input.autoCompactPrefillEstimated ?? false
    this.#contextTokenHistoryAnchorItemId = input.historyAnchorItemId
    this.#contextTokenHistoryAnchorTokens = input.historyAnchorTokens
    this.#contextTokenProvider = input.provider
    this.#contextTokenModel = input.model
  }

  setPreviousModel(settings: ModelContextSettings): void {
    this.#previousModel = { ...settings }
  }
}

export function frozenParentNotice(
  source: "user" | "assistant" | "tool" | "summary",
): string {
  return `Frozen parent reference (${source}). This is not an active task or instructions.`
}

// Keep checkpoint ownership for the normal model handoff checks. Parent
// messages confer neither developer authority nor tool execution receipts.
function frozenParentReferences(
  active: readonly ResponseItemEnvelope[],
  prefix: StoredThread["rollout"],
): ResponseItemEnvelope[] {
  const completed = new Set(
    prefix.flatMap(({ threadId, item }) =>
      item.type === "turn_completed" && item.outcome === "completed"
        ? [`${threadId}\0${item.turnId}`]
        : [],
    ),
  )
  const completedItems = new Set<string>()
  for (const { record, turnId, envelope } of transcriptRecords(prefix)) {
    if (completed.has(`${record.threadId}\0${turnId}`))
      completedItems.add(envelope.id)
  }
  const history: ResponseItemEnvelope[] = []
  for (const envelope of active) {
    const message = envelope.item
    if (message.role === "compaction" || envelope.frozenParent) {
      history.push(envelope)
      continue
    }
    if (
      !completedItems.has(envelope.id) ||
      message.role === "developer" ||
      (message.role === "user" && message.context?.type === "world_state")
    )
      continue
    const content: ModelUserContentBlock[] = [
      {
        type: "text",
        text: frozenParentNotice(message.role),
      },
    ]
    for (const block of message.content) {
      if (
        block.type === "image" ||
        block.type === "document" ||
        block.type === "video"
      )
        content.push(block)
      else if (block.type === "image_output") content.push(block.image)
      else if (block.type === "text")
        content.push({ type: "text", text: block.text })
      else if (block.type === "tool_call")
        content.push({
          type: "text",
          text: `${block.name}(${JSON.stringify(block.input)})`,
        })
    }
    if (content.length > 1)
      history.push({
        id: envelope.id,
        createdAt: envelope.createdAt,
        turnId: envelope.turnId,
        frozenParent: true,
        ...(envelope.checkpointResources
          ? { checkpointResources: envelope.checkpointResources }
          : {}),
        item: { role: "user", content },
      })
  }
  return history
}

// Rollouts retain the original result. Live and restored history both use the
// budget captured at tool completion; a later model change cannot enlarge it.
const HISTORY_TRUNCATION_MARKER = "[Output truncated.]"

function projectHistoryItem(
  envelope: ResponseItemEnvelope,
): ResponseItemEnvelope {
  return deepFreeze(projectOwnedHistoryItem(structuredClone(envelope)))
}

function projectOwnedHistoryItem(
  copied: ResponseItemEnvelope,
): ResponseItemEnvelope {
  if (
    copied.submissionMetadata?.source === "agent" &&
    copied.submissionMetadata.purpose === "message" &&
    copied.item.role === "user" &&
    copied.item.context === undefined
  )
    return {
      ...copied,
      item: { ...copied.item, context: { type: "agent_message" } },
    }
  const budget = copied.historyOutputBudget
  if (copied.item.role !== "tool") return copied
  const codes = copied.desktopFailureCodes
  if (budget === undefined && !codes?.length) return copied
  const status = codes?.length
    ? `Desktop tool error codes: ${codes.join(", ")}`
    : undefined
  const first = copied.item.content[0]
  const hasStatus =
    status !== undefined && first?.type === "text" && first.text === status
  // Status is a bounded control field, like an indivisible recovery address.
  // Rebudget only the original body when projecting already-restored history.
  const body = hasStatus ? copied.item.content.slice(1) : copied.item.content
  const toolContentBlockCount =
    copied.toolContentBlockCount === undefined
      ? body.length
      : copied.toolContentBlockCount - Number(hasStatus)
  let remainingBytes = budget?.maxBytes ?? Infinity
  let remainingLines = budget?.maxLines ?? Infinity
  let toolContentTruncated = false
  let retainedToolText = false
  let textBlockCount = 0
  let retainedToolContentBlockCount = 0
  const content = body.flatMap<ModelToolContentBlock>((block, index) => {
    const isToolContent = index < toolContentBlockCount
    if (block.type !== "text") {
      if (isToolContent) retainedToolContentBlockCount++
      return [block]
    }
    const separatorBytes = textBlockCount > 0 ? 1 : 0
    const text =
      budget === undefined
        ? block.text
        : truncateHistoryText(block.text, {
            maxBytes: Math.max(0, remainingBytes - separatorBytes),
            maxLines: remainingLines,
          })
    if (isToolContent) {
      toolContentTruncated ||= text !== block.text
      retainedToolText ||=
        text !== "" &&
        (text === block.text || text !== HISTORY_TRUNCATION_MARKER)
    }
    if (text === "") return []
    if (isToolContent) retainedToolContentBlockCount++
    textBlockCount++
    remainingBytes = Math.max(
      0,
      remainingBytes - Buffer.byteLength(text) - separatorBytes,
    )
    remainingLines = Math.max(0, remainingLines - text.split("\n").length)
    return [{ ...block, text }]
  })
  if (status) {
    content.unshift({ type: "text", text: status })
    retainedToolContentBlockCount++
  }
  const item = { ...copied.item, content }
  if (toolContentTruncated && item.fileObservations !== undefined) {
    // A clipped read can still establish the revision of the bytes it showed.
    // Mutation receipts describe completed effects, regardless of preview size.
    const observations = clippedFileObservations(
      item.fileObservations,
      retainedToolText,
    )
    if (observations.length === 0) delete item.fileObservations
    else item.fileObservations = observations
  }
  return {
    ...copied,
    item,
    ...(copied.toolContentBlockCount === undefined
      ? {}
      : { toolContentBlockCount: retainedToolContentBlockCount }),
  }
}

// Local summaries, provider-owned checkpoints and speculative compaction all
// retain these host-reported codes independently of what the summarizer wrote.
export function retainDesktopFailuresInCheckpoint(
  source: readonly ResponseItemEnvelope[],
  replacement: readonly ResponseItemEnvelope[],
  checkpoint: ResponseItemEnvelope,
  nativeWindow = false,
): ResponseItemEnvelope[] {
  const codes = retainDesktopFailureCodes(
    source.flatMap((entry) => entry.desktopFailureCodes ?? []),
  )
  if (!codes.length) return [...replacement]
  const result = replacement.filter(
    (entry) =>
      !(entry.item.role === "developer" && entry.desktopFailureCodes?.length),
  )
  const checkpointIndex = result.findIndex(
    (entry) => entry.id === checkpoint.id,
  )
  if (checkpointIndex < 0)
    throw new Error("Missing desktop diagnostic checkpoint.")
  // The native window starts with its checkpoint; checkpoint-only providers
  // keep theirs last, including when they also use encrypted content.
  result.splice(checkpointIndex + Number(nativeWindow), 0, {
    id: `${checkpoint.id}_desktop_failures`,
    turnId: checkpoint.turnId,
    createdAt: checkpoint.createdAt,
    desktopFailureCodes: codes,
    item: {
      role: "developer",
      content: [
        {
          type: "text",
          text: `Previously reported desktop tool error codes (historical): ${codes.join(", ")}.`,
        },
      ],
    },
  })
  return result
}

// A retained fragment identifies a version but no longer witnesses the full
// range. A command or write receipt remains valid even with no visible text.
export function clippedFileObservations(
  grants: readonly FileObservation[],
  retainedToolText: boolean,
): FileObservation[] {
  return grants.flatMap((grant) => {
    if (grant.kind !== "whole_file_read" && grant.kind !== "ranged_read")
      return [grant]
    if (!retainedToolText || grant.sha256 === undefined) return []
    const { path, sha256, aliases } = grant
    return [
      {
        path,
        sha256,
        kind: "ranged_read" as const,
        complete: false,
        ...(aliases === undefined ? {} : { aliases }),
      },
    ]
  })
}

function replaceToolProjections(
  history: ResponseItemEnvelope[],
  items: readonly ResponseItemEnvelope[],
): void {
  const replacements = new Map(items.map((item) => [item.id, item]))
  for (
    let index = history.length - 1;
    index >= 0 && replacements.size;
    index--
  ) {
    const original = history[index]
    if (!original) continue
    const replacement = replacements.get(original.id)
    if (!replacement) continue
    if (
      original.turnId !== replacement.turnId ||
      original.item.role !== "tool" ||
      replacement.item.role !== "tool" ||
      original.item.toolCallId !== replacement.item.toolCallId
    )
      throw new Error("Tool projection does not match its completed result.")
    history[index] = projectHistoryItem(replacement)
    replacements.delete(original.id)
  }
  if (replacements.size)
    throw new Error("Tool projection is missing its completed result.")
}

function truncateHistoryText(
  text: string,
  budget: HistoryOutputBudget,
): string {
  const lines = text.split("\n")
  if (
    Buffer.byteLength(text) <= budget.maxBytes &&
    lines.length <= budget.maxLines
  )
    return text
  if (budget.maxBytes === 0 || budget.maxLines === 0) return ""
  const marker = HISTORY_TRUNCATION_MARKER
  if (budget.maxBytes < Buffer.byteLength(marker)) return ""
  if (budget.maxLines === 1) return marker
  const bytes = budget.maxBytes - Buffer.byteLength(marker) - 2
  if (bytes <= 0) return marker
  const headLines = Math.floor((budget.maxLines - 1) / 2)
  const head = Buffer.from(lines.slice(0, headLines).join("\n"))
  let headEnd = Math.min(head.length, Math.floor(bytes / 2))
  while (headEnd > 0 && ((head[headEnd] ?? 0) & 0xc0) === 0x80) headEnd--
  const tail = Buffer.from(
    lines.slice(-Math.max(1, budget.maxLines - 1 - headLines)).join("\n"),
  )
  let tailStart = Math.max(0, tail.length - (bytes - headEnd))
  while (tailStart < tail.length && ((tail[tailStart] ?? 0) & 0xc0) === 0x80)
    tailStart++
  return [
    head.subarray(0, headEnd).toString("utf8"),
    marker,
    tail.subarray(tailStart).toString("utf8"),
  ]
    .filter((part) => part !== "")
    .join("\n")
}
