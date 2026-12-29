import type { AgentGraphStore } from "../core/agent-graph-store.ts"
import type { AgentThread } from "../core/agent-thread.ts"
import type { StoredThread, ThreadMetadata } from "../core/rollout.ts"
import { agentStatusFromStoredThread } from "../core/session.ts"
import type { AgentStatus } from "../core/session-io.ts"
import type { ThreadManager } from "../core/thread-manager.ts"
import { createUserInput } from "../core/user-input.ts"
import type { ModelSelection } from "../kernel/events.ts"
import type { ModelMessage } from "./models/model.ts"
import { createSessionId } from "../kernel/ids.ts"
import {
  type AgentControl,
  type AgentControlAdapter,
  type AgentRegistration,
  agentRunOutcomeFromStatus,
  type AgentSummary,
  type AgentType,
  createAgentControl,
  type ForkTurns,
} from "./agent-control.ts"
import { inheritedModelMessage } from "./models/model-history.ts"
import { estimateHistoryTokens } from "./models/model-request-budget.ts"
import type { RolloutBudgetConfig } from "./rollout-budget.ts"

export type AgentRuntime = Readonly<{
  listAgents(stored: StoredThread): Promise<readonly AgentSummary[]>
  registerThread(
    stored: StoredThread,
    rolloutBudget?: RolloutBudgetConfig,
  ): AgentControl
  closeTree(rootThreadId: string): Promise<void>
  discardThread(threadId: string): Promise<void>
  close(): Promise<void>
}>

export function createAgentRuntime(input: {
  readonly graphStore: AgentGraphStore
  readonly getThreadManager: () => ThreadManager
  readonly maxDepth?: number
  readonly maxConcurrentAgents?: number
  readonly onBackgroundError?: (
    error: unknown,
    threadId: string,
    operation: string,
  ) => void
}): AgentRuntime {
  const controls = new Map<string, AgentControl>()
  const threadRoots = new Map<string, string>()
  const provisionalThreads = new Set<string>()
  const activeChildRuns = new Map<string, AbortController>()
  const pendingDeletions = new Map<
    string,
    { readonly rootThreadId: string; readonly path: string }
  >()

  const adapter: AgentControlAdapter = {
    async createChild(request) {
      const manager = input.getThreadManager()
      const parent = await requireThread(manager, request.parentSessionId)
      const parentMetadata = parent.snapshot().metadata
      const childId = createSessionId()
      provisionalThreads.add(childId)
      try {
        const thread = await manager.createThread({
          threadId: childId,
          conversationId: request.rootSessionId,
          parentThreadId: request.parentSessionId,
          title: request.taskName,
          ...(parentMetadata.workingDirectory === undefined
            ? {}
            : { workingDirectory: parentMetadata.workingDirectory }),
          ...(parentMetadata.projectId === undefined
            ? {}
            : { projectId: parentMetadata.projectId }),
          ...(parentMetadata.mateId === undefined
            ? {}
            : { mateId: parentMetadata.mateId }),
          ...(parentMetadata.mateRevisionId === undefined
            ? {}
            : { mateRevisionId: parentMetadata.mateRevisionId }),
          metadata: {
            agent: {
              version: 1,
              kind: "subagent",
              rootThreadId: request.rootSessionId,
              parentThreadId: request.parentSessionId,
              taskName: request.taskName,
              path: request.path,
              agentType: request.agentType,
              depth: request.depth,
            },
          },
          ...(request.forkedContext === undefined
            ? {}
            : {
                initialContext: {
                  sourceThreadId: request.forkedContext.sourceSessionId,
                  messages: request.forkedContext.messages,
                  ...(request.forkedContext.previousModel === undefined
                    ? {}
                    : { previousModel: request.forkedContext.previousModel }),
                  ...(request.forkedContext.activeContextTokens === undefined
                    ? {}
                    : {
                        activeContextTokens:
                          request.forkedContext.activeContextTokens,
                      }),
                  ...(request.forkedContext.worldState === undefined
                    ? {}
                    : {
                        worldStateBaseline: request.forkedContext.worldState,
                      }),
                },
              }),
        })
        await input.graphStore.upsertThreadSpawnEdge({
          parentThreadId: request.parentSessionId,
          childThreadId: thread.id,
        })
        return thread.id
      } catch (error) {
        threadRoots.delete(childId)
        await manager.discardThread(childId)
        throw error
      } finally {
        provisionalThreads.delete(childId)
      }
    },

    async runChild(request) {
      const controller = new AbortController()
      activeChildRuns.set(request.sessionId, controller)
      let onAbort: (() => void) | undefined
      try {
        const thread = await requireThread(
          input.getThreadManager(),
          request.sessionId,
        )
        // A parent close/delete can race thread load before startIfIdle runs.
        if (controller.signal.aborted) return { type: "interrupted" }
        onAbort = () => {
          void thread.interrupt("interrupted by parent agent")
        }
        controller.signal.addEventListener("abort", onAbort, { once: true })
        const submission = await thread.startIfIdle({
          ...(request.messageId === undefined
            ? {}
            : { submissionId: request.messageId }),
          source: "agent",
          content: createUserInput(request.message),
          // Follow-ups keep the recipient's configured model and use the same
          // fingerprint whether accepted as steering or as a fresh Turn.
          ...(request.messageId === undefined
            ? { modelSelection: toModelSelection(request.target) }
            : {}),
          ...(request.executionPolicy === undefined
            ? {}
            : { executionPolicy: request.executionPolicy }),
        })
        if (submission.type !== "started" && submission.type !== "replayed") {
          if (controller.signal.aborted) return { type: "interrupted" }
          const reason =
            submission.type === "not_submitted"
              ? submission.reason
              : "unexpected_steering"
          throw new Error(
            `Agent ${request.sessionId} could not start its queued task: ${reason}.`,
          )
        }
        if (controller.signal.aborted)
          await thread.interrupt("interrupted by parent agent")
        const status = await waitForFinalStatus(thread)
        return (
          agentRunOutcomeFromStatus(status) ?? {
            type: "errored",
            error: `Agent entered terminal status ${status}.`,
          }
        )
      } finally {
        if (onAbort !== undefined)
          controller.signal.removeEventListener("abort", onAbort)
        if (activeChildRuns.get(request.sessionId) === controller)
          activeChildRuns.delete(request.sessionId)
      }
    },

    async steerChild(request) {
      const thread = await requireThread(
        input.getThreadManager(),
        request.sessionId,
      )
      // Session checks persisted receipts before the active-Turn lease, so an
      // idle recipient can acknowledge a replay without launching it again.
      const turnId = thread.snapshot().activeTurnId ?? request.messageId
      const submission = await thread.steer(
        {
          submissionId: request.messageId,
          source: "agent",
          content: createUserInput(request.message),
        },
        turnId,
      )
      if (submission.type === "not_submitted") {
        if (submission.reason === "request_conflict")
          throw new Error(
            "Agent follow-up conflicts with a previous submission.",
          )
        return false
      }
      return true
    },

    async ensureLoaded(sessionId) {
      await requireThread(input.getThreadManager(), sessionId)
    },

    async getStatus(sessionId) {
      const manager = input.getThreadManager()
      const live = manager.getThread(sessionId)
      if (live !== undefined) return live.agentStatus
      const stored = await manager.readStoredThread(sessionId)
      return stored === undefined
        ? "not_found"
        : agentStatusFromStoredThread(stored)
    },

    async failChild(sessionId, message) {
      const thread = await requireThread(input.getThreadManager(), sessionId)
      return thread.failAgent(message)
    },

    async completionDeliveryId(sessionId) {
      const stored = await input.getThreadManager().readStoredThread(sessionId)
      if (stored === undefined) {
        throw new Error(`Agent Thread ${sessionId} was not found.`)
      }
      return terminalDeliveryId(stored)
    },

    async interruptChild(sessionId) {
      activeChildRuns.get(sessionId)?.abort()
      const thread = input.getThreadManager().getThread(sessionId)
      await thread?.interrupt("interrupted by parent agent")
    },

    async deliverMessage(request) {
      const thread = await requireThread(
        input.getThreadManager(),
        request.sessionId,
      )
      await thread.deliverAgentMessage(request.messageId, request.text)
    },

    async rollbackChild(sessionId) {
      const manager = input.getThreadManager()
      const rootThreadId = threadRoots.get(sessionId)
      controls.get(rootThreadId ?? "")?.unregisterAgent(sessionId)
      await manager.discardThread(sessionId)
      await input.graphStore.deleteThreadEdges(sessionId)
      threadRoots.delete(sessionId)
    },

    captureForkContext(request) {
      return captureForkContext(
        input.getThreadManager().getThread(request.parentSessionId),
        request.parentSessionId,
        request.forkTurns,
      )
    },
  }

  function controlForRoot(
    rootThreadId: string,
    rolloutBudget?: RolloutBudgetConfig,
  ): AgentControl {
    const existing = controls.get(rootThreadId)
    if (existing !== undefined) return existing
    const created = createAgentControl({
      ...(rolloutBudget === undefined ? {} : { rolloutBudget }),
      rootSessionId: rootThreadId,
      adapter,
      restoreAgents: async () => {
        const manager = input.getThreadManager()
        await reconcileUnlinkedThreads(rootThreadId)
        const descendantIds =
          await input.graphStore.listThreadSpawnDescendants(rootThreadId)
        const registrations: AgentRegistration[] = []
        const reconciled = new Set<string>()
        for (const threadId of descendantIds) {
          if (reconciled.has(threadId)) continue
          let stored = await manager.readStoredThread(threadId)
          if (stored === undefined) {
            const removed = await discardStoredSubtree(threadId)
            removed.forEach((removedThreadId) => {
              reconciled.add(removedThreadId)
            })
            continue
          }
          if (agentStatusFromStoredThread(stored) === "pending_init") {
            const thread = await requireThread(manager, threadId)
            await thread.failAgent(
              "Agent spawn was interrupted before its initial task started.",
            )
            stored =
              (await manager.readStoredThread(threadId)) ??
              (() => {
                throw new Error(
                  `Recovered Agent Thread ${threadId} disappeared.`,
                )
              })()
          }
          const registration = readAgentRegistration(stored.metadata)
          if (
            registration === undefined ||
            registration.rootSessionId !== rootThreadId
          ) {
            throw new Error(
              `Thread ${threadId} has invalid restored agent identity.`,
            )
          }
          threadRoots.set(threadId, rootThreadId)
          const pendingCompletion = restoredCompletion(stored)
          registrations.push({
            ...registration,
            ...(pendingCompletion === undefined ? {} : { pendingCompletion }),
          })
        }
        return registrations
      },
      ...(input.maxDepth === undefined ? {} : { maxDepth: input.maxDepth }),
      ...(input.maxConcurrentAgents === undefined
        ? {}
        : { maxConcurrentAgents: input.maxConcurrentAgents }),
      ...(input.onBackgroundError === undefined
        ? {}
        : { onBackgroundError: input.onBackgroundError }),
    })
    controls.set(rootThreadId, created)
    return created
  }

  return {
    async listAgents(stored) {
      const manager = input.getThreadManager()
      const rootThreadId =
        readAgentRegistration(stored.metadata)?.rootSessionId ??
        stored.metadata.id
      // Listing must not restore actors, reconcile storage, or retry completion
      // delivery as the model-facing AgentControl.list operation does.
      const descendants =
        await input.graphStore.listThreadSpawnDescendants(rootThreadId)
      const agents = await Promise.all(
        descendants.map(async (threadId): Promise<AgentSummary | undefined> => {
          const child = await manager.readStoredThread(threadId)
          // A missing rollout can be a deletion tombstone; recovery owns cleanup.
          if (child === undefined) return undefined
          const registration = readAgentRegistration(child.metadata)
          if (registration?.rootSessionId !== rootThreadId) {
            throw new Error(`Thread ${threadId} has invalid agent identity.`)
          }
          return {
            agentId: threadId,
            taskName: registration.taskName,
            path: registration.path,
            parentPath: registration.path.slice(
              0,
              registration.path.lastIndexOf("/"),
            ),
            status:
              manager.getThread(threadId)?.agentStatus ??
              agentStatusFromStoredThread(child),
          }
        }),
      )
      return agents
        .filter((agent) => agent !== undefined)
        .sort((left, right) => left.path.localeCompare(right.path))
    },

    registerThread(stored, rolloutBudget) {
      const registration = readAgentRegistration(stored.metadata)
      const rootThreadId = registration?.rootSessionId ?? stored.metadata.id
      const knownRoot = threadRoots.get(stored.metadata.id)
      if (knownRoot !== undefined && knownRoot !== rootThreadId) {
        throw new Error(
          `Thread ${stored.metadata.id} has conflicting agent roots.`,
        )
      }
      threadRoots.set(stored.metadata.id, rootThreadId)
      const control = controlForRoot(rootThreadId, rolloutBudget)
      if (
        registration !== undefined &&
        !provisionalThreads.has(stored.metadata.id)
      ) {
        control.registerAgent(registration)
      }
      return control
    },

    async closeTree(rootThreadId) {
      // Revoke running descendants and wait for in-flight spawns without
      // removing any conversation history or graph edges.
      const manager = input.getThreadManager()
      const control = controls.get(rootThreadId)
      if (!control) {
        await manager.closeThread(rootThreadId)
        return
      }
      const ids = await control.closeAgent(rootThreadId)
      await Promise.all(ids.map((id) => manager.closeThread(id)))
      controls.delete(rootThreadId)
      for (const id of ids) threadRoots.delete(id)
    },

    async discardThread(threadId) {
      const manager = input.getThreadManager()
      const metadata = await manager.readThreadMetadata(threadId)
      if (metadata === undefined) {
        await discardStoredSubtree(threadId)
        return
      }
      const registration = readAgentRegistration(metadata)
      const rootThreadId = registration?.rootSessionId ?? threadId
      const control = controlForRoot(rootThreadId)
      if (registration !== undefined) control.registerAgent(registration)
      pendingDeletions.set(threadId, {
        rootThreadId,
        path: registration?.path ?? "/root",
      })
      await control.closeAgent(threadId)
      await discardStoredSubtree(threadId)
    },

    async close() {
      await Promise.all(
        Array.from(controls.values(), (control) => control.close()),
      )
      controls.clear()
      threadRoots.clear()
    },
  }

  async function discardStoredSubtree(threadId: string): Promise<string[]> {
    const manager = input.getThreadManager()
    const descendants =
      await input.graphStore.listThreadSpawnDescendants(threadId)
    const removed = [...descendants].reverse()
    removed.push(threadId)
    for (const removedThreadId of removed) {
      await manager.discardThread(removedThreadId)
      await input.graphStore.deleteThreadEdges(removedThreadId)
      finalizeDeletion(removedThreadId)
      threadRoots.delete(removedThreadId)
    }
    return removed
  }

  async function reconcileUnlinkedThreads(rootThreadId: string): Promise<void> {
    const manager = input.getThreadManager()
    const known = new Set(
      await input.graphStore.listThreadSpawnDescendants(rootThreadId),
    )
    const candidates: AgentRegistration[] = []
    let cursor: string | undefined
    do {
      const page = await manager.listThreads({
        ...(cursor === undefined ? {} : { cursor }),
        limit: 100,
      })
      for (const metadata of page.threads) {
        const registration = readAgentRegistration(metadata)
        if (registration?.rootSessionId === rootThreadId) {
          candidates.push(registration)
        }
      }
      cursor = page.nextCursor
    } while (cursor !== undefined)

    candidates.sort(
      (left, right) =>
        left.depth - right.depth || left.agentId.localeCompare(right.agentId),
    )
    for (const candidate of candidates) {
      if (known.has(candidate.agentId)) continue
      if (
        candidate.parentSessionId !== rootThreadId &&
        !known.has(candidate.parentSessionId)
      ) {
        await manager.discardThread(candidate.agentId)
        threadRoots.delete(candidate.agentId)
        continue
      }
      await input.graphStore.upsertThreadSpawnEdge({
        parentThreadId: candidate.parentSessionId,
        childThreadId: candidate.agentId,
      })
      known.add(candidate.agentId)
    }
  }

  function finalizeDeletion(threadId: string): void {
    const pending = pendingDeletions.get(threadId)
    if (pending === undefined) return
    if (threadId === pending.rootThreadId) {
      controls.delete(pending.rootThreadId)
    } else {
      controls.get(pending.rootThreadId)?.releaseClosedPath(pending.path)
    }
    pendingDeletions.delete(threadId)
  }
}

async function requireThread(
  manager: ThreadManager,
  threadId: string,
): Promise<AgentThread> {
  const thread =
    manager.getThread(threadId) ?? (await manager.resumeThread(threadId))
  if (thread === undefined)
    throw new Error(`Agent Thread ${threadId} was not found.`)
  return thread
}

function captureForkContext(
  thread: AgentThread | undefined,
  sourceSessionId: string,
  forkTurns: ForkTurns,
) {
  if (thread === undefined || forkTurns !== "all") return undefined
  const snapshot = thread.snapshot().context
  const messages = completedForkPrefix(snapshot.history.map(({ item }) => item))
  return {
    sourceSessionId,
    messages,
    ...(snapshot.previousModel === undefined
      ? {}
      : { previousModel: snapshot.previousModel }),
    activeContextTokens:
      snapshot.activeContextTokens ?? estimateHistoryTokens(messages),
    ...(snapshot.worldStateBaseline === undefined
      ? {}
      : { worldState: snapshot.worldStateBaseline }),
  }
}

// The parent is executing spawn_agent when this snapshot is taken. Keep a
// replayable prefix, including native items, without inventing a failure for
// the spawn or any other calls that are still running in the parent.
function completedForkPrefix(
  messages: readonly ModelMessage[],
): ModelMessage[] {
  const pending = new Set<string>()
  let end = 0
  for (const [index, message] of messages.entries()) {
    if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "tool_call") pending.add(block.id)
      }
    } else if (message.role === "tool") pending.delete(message.toolCallId)
    else pending.clear()
    if (pending.size === 0) end = index + 1
  }
  return messages.slice(0, end).map(inheritedModelMessage)
}

function restoredCompletion(
  stored: StoredThread,
): AgentRegistration["pendingCompletion"] {
  const status = agentStatusFromStoredThread(stored)
  const outcome = agentRunOutcomeFromStatus(status)
  if (outcome === undefined) return undefined
  const latestLifecycle = [...stored.rollout]
    .reverse()
    .find(
      (record) =>
        record.item.type === "turn_started" ||
        record.item.type === "turn_completed" ||
        record.item.type === "agent_status",
    )
  const marker =
    status === "interrupted" && latestLifecycle?.item.type === "turn_started"
      ? latestLifecycle
      : [...stored.rollout]
          .reverse()
          .find(
            (record) =>
              record.item.type === "turn_completed" ||
              record.item.type === "agent_status",
          )
  if (marker === undefined) return undefined
  return {
    messageId: `agent_completion_${stored.metadata.id}_${marker.rolloutId}_${String(marker.seq)}`,
    outcome,
  }
}

function terminalDeliveryId(stored: StoredThread): string {
  const terminal = [...stored.rollout]
    .reverse()
    .find(
      (record) =>
        record.item.type === "turn_completed" ||
        record.item.type === "agent_status",
    )
  if (terminal === undefined) {
    throw new Error(`Agent Thread ${stored.metadata.id} has no terminal item.`)
  }
  return `agent_completion_${stored.metadata.id}_${terminal.rolloutId}_${String(terminal.seq)}`
}

function readAgentRegistration(
  metadata: ThreadMetadata,
): AgentRegistration | undefined {
  const value = metadata.metadata?.agent
  if (!isRecord(value) || value.kind !== "subagent") return undefined
  if (
    value.version !== 1 ||
    typeof value.rootThreadId !== "string" ||
    typeof value.parentThreadId !== "string" ||
    typeof value.taskName !== "string" ||
    typeof value.path !== "string" ||
    !isAgentType(value.agentType) ||
    !Number.isInteger(value.depth) ||
    (value.depth as number) <= 0 ||
    metadata.parentThreadId !== value.parentThreadId
  ) {
    throw new Error(`Thread ${metadata.id} has invalid subagent metadata.`)
  }
  return {
    agentId: metadata.id,
    rootSessionId: value.rootThreadId,
    parentSessionId: value.parentThreadId,
    taskName: value.taskName,
    path: value.path,
    agentType: value.agentType,
    depth: value.depth as number,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isAgentType(value: unknown): value is AgentType {
  return value === "general" || value === "explore"
}

function toModelSelection(target: {
  readonly provider: string
  readonly model: string
  readonly effort?: string
  readonly speed?: string
}): ModelSelection {
  return {
    provider: target.provider,
    model: target.model,
    ...(target.effort === undefined ? {} : { effort: target.effort }),
    ...(target.speed === undefined ? {} : { speed: target.speed }),
  }
}

function waitForFinalStatus(thread: AgentThread): Promise<AgentStatus> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (status: AgentStatus) => {
      if (settled || !isFinalStatus(status)) return
      settled = true
      unsubscribe()
      resolve(status)
    }
    const unsubscribe = thread.subscribeAgentStatus((status) => {
      finish(status)
    })
    finish(thread.agentStatus)
  })
}

function isFinalStatus(status: AgentStatus): boolean {
  return status !== "pending_init" && status !== "running"
}
