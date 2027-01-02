import type { StoredThread } from "../core/rollout.ts"
import { fingerprintTurnInput } from "../core/session-io.ts"
import type { ThreadManager } from "../core/thread-manager.ts"
import type { ThreadStore } from "../core/thread-store.ts"
import { createUserInput } from "../core/user-input.ts"
import type { JsonValue, ModelSelection } from "../kernel/index.ts"
import { isJsonObject } from "../protocol/json.ts"
import {
  createThreadReader,
  type ListThreadsInput,
  type ReadThreadInput,
  type ThreadNavigation,
  ThreadCollaborationError,
} from "./thread-collaboration-read.ts"
import { threadMessageSubmissionId } from "./thread-message-identity.ts"

export type {
  ListThreadsInput,
  ReadThreadInput,
} from "./thread-collaboration-read.ts"
export { ThreadCollaborationError } from "./thread-collaboration-read.ts"
export const MAX_THREAD_WAIT_MS = 300_000
export type ThreadRequest = Readonly<{
  threadId: string
  turnId: string
  requestId: string
}>
export type ThreadRequestResult = ThreadRequest &
  Readonly<{
    status:
      | "running"
      | "completed"
      | "failed"
      | "interrupted"
      | "delivery_incomplete"
      | "not_found"
    // External engines report turn completion, not model input consumption.
    consumed: boolean | null
    answerItemIds?: readonly string[]
    completionReason?: "truncated" | "refused"
    error?: string
  }>
export type CreateThreadRequest = Readonly<{
  engine: string
  model: string
  reasoningEffort?: string
  title?: string
  message: string
  requestId: string
}>
export type BoundThreadCollaboration = {
  task?(
    request:
      | { action: "list"; before?: number }
      | { action: "stop" | "accept"; taskId: string },
  ): Promise<JsonValue>
  list(request?: ListThreadsInput): Promise<JsonValue>
  read(request: ReadThreadInput): Promise<JsonValue>
  send(request: {
    threadId: string
    requestId: string
    message: string
  }): Promise<JsonValue>
  wait(
    requests: readonly ThreadRequest[],
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<{
    reason: "completed" | "timeout" | "aborted"
    results: readonly ThreadRequestResult[]
  }>
  models?(engine?: string): Promise<JsonValue>
  create?(
    request: CreateThreadRequest,
    signal?: AbortSignal,
  ): Promise<JsonValue>
}
export type ThreadCollaboration = {
  bind(
    sourceThreadId: string,
    turnId?: string,
    mode?: "super_agent",
  ): BoundThreadCollaboration
}

export function validateThreadMessage(request: {
  requestId: string
  message: string
}) {
  if (
    !request.requestId.trim() ||
    request.requestId.length > 512 ||
    !request.message.trim() ||
    request.message.length > 65_536
  )
    throw new ThreadCollaborationError(
      "invalid_input",
      "A request_id of at most 512 characters and a non-empty message of at most 65536 characters are required.",
    )
}

// Same-service collaboration is separate from subagent ownership. Durable
// admission and consumption live in the recipient rollout, so callers can
// resume tracking a returned request without an in-memory task registry.
export function createThreadCollaboration(input: {
  navigation: ThreadNavigation
  store: ThreadStore
  getThreadManager: () => ThreadManager
  external?: {
    hasSession(id: string): boolean
    isSideSession(id: string): boolean
    send(
      source: string,
      request: Parameters<BoundThreadCollaboration["send"]>[0] & {
        guard?: { expectedTurnId?: string }
      },
    ): Promise<ThreadRequest & { accepted: boolean; delivery: string }>
    subscribe(id: string, changed: () => void): { close(): void }
    result(source: string, request: ThreadRequest): ThreadRequestResult
  }
}) {
  const reader = createThreadReader(input)
  return {
    bind(sourceThreadId: string, _turnId?: string, mode?: "super_agent") {
      return {
        list: reader.list,
        read: reader.read,
        async send(request: {
          threadId: string
          requestId: string
          message: string
          modelSelection?: ModelSelection
          guard?: { expectedTurnId?: string }
        }) {
          validateThreadMessage(request)
          if (sourceThreadId === request.threadId)
            throw new ThreadCollaborationError(
              "self_target",
              "Send to another thread; use the current turn for your own work.",
            )
          const externalSource = input.external?.hasSession(sourceThreadId)
          const source = externalSource
            ? undefined
            : await input.store.readThreadMetadata(sourceThreadId)
          if (!externalSource && !source)
            throw new ThreadCollaborationError(
              "source_not_found",
              "The source thread no longer exists.",
            )
          const agent = source?.metadata?.agent
          if (
            (isJsonObject(agent) && agent.kind === "subagent") ||
            source?.placement === "side" ||
            (externalSource && input.external?.isSideSession(sourceThreadId))
          )
            throw new ThreadCollaborationError(
              "invalid_source",
              "Only independent main sessions can send thread messages.",
            )
          if (input.external?.hasSession(request.threadId))
            return input.external.send(sourceThreadId, request)
          const manager = input.getThreadManager()
          const storedTarget = await input.store.readThread(request.threadId)
          if (storedTarget?.metadata.placement === "side")
            throw new ThreadCollaborationError(
              "side_session",
              "Send to an independent main session.",
            )
          const targetAgent = storedTarget?.metadata.metadata?.agent
          if (isJsonObject(targetAgent) && targetAgent.kind === "subagent")
            throw new ThreadCollaborationError(
              "target_is_subagent",
              "This target belongs to a subagent tree. Use its owning agent controller instead of independent-session messaging.",
            )
          const turnInput = {
            submissionId: threadMessageSubmissionId(
              sourceThreadId,
              request.threadId,
              request.requestId,
            ),
            content: createUserInput(request.message),
            ...(request.modelSelection && {
              modelSelection: request.modelSelection,
            }),
            provenance: { sourceThreadId, sourceRequestId: request.requestId },
          }
          // A revert replaces visible history, not a durable admission. Keep
          // receipt lookup scoped to the recipient's own records: forks inherit
          // readable history but never the source actor's accepted requests.
          const replayRetainedReceipt = (versions: readonly StoredThread[]) => {
            for (const [index, version] of versions.entries()) {
              const admittedReceipt = version.rollout.find(
                ({ threadId, item }) =>
                  threadId === request.threadId &&
                  item.type === "thread_message_admitted" &&
                  item.submissionId === turnInput.submissionId &&
                  item.sourceThreadId === sourceThreadId &&
                  item.sourceRequestId === request.requestId,
              )?.item
              if (admittedReceipt?.type !== "thread_message_admitted") continue
              // The live Session owns durability and retry repair for current
              // admissions. Only retained versions need an out-of-session replay.
              if (index === 0) break
              if (
                admittedReceipt.requestFingerprint !==
                fingerprintTurnInput(turnInput)
              )
                throw new ThreadCollaborationError(
                  "request_conflict",
                  "This request_id was already used with different content. Reuse IDs only for an identical retry.",
                )
              return {
                accepted: true as const,
                requestId: request.requestId,
                threadId: request.threadId,
                turnId: admittedReceipt.targetTurnId,
                delivery: "replayed" as const,
              }
            }
          }
          let versions = await input.store.readThreadVersions(request.threadId)
          const replay = replayRetainedReceipt(versions)
          if (replay !== undefined) return replay
          const target = await manager.resumeThread(request.threadId)
          if (target === undefined)
            throw new ThreadCollaborationError(
              "thread_not_found",
              `Thread ${request.threadId} was not found in this service's store.`,
            )
          if (
            manager.getThread(request.threadId) !== target ||
            target.snapshot().metadata.rolloutId !==
              versions[0]?.metadata.rolloutId
          ) {
            // Resume can cross a same-session revert. Recheck its new history
            // before routing to an actor that no longer owns the checked receipt.
            versions = await input.store.readThreadVersions(request.threadId)
            const replay = replayRetainedReceipt(versions)
            if (replay !== undefined) return replay
          }
          if (
            manager.getThread(request.threadId) !== target ||
            target.snapshot().metadata.rolloutId !==
              versions[0]?.metadata.rolloutId
          )
            throw new ThreadCollaborationError(
              "turn_finishing",
              "The recipient changed while checking this request. Retry with the same request_id.",
            )
          // A first message may set the model. Never apply it as a steering
          // override to a user turn that raced a delayed creation retry.
          const admitted = request.guard?.expectedTurnId
            ? await target.steer(turnInput, request.guard.expectedTurnId)
            : request.modelSelection || request.guard
              ? await target.startIfIdle(turnInput)
              : await target.startOrSteer(turnInput)
          if (admitted.type === "not_submitted")
            throw new ThreadCollaborationError(
              admitted.reason,
              admitted.reason === "request_conflict"
                ? "This request_id was already used with different content. Reuse IDs only for an identical retry."
                : "The recipient did not accept this message. Retry with the same request_id after its turn finishes.",
            )
          return {
            accepted: true as const,
            requestId: request.requestId,
            threadId: request.threadId,
            turnId: admitted.turnId,
            delivery: admitted.type,
          }
        },
        async wait(
          requests: readonly ThreadRequest[],
          timeoutMs = 30_000,
          signal?: AbortSignal,
        ) {
          if (
            !requests.length ||
            requests.length > 100 ||
            !Number.isSafeInteger(timeoutMs) ||
            timeoutMs < 0 ||
            timeoutMs > MAX_THREAD_WAIT_MS
          )
            throw new ThreadCollaborationError(
              "invalid_input",
              `Wait requires 1 to 100 requests and timeout_ms between 0 and ${MAX_THREAD_WAIT_MS}.`,
            )
          // Foreground coordination can observe receipts, never park the
          // conversation waiting for a worker. Still reject invalid timeouts.
          if (mode === "super_agent") timeoutMs = 0
          const manager = input.getThreadManager()
          let generation = 0
          let notify = () => {}
          const subscriptions: Array<() => void> = []
          const subscribed = new Set<string>()
          const changed = () => {
            generation++
            notify()
          }
          const subscribe = (threadId: string) => {
            if (subscribed.has(threadId)) return
            if (input.external?.hasSession(threadId)) {
              const subscription = input.external.subscribe(threadId, changed)
              subscribed.add(threadId)
              subscriptions.push(() => subscription.close())
              return
            }
            const thread = manager.getThread(threadId)
            if (thread === undefined) return
            subscribed.add(threadId)
            subscriptions.push(thread.subscribeStatus(changed))
          }
          const deadline = Date.now() + timeoutMs
          try {
            for (const request of requests) subscribe(request.threadId)
            // A recipient can be resumed while the waiter is reading storage.
            subscriptions.push(
              manager.subscribeThreadInstalled(async (thread) => {
                if (
                  requests.some((request) => request.threadId === thread.id)
                ) {
                  subscribe(thread.id)
                  changed()
                }
              }),
            )
            for (;;) {
              const observed = generation
              // A status change starts a new pass. Never reuse a snapshot across passes.
              const histories = new Map<
                string,
                {
                  activeTurnId: string | undefined
                  current: Promise<StoredThread | undefined>
                  versions?: Promise<readonly StoredThread[]>
                }
              >()
              const results = await Promise.all(
                requests.map(async (request) => {
                  const { threadId } = request
                  if (input.external?.hasSession(threadId))
                    return input.external.result(sourceThreadId, request)
                  let history = histories.get(threadId)
                  if (!history) {
                    // Observe liveness first so a turn finishing during the
                    // read forces another pass instead of a stale terminal result.
                    history = {
                      activeTurnId: manager.getThread(threadId)?.snapshot()
                        .activeTurnId,
                      current: input.store.readThread(threadId),
                    }
                    histories.set(threadId, history)
                  }
                  const result = requestResult(
                    await history.current,
                    request,
                    sourceThreadId,
                    history.activeTurnId,
                  )
                  if (result.status !== "not_found") return result
                  history.versions ??= input.store.readThreadVersions(threadId)
                  for (const version of await history.versions) {
                    const historical = requestResult(
                      version,
                      request,
                      sourceThreadId,
                      history.activeTurnId,
                    )
                    if (historical.status !== "not_found") return historical
                  }
                  return result
                }),
              )
              if (signal?.aborted)
                return { reason: "aborted" as const, results }
              if (results.some((result) => result.status !== "running"))
                return { reason: "completed" as const, results }
              const remaining = deadline - Date.now()
              if (remaining <= 0) return { reason: "timeout" as const, results }
              if (generation !== observed) continue
              await new Promise<void>((resolve) => {
                const done = () => {
                  clearTimeout(timer)
                  signal?.removeEventListener("abort", done)
                  notify = () => {}
                  resolve()
                }
                const timer = setTimeout(done, remaining)
                notify = done
                signal?.addEventListener("abort", done, { once: true })
                if (signal?.aborted || generation !== observed) done()
              })
            }
          } finally {
            for (const unsubscribe of subscriptions) unsubscribe()
          }
        },
      }
    },
  }
}
function requestResult(
  stored: StoredThread | undefined,
  request: ThreadRequest,
  sourceThreadId: string,
  activeTurnId: string | undefined,
): ThreadRequestResult {
  if (stored === undefined)
    return { ...request, status: "not_found", consumed: false }
  const id = threadMessageSubmissionId(
    sourceThreadId,
    request.threadId,
    request.requestId,
  )
  const admission = stored.rollout.find(
    ({ item, threadId }) =>
      threadId === request.threadId &&
      item.type === "thread_message_admitted" &&
      item.submissionId === id &&
      item.sourceThreadId === sourceThreadId &&
      item.sourceRequestId === request.requestId &&
      item.targetTurnId === request.turnId,
  )
  if (admission === undefined)
    return { ...request, status: "not_found", consumed: false }
  const consumed = stored.rollout.some(
    ({ item, threadId }) =>
      threadId === request.threadId &&
      item.type === "thread_message_consumed" &&
      item.submissionId === id &&
      item.targetTurnId === request.turnId,
  )
  const terminal = stored.rollout.find(
    ({ item, threadId }) =>
      threadId === request.threadId &&
      item.type === "turn_completed" &&
      item.turnId === request.turnId,
  )?.item
  if (terminal?.type === "turn_completed") {
    if (!consumed)
      return { ...request, status: "delivery_incomplete", consumed }
    return {
      ...request,
      status:
        terminal.outcome === "completed"
          ? "completed"
          : terminal.outcome === "failed"
            ? "failed"
            : "interrupted",
      consumed,
      ...(terminal.completion?.reason === undefined
        ? {}
        : { completionReason: terminal.completion.reason }),
      answerItemIds:
        terminal.completion?.answerItemIds ??
        stored.rollout
          .flatMap(({ item }) =>
            item.type === "response_item" &&
            item.item.turnId === request.turnId &&
            item.item.item.role === "assistant"
              ? [item.item.id]
              : [],
          )
          .slice(-1),
      ...(terminal.error === undefined
        ? {}
        : { error: terminal.error.message }),
    }
  }
  return {
    ...request,
    status:
      activeTurnId === request.turnId
        ? "running"
        : consumed
          ? "interrupted"
          : "delivery_incomplete",
    consumed,
  }
}
