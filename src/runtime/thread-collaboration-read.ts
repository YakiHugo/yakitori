import type {
  ResponseItemEnvelope,
  StoredThread,
  ThreadSummary,
} from "../core/rollout.ts"
import type { ThreadManager } from "../core/thread-manager.ts"
import type { ThreadStore, TranscriptItemRead } from "../core/thread-store.ts"

export class ThreadCollaborationError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
    this.name = "ThreadCollaborationError"
  }
}
export type ListThreadsInput = Readonly<{
  searchTerm?: string
  toolActivity?: boolean
  archived?: boolean
  cursor?: string
  limit?: number
}>
export type ReadThreadInput = Readonly<{
  threadId: string
  searchTerm?: string
  toolActivity?: boolean
  turnId?: string
  itemId?: string
  cursor?: string
  limit?: number
  maxCharacters?: number
}>
// Implementation output-safety bounds, not conversation quotas.
const DEFAULT_PAGE_CHARACTERS = 12_000
const MAX_PAGE_CHARACTERS = 32_000

export type ThreadNavigation = {
  listSessions(input: {
    archived: boolean
    limit: number
    cursor?: string
  }): ReturnType<ThreadStore["listThreads"]>
  searchSessions(input: {
    archived: boolean
    limit: number
    cursor?: string
    toolActivity?: boolean
    searchTerm: string
  }): ReturnType<ThreadStore["searchThreads"]>
}
export function createThreadReader(input: {
  navigation: ThreadNavigation
  store: ThreadStore
  getThreadManager: () => ThreadManager
}) {
  const summary = (thread: ThreadSummary, archived: boolean) => ({
    threadId: thread.id,
    ...(thread.title === undefined ? {} : { title: thread.title }),
    updatedAt: thread.updatedAt,
    ...(thread.workingDirectory === undefined
      ? {}
      : { workingDirectory: thread.workingDirectory }),
    archived,
    active:
      input.getThreadManager().getThread(thread.id)?.snapshot().activeTurnId !==
      undefined,
  })
  return {
    async list(request: ListThreadsInput = {}) {
      const limit = pageLimit(request.limit)
      const archived = request.archived ?? false
      const scope = JSON.stringify([
        "list",
        request.searchTerm ?? null,
        archived,
        request.toolActivity ?? false,
      ])
      const cursor = readCursor(request.cursor, scope)?.position
      if (cursor !== undefined && typeof cursor !== "string")
        throw invalidCursor()
      if (request.searchTerm !== undefined) {
        requireSearchTerm(request.searchTerm)
        const result = await input.navigation.searchSessions({
          searchTerm: request.searchTerm,
          ...(request.toolActivity ? { toolActivity: true } : {}),
          archived,
          limit,
          ...(cursor === undefined ? {} : { cursor }),
        })
        return {
          threads: result.matches.map((match) => ({
            ...summary(match.summary, archived),
            snippet: match.snippet,
            ...(match.location === undefined
              ? {}
              : { location: match.location }),
          })),
          truncated: result.nextCursor !== undefined,
          ...(result.nextCursor === undefined
            ? {}
            : { nextCursor: cursorFor(scope, result.nextCursor) }),
          ...(result.unavailableThreadCount === undefined
            ? {}
            : { unavailableThreadCount: result.unavailableThreadCount }),
        }
      }
      const result = await input.navigation.listSessions({
        archived,
        limit,
        ...(cursor === undefined ? {} : { cursor }),
      })
      return {
        threads: result.threads.map((thread) => summary(thread, archived)),
        truncated: result.nextCursor !== undefined,
        ...(result.nextCursor === undefined
          ? {}
          : { nextCursor: cursorFor(scope, result.nextCursor) }),
      }
    },
    async read(request: ReadThreadInput) {
      const limit = pageLimit(request.limit)
      if (request.searchTerm !== undefined) {
        if (request.turnId !== undefined || request.itemId !== undefined)
          throw new ThreadCollaborationError(
            "invalid_input",
            "Search cannot be combined with turn_id or item_id; use an occurrence's IDs to read it.",
          )
        requireSearchTerm(request.searchTerm)
        const scope = JSON.stringify([
          "occurrences",
          request.threadId,
          request.searchTerm,
          request.toolActivity ?? false,
        ])
        const cursor = readCursor(request.cursor, scope)?.position
        if (cursor !== undefined && typeof cursor !== "string")
          throw invalidCursor()
        const result = await input.store.searchThreadOccurrences({
          threadId: request.threadId,
          searchTerm: request.searchTerm,
          ...(request.toolActivity ? { toolActivity: true } : {}),
          limit,
          ...(cursor === undefined ? {} : { cursor }),
        })
        if (result === undefined) throw missingThread(request.threadId)
        return {
          threadId: request.threadId,
          occurrences: result.occurrences,
          truncated: result.nextCursor !== undefined,
          ...(result.nextCursor === undefined
            ? {}
            : { nextCursor: cursorFor(scope, result.nextCursor) }),
        }
      }
      if (request.itemId !== undefined && input.store.readTranscriptItem) {
        const position = readCursor(
          request.cursor,
          transcriptScope(request),
        )?.position
        const indexed =
          position === undefined
            ? await input.store.readTranscriptItem(
                request.threadId,
                request.itemId,
              )
            : isRecord(position) &&
                typeof position.rolloutId === "string" &&
                isNatural(position.through)
              ? await input.store.readTranscriptItem(
                  request.threadId,
                  request.itemId,
                  {
                    rolloutId: position.rolloutId,
                    through: position.through,
                  },
                )
              : undefined
        if (indexed !== undefined) {
          const item = indexed.record.item
          if (item.type === "response_item" || item.type === "agent_message") {
            const message = item.item.item
            // A collaboration receipt can assign a different effective turn.
            const relayed =
              "context" in message && message.context?.type === "thread_message"
            if (
              !relayed &&
              (request.turnId === undefined ||
                request.turnId === item.item.turnId)
            )
              return readTranscriptPage(
                { metadata: indexed.metadata, rollout: [indexed.record] },
                request,
                limit,
                indexed,
              )
          }
        }
      }
      let stored = await input.store.readThread(request.threadId)
      if (stored === undefined) throw missingThread(request.threadId)
      if (request.turnId !== undefined || request.itemId !== undefined) {
        const position = readCursor(
          request.cursor,
          transcriptScope(request),
        )?.position
        if (
          position !== undefined &&
          (!isRecord(position) || typeof position.rolloutId !== "string")
        )
          throw invalidCursor()
        const selectedRolloutId =
          position === undefined ? undefined : String(position.rolloutId)
        const matches = (version: StoredThread) => {
          if (selectedRolloutId !== undefined)
            return version.metadata.rolloutId === selectedRolloutId
          const targetTurns = new Map(
            version.rollout.flatMap(({ item }) =>
              item.type === "thread_message_admitted"
                ? [[item.inputItemId, item.targetTurnId] as const]
                : [],
            ),
          )
          return version.rollout.some(({ item }) => {
            if (item.type !== "response_item" && item.type !== "agent_message")
              return false
            const envelope = item.item
            return (
              (request.itemId === undefined ||
                envelope.id === request.itemId) &&
              (request.turnId === undefined ||
                (targetTurns.get(envelope.id) ?? envelope.turnId) ===
                  request.turnId)
            )
          })
        }
        if (!matches(stored)) {
          const versions = await input.store.readThreadVersions(
            request.threadId,
          )
          const selected = versions.find(matches)
          if (selectedRolloutId !== undefined && selected === undefined)
            throw invalidCursor()
          if (selected !== undefined) stored = selected
        }
      }
      return readTranscriptPage(stored, request, limit)
    },
  }
}
function readTranscriptPage(
  stored: StoredThread,
  request: ReadThreadInput,
  limit: number,
  indexed?: TranscriptItemRead,
) {
  const records = stored.rollout.flatMap((record) =>
    record.item.type === "response_item" || record.item.type === "agent_message"
      ? [{ record, envelope: record.item.item }]
      : [],
  )
  const targetTurns = new Map(
    stored.rollout.flatMap(({ item }) =>
      item.type === "thread_message_admitted"
        ? [[item.inputItemId, item.targetTurnId] as const]
        : [],
    ),
  )
  const isSideChat = stored.metadata.placement === "side"
  const inheritedThroughSeq = stored.metadata.inheritedThroughSeq ?? 0
  return paginateTranscript(request, {
    limit,
    scope: transcriptScope(request),
    rolloutId: stored.metadata.rolloutId,
    count: indexed?.itemCount ?? records.length,
    anchor(through) {
      const record = indexed?.anchor ?? records[through - 1]?.record
      return JSON.stringify(record ? [record.rolloutId, record.seq] : null)
    },
    entries: (through) =>
      records.slice(0, through).map(({ record, envelope }) => ({
        itemId: envelope.id,
        originThreadId: record.threadId,
        turnId: targetTurns.get(envelope.id) ?? envelope.turnId,
        role: envelope.item.role,
        text: () => transcriptText(envelope),
      })),
    ...(isSideChat
      ? {
          sideChat(through, scope, anchor) {
            if (indexed !== undefined) {
              return {
                ...(stored.metadata.parentThreadId === undefined
                  ? {}
                  : { parentThreadId: stored.metadata.parentThreadId }),
              }
            }
            const visible = records.slice(0, through)
            const inheritedCount = visible.filter(
              ({ record }) => record.seq <= inheritedThroughSeq,
            ).length
            const ownCount = visible.length - inheritedCount
            const checkpointItemId =
              inheritedCount > 0
                ? visible[inheritedCount - 1]?.envelope.id
                : undefined
            const firstSideChatItemId =
              ownCount > 0 ? visible[inheritedCount]?.envelope.id : undefined
            const canJump =
              request.turnId === undefined &&
              request.itemId === undefined &&
              inheritedCount > 0 &&
              ownCount > 0
            return {
              ...(stored.metadata.parentThreadId === undefined
                ? {}
                : { parentThreadId: stored.metadata.parentThreadId }),
              inheritedItemCount: inheritedCount,
              ownItemCount: ownCount,
              ...(checkpointItemId === undefined ? {} : { checkpointItemId }),
              ...(firstSideChatItemId === undefined
                ? {}
                : { firstSideChatItemId }),
              ...(canJump
                ? {
                    sideChatCursor: cursorFor(scope, {
                      index: inheritedCount,
                      offset: 0,
                      through,
                      anchor,
                    }),
                  }
                : {}),
            }
          },
        }
      : {}),
  })
}

export type SideChatTranscriptCheckpoint = Readonly<{
  parentThreadId?: string
  inheritedItemCount?: number
  ownItemCount?: number
  checkpointItemId?: string
  firstSideChatItemId?: string
  sideChatCursor?: string
  inheritedParentThroughSeq?: number
}>

export function paginateTranscript(
  request: ReadThreadInput,
  source: {
    scope: string
    limit?: number
    rolloutId?: string
    count: number
    anchor(through: number): string
    entries(through: number): readonly {
      itemId: string
      originThreadId: string
      turnId: string
      role: string
      text(): string
    }[]
    sideChat?(
      through: number,
      scope: string,
      anchor: string,
    ): SideChatTranscriptCheckpoint | undefined
  },
) {
  const { scope, count: itemCount } = source
  const limit = source.limit ?? pageLimit(request.limit)
  const maxCharacters = request.maxCharacters ?? DEFAULT_PAGE_CHARACTERS
  if (
    !Number.isSafeInteger(maxCharacters) ||
    maxCharacters < 1 ||
    maxCharacters > MAX_PAGE_CHARACTERS
  )
    throw new ThreadCollaborationError(
      "invalid_input",
      `max_characters must be between 1 and ${MAX_PAGE_CHARACTERS}.`,
    )
  const position = readCursor(request.cursor, scope)?.position
  if (
    position !== undefined &&
    (!isRecord(position) ||
      !isNatural(position.index) ||
      !isNatural(position.offset) ||
      !isNatural(position.through) ||
      typeof position.anchor !== "string")
  )
    throw invalidCursor()
  const through = position === undefined ? itemCount : Number(position.through)
  const anchor = source.anchor(through)
  if (
    through > itemCount ||
    (position !== undefined && position.anchor !== anchor)
  )
    throw invalidCursor()
  const envelopes = source
    .entries(through)
    .filter(
      (envelope) =>
        (request.turnId === undefined || envelope.turnId === request.turnId) &&
        (request.itemId === undefined || envelope.itemId === request.itemId),
    )
  if (request.itemId !== undefined && envelopes.length === 0)
    throw new ThreadCollaborationError(
      "item_not_found",
      `Item ${request.itemId} was not found in the requested thread and turn.`,
    )
  let index = position === undefined ? 0 : Number(position.index)
  let offset = position === undefined ? 0 : Number(position.offset)
  if (index > envelopes.length || (index === envelopes.length && offset !== 0))
    throw invalidCursor()
  const items: Array<{
    itemId: string
    originThreadId: string
    turnId: string
    role: string
    text: string
    offset: number
    totalCharacters: number
    complete: boolean
  }> = []
  let remaining = maxCharacters
  while (index < envelopes.length && items.length < limit && remaining > 0) {
    const envelope = envelopes[index]
    if (envelope === undefined) throw invalidCursor()
    const text = envelope.text()
    if (offset > text.length) throw invalidCursor()
    let end = Math.min(text.length, offset + remaining)
    // Keep astral Unicode characters intact across pages; at most one extra code unit.
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1] ?? "")) end++
    const chunk = text.slice(offset, end)
    items.push({
      itemId: envelope.itemId,
      originThreadId: envelope.originThreadId,
      turnId: envelope.turnId,
      role: envelope.role,
      text: chunk,
      offset,
      totalCharacters: text.length,
      complete: end === text.length,
    })
    remaining -= chunk.length
    if (end === text.length) {
      index++
      offset = 0
    } else {
      offset = end
      break
    }
  }
  const truncated = index < envelopes.length
  const sideChat = source.sideChat?.(through, scope, anchor)
  return {
    threadId: request.threadId,
    representation: "model_content_json" as const,
    snapshot: {
      itemCount: through,
      newerItemsAvailable: itemCount > through,
    },
    ...(sideChat === undefined ? {} : { sideChat }),
    items,
    truncated,
    ...(truncated
      ? {
          nextCursor: cursorFor(scope, {
            index,
            offset,
            through,
            anchor,
            ...(request.turnId === undefined && request.itemId === undefined
              ? {}
              : { rolloutId: source.rolloutId }),
          }),
        }
      : {}),
  }
}
function transcriptScope(request: ReadThreadInput): string {
  return JSON.stringify([
    "read",
    request.threadId,
    request.turnId ?? null,
    request.itemId ?? null,
  ])
}
function transcriptText(envelope: ResponseItemEnvelope): string {
  const item = envelope.item
  // Keep semantic model fields (selected excerpts, errors and discovered
  // tools), excluding opaque provider replay and execution-only file grants.
  const visible =
    item.role === "assistant"
      ? { role: item.role, content: item.content }
      : item.role === "tool"
        ? {
            role: item.role,
            toolCallId: item.toolCallId,
            content: item.content,
            ...(item.isError === undefined ? {} : { isError: item.isError }),
            ...(item.toolSearch === undefined
              ? {}
              : { toolSearch: item.toolSearch }),
          }
        : item
  return JSON.stringify({
    ...visible,
    ...(envelope.submissionMetadata?.metadata === undefined
      ? {}
      : { metadata: envelope.submissionMetadata.metadata }),
  })
}
function cursorFor(scope: string, position: unknown): string {
  return Buffer.from(JSON.stringify({ version: 1, scope, position })).toString(
    "base64url",
  )
}
function readCursor(
  cursor: string | undefined,
  scope: string,
): Record<string, unknown> | undefined {
  if (cursor === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))
  } catch {
    throw invalidCursor()
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    parsed.scope !== scope ||
    parsed.position === undefined
  )
    throw invalidCursor()
  return parsed
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
function isNatural(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}
function invalidCursor() {
  return new ThreadCollaborationError(
    "invalid_cursor",
    "Cursor is invalid or belongs to a different query. Restart the query without a cursor.",
  )
}
function missingThread(id: string) {
  return new ThreadCollaborationError(
    "thread_not_found",
    `Thread ${id} was not found in this service's store.`,
  )
}
function requireSearchTerm(term: string) {
  if (!term.trim())
    throw new ThreadCollaborationError(
      "invalid_input",
      "search_term must not be empty.",
    )
}
function pageLimit(limit = 20): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new ThreadCollaborationError(
      "invalid_input",
      "limit must be between 1 and 100.",
    )
  return limit
}
