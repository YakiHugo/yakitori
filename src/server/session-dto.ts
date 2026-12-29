import type { AgentThread } from "../core/agent-thread.ts"
import type {
  RolloutItem,
  StoredRolloutItem,
  StoredThread,
  ThreadSummary,
} from "../core/rollout.ts"
import type { RolloutAssets } from "../core/rollout-assets.ts"
import { sessionCacheExpiry } from "../core/session-cache-expiry.ts"
import { advanceThreadStatus } from "../core/thread-status.ts"
import type { ThreadStore } from "../core/thread-store.ts"
import {
  inputContentAttachments,
  inputContentText,
} from "../core/user-input.ts"
import type { InputContent, TokenUsage } from "../kernel/index.ts"
import type { SessionPresentation } from "../protocol/sidebar.ts"
import type { ApiSessionDetail, ApiSessionSummary } from "./protocol.ts"
import type { ApiSideChatSummary } from "../protocol/application.ts"
import type { ThreadServerHandlerOptions } from "./session-handler-contract.ts"
import { notFound } from "./session-request-validation.ts"
import { invalidInput } from "./thread-handler-errors.ts"

function mapSessionStatus(
  thread: ThreadSummary,
  options?: ThreadServerHandlerOptions,
): Pick<ApiSessionSummary, "active" | "status" | "latestCompletionSeq"> {
  const active =
    options?.manager.getThread(thread.id)?.snapshot().activeTurnId !== undefined
  const waitingForPermission =
    (options?.listPendingPermissions?.(thread.id).length ?? 0) > 0
  return {
    status: waitingForPermission
      ? "waiting"
      : active
        ? "working"
        : thread.latestTurnOutcome === "failed"
          ? "failed"
          : "idle",
    ...(active ? { active: true } : {}),
    ...(thread.latestCompletionSeq === undefined
      ? {}
      : { latestCompletionSeq: thread.latestCompletionSeq }),
  }
}

export function mapThreadSummary(
  thread: ThreadSummary & SessionPresentation,
  liveProjects: ReadonlySet<string> | undefined,
  options: ThreadServerHandlerOptions,
  sideChats?: readonly ApiSideChatSummary[],
): ApiSessionSummary {
  const goal = options.goals?.read(thread.id)
  return {
    ...mapSessionStatus(thread, options),
    ...(sideChats === undefined ? {} : { sideChats }),
    ...(goal === undefined ? {} : { goal }),
    ...(thread.archived === undefined ? {} : { archived: thread.archived }),
    ...(thread.sectionPosition === undefined
      ? {}
      : { sectionPosition: thread.sectionPosition }),
    ...(thread.sectionId === undefined ? {} : { sectionId: thread.sectionId }),
    id: thread.id,
    rolloutId: thread.rolloutId,
    conversationId: thread.conversationId,
    ...(thread.placement === undefined ? {} : { placement: thread.placement }),
    ...(thread.inheritedThroughSeq === undefined
      ? {}
      : { inheritedThroughSeq: thread.inheritedThroughSeq }),
    seq: thread.seq + 1,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    sidebarAt: thread.sidebarAt ?? thread.createdAt,
    ...(thread.title === undefined ? {} : { title: thread.title }),
    ...(thread.workingDirectory === undefined
      ? {}
      : { workingDirectory: thread.workingDirectory }),
    ...(thread.gitInfo === undefined ? {} : { gitInfo: thread.gitInfo }),
    ...(thread.projectId === undefined ||
    (liveProjects !== undefined && !liveProjects.has(thread.projectId))
      ? {}
      : { projectId: thread.projectId }),
    ...(thread.mateId === undefined ? {} : { mateId: thread.mateId }),
    ...(thread.mateRevisionId === undefined
      ? {}
      : { mateRevisionId: thread.mateRevisionId }),
    ...(thread.parentThreadId === undefined
      ? {}
      : { parentSessionId: thread.parentThreadId }),
    ...(thread.metadata === undefined ? {} : { metadata: thread.metadata }),
  }
}

export async function sideChatsByParent(
  options: ThreadServerHandlerOptions,
  parentIds: readonly string[],
): Promise<Map<string, ApiSideChatSummary[]>> {
  const grouped = new Map<string, ApiSideChatSummary[]>()
  if (!parentIds.length) return grouped
  const threads = await options.store.listSideThreadSummaries(parentIds)
  if (!threads.length) return grouped
  const sidebar = await options.sidebar.read()
  const running = new Set(options.manager.runningSessionIds)
  for (const thread of threads.toSorted(
    (a, b) =>
      b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
  )) {
    const owner = thread.parentThreadId
    if (!owner) continue
    const title = sidebar.entries[thread.id]?.title ?? thread.title
    const siblings = grouped.get(owner) ?? []
    siblings.push({
      id: thread.id,
      rolloutId: thread.rolloutId,
      updatedAt: thread.updatedAt,
      running: running.has(thread.id),
      ...(title === undefined ? {} : { title }),
      ...(thread.latestTurnOutcome === undefined
        ? {}
        : { lastTurnStatus: thread.latestTurnOutcome }),
      ...(thread.latestCompletionSeq === undefined
        ? {}
        : { latestCompletionSeq: thread.latestCompletionSeq }),
      ...(thread.latestTurnOutcome === "failed"
        ? { latestFailureSeq: thread.seq + 1 }
        : {}),
    })
    grouped.set(owner, siblings)
  }
  return grouped
}

export async function mapStoredThread(
  stored: StoredThread,
  live: AgentThread | undefined,
  options: ThreadServerHandlerOptions,
  projectedSummary?: ThreadSummary,
): Promise<ApiSessionDetail> {
  const ownRecords =
    stored.metadata.placement === "side"
      ? stored.rollout.filter(
          (record) => record.threadId === stored.metadata.id,
        )
      : stored.rollout
  const rollout = ownRecords.map((record) => record.item)
  const contexts = rollout.filter(
    (item): item is Extract<RolloutItem, Readonly<{ type: "turn_context" }>> =>
      item.type === "turn_context",
  )
  const counts =
    projectedSummary?.displayCounts ??
    advanceThreadStatus({}, ownRecords, stored.metadata).displayCounts
  const usage = rollout.reduce<TokenUsage | undefined>((total, item) => {
    if (item.type !== "turn_completed" || item.usage === undefined) return total
    return addUsage(total, item.usage)
  }, undefined)
  const cacheExpiry = sessionCacheExpiry(ownRecords)
  const pendingPermissions =
    options.listPendingPermissions?.(stored.metadata.id) ?? []
  const currentContext = contexts.at(-1)
  const cachedSummary =
    projectedSummary ??
    (await options.store.readThreadSummary(stored.metadata.id))
  if (cachedSummary === undefined)
    throw notFound(`Session ${stored.metadata.id} was not found.`)
  const summary = {
    ...cachedSummary,
    ...(await options.sidebar.presentation(stored.metadata.id)),
    seq: Math.max(0, threadSeq(stored) - 1),
  }
  const liveProjects = await liveProjectIds(options, [stored.metadata])
  const sides =
    summary.placement === "side"
      ? undefined
      : (await sideChatsByParent(options, [summary.id])).get(summary.id)
  const pendingQueue = options.inputQueue?.list(stored.metadata.id) ?? []
  return {
    ...mapThreadSummary(summary, liveProjects, options, sides),
    ...(live?.snapshot().activeTurnId === undefined
      ? {}
      : { active: true, activeTurnId: live.snapshot().activeTurnId }),
    ...(currentContext === undefined
      ? {}
      : {
          currentModel:
            currentContext.context.configuration.modelChoice ??
            currentContext.context.selection,
        }),
    ...(usage === undefined ? {} : { usage }),
    ...(cacheExpiry === undefined ? {} : { cacheExpiry }),
    pendingInputs: pendingQueue.map((entry) => ({
      id: entry.id,
      text: inputContentText(entry.input.content),
      admittedAt: entry.createdAt,
    })),
    pendingPermissions: pendingPermissions.map(
      ({ sessionId: _, ...entry }) => entry,
    ),
    counts: {
      inputs: counts?.inputs ?? 0,
      pendingInputs: pendingQueue.length,
      turns: counts?.turns ?? 0,
      items: counts?.items ?? 0,
      permissions: pendingPermissions.length,
      tools: counts?.tools ?? 0,
    },
  }
}

// A deleted project is hidden from navigation while its original ID remains in session history.
export async function liveProjectIds(
  options: ThreadServerHandlerOptions,
  threads: readonly Readonly<{ projectId?: string }>[],
): Promise<Set<string> | undefined> {
  const store = options.projectStore
  if (store === undefined) return undefined
  const ids = [
    ...new Set(
      threads.flatMap((thread) =>
        thread.projectId === undefined ? [] : [thread.projectId],
      ),
    ),
  ]
  const live = new Set<string>()
  for (const id of ids) {
    if ((await store.readProject(id)) !== undefined) live.add(id)
  }
  return live
}

export function threadSeq(stored: StoredThread): number {
  const last = stored.rollout.at(-1)
  return last === undefined ? 0 : hostSeq(last)
}

export function hostSeq(record: StoredRolloutItem): number {
  return record.seq + 1
}

export async function requireStoredThread(
  store: ThreadStore,
  threadId: string,
): Promise<StoredThread> {
  const stored = await store.readThread(threadId)
  if (stored !== undefined) return stored
  throw notFound(`Session ${threadId} was not found.`, { sessionId: threadId })
}

export function requestAttachmentOwners(
  content: InputContent,
): readonly string[] {
  return [
    ...new Set(
      inputContentAttachments(content).flatMap((attachment) => {
        if ("url" in attachment.file) return []
        const match = /^attachments\/requests\/([^/]+)\//.exec(
          attachment.file.path,
        )
        return match?.[1] === undefined ? [] : [match[1]]
      }),
    ),
  ]
}

export function turnIdForInput(stored: StoredThread, inputId: string): string {
  const started = stored.rollout.find(
    (record) =>
      record.item.type === "turn_started" &&
      record.item.inputItemId === inputId,
  )
  if (started?.item.type === "turn_started") return started.item.turnId
  throw notFound(`Input ${inputId} was not found.`, {
    sessionId: stored.metadata.id,
    inputId,
  })
}

export function requireRolloutAssets(
  options: ThreadServerHandlerOptions,
): RolloutAssets {
  if (options.rolloutAssets !== undefined) return options.rolloutAssets
  throw invalidInput("Forked input attachments require rollout asset storage.")
}

function addUsage(left: TokenUsage | undefined, right: TokenUsage): TokenUsage {
  return {
    inputTokens: (left?.inputTokens ?? 0) + right.inputTokens,
    outputTokens: (left?.outputTokens ?? 0) + right.outputTokens,
    ...((left?.cacheReadInputTokens ?? 0) +
      (right.cacheReadInputTokens ?? 0) ===
    0
      ? {}
      : {
          cacheReadInputTokens:
            (left?.cacheReadInputTokens ?? 0) +
            (right.cacheReadInputTokens ?? 0),
        }),
    ...((left?.cacheWriteInputTokens ?? 0) +
      (right.cacheWriteInputTokens ?? 0) ===
    0
      ? {}
      : {
          cacheWriteInputTokens:
            (left?.cacheWriteInputTokens ?? 0) +
            (right.cacheWriteInputTokens ?? 0),
        }),
    ...(right.activeContextTokens === undefined
      ? left?.activeContextTokens === undefined
        ? {}
        : { activeContextTokens: left.activeContextTokens }
      : { activeContextTokens: right.activeContextTokens }),
  }
}
