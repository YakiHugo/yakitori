import { win32 } from "node:path"
import { isUserSession } from "./session-navigation.ts"
import type { AgentThread } from "../core/agent-thread.ts"
import type {
  RolloutItem,
  StoredRolloutItem,
  ThreadMetadata,
} from "../core/rollout.ts"
import type {
  QuestionOrigin,
  SessionEvent,
  SessionPermissionEvent,
  TurnInput,
  TurnInputSubmission,
} from "../core/session-io.ts"
import { replaceInputAttachments } from "../core/user-input.ts"
import { AttachmentConflictError } from "../core/rollout-assets.ts"
import { attachmentFiles } from "../protocol/asset-types.ts"
import type { InputContent } from "../kernel/index.ts"
import type { LiveSessionSnapshot } from "../protocol/rpc-methods.ts"
import { parseUserQuestions } from "../protocol/user-interaction.ts"
import type { ApplicationResult } from "./application-result.ts"
import { ActiveTurnDisplay } from "./active-turn-display.ts"
import { InputQueue } from "./input-queue.ts"
import {
  consoleOperationalFailureReporter,
  reportOperationalFailure,
} from "./operational-errors.ts"
import { QueuedItemService } from "./queued-item-service.ts"
import { mapRolloutEvent } from "./session-event-projection.ts"
import { createSessionLivePresentation } from "./session-live-presentation.ts"
import { conflict, invalidInput } from "./thread-handler-errors.ts"
import type { ThreadServerHandlerOptions } from "./session-handler-contract.ts"
import {
  mapStoredThread,
  threadSeq,
  hostSeq,
  requestAttachmentOwners,
} from "./session-dto.ts"
import {
  requireReadSessionRequest,
  type requireAdmitInputRequest,
  requireAvailableProvider,
  ok,
  fail,
  notFound,
  internalError,
} from "./session-request-validation.ts"
import { INPUT_HANDOFF_WAIT_MS } from "./session-input-limits.ts"
type RolloutPublication = {
  activeDisplay: ActiveTurnDisplay
  rolloutId: string
  firstUserInputId: string | undefined
  processedThrough: number
  turns: Map<string, { inputItemId?: string; accepted: boolean }>
}

function recordTurnInput(
  publication: RolloutPublication,
  item: RolloutItem,
): void {
  if (item.type === "turn_started") {
    publication.turns.set(item.turnId, {
      ...(item.inputItemId === undefined
        ? {}
        : { inputItemId: item.inputItemId }),
      accepted: false,
    })
  } else if (item.type === "response_item" && item.item.item.role === "user") {
    const turn = publication.turns.get(item.item.turnId)
    if (turn?.inputItemId === item.item.id) turn.accepted = true
  }
}

function isInitialUserInput(
  record: StoredRolloutItem,
): record is StoredRolloutItem & {
  item: Extract<RolloutItem, { type: "response_item" }>
} {
  return (
    record.item.type === "response_item" &&
    record.item.item.id.startsWith("input_") &&
    record.item.item.item.role === "user" &&
    record.item.item.item.context === undefined
  )
}

function approvalPreview(action: string, subject?: string): string | undefined {
  if (!subject) return
  if (action === "file_change")
    return subject
      .split(", ")
      .map((path) => win32.basename(path))
      .join(", ")
  if (action === "network_fetch") return URL.parse(subject)?.hostname
  // Thread collaboration uses the MCP action with JSON arguments after the
  // tool name. Other subjects (especially shell commands) can contain secrets.
  if (action === "mcp_tool") return subject.match(/^[\w./-]+(?=\s|$)/)?.[0]
}

function sessionNotifications(
  options: ThreadServerHandlerOptions,
  thread: AgentThread,
  metadata: ThreadMetadata,
  owner: string,
) {
  if (!isUserSession(metadata)) return
  const target = {
    sessionId: thread.id,
    ...(owner === thread.id ? {} : { parentSessionId: owner }),
  }
  const titled = () => {
    const title = options.sidebar.title(thread.id) ?? metadata.title
    return { ...target, ...(title === undefined ? {} : { title }) }
  }
  // Only track questions announced by this live actor. Opening or forking a
  // session must never turn a historical tool result into a new prompt.
  const questions = new Map<string, string>()
  const resolved = (requestId: string, turnId: string) =>
    options.onSessionAttention?.({
      ...target,
      kind: "resolved",
      requestId,
      turnId,
    })
  const resolveQuestions = (id?: string) => {
    for (const [requestId, turnId] of questions) {
      if (id !== undefined && id !== requestId) continue
      questions.delete(requestId)
      resolved(requestId, turnId)
    }
  }
  return {
    observeQuestion(item: RolloutItem) {
      if (
        item.type === "response_item" &&
        item.item.item.role === "user" &&
        item.item.item.context === undefined &&
        item.item.submissionMetadata?.source !== "runtime"
      ) {
        const id = item.item.submissionMetadata?.metadata?.userQuestionId
        resolveQuestions(typeof id === "string" ? id : undefined)
      }
      if (
        item.type !== "item_completed" ||
        item.turnId !== thread.activeTurnId ||
        !("toolCallId" in item.item) ||
        item.item.name !== "request_user_input_async" ||
        item.item.error !== undefined ||
        questions.has(item.item.toolCallId)
      )
        return
      const preview = parseUserQuestions(item.item.output)?.questions[0]?.title
      if (!preview) return
      const requestId = item.item.toolCallId
      questions.set(requestId, item.turnId)
      options.onSessionAttention?.({
        ...titled(),
        kind: "question",
        turnId: item.turnId,
        requestId,
        preview,
      })
    },
    permission(event: SessionPermissionEvent) {
      const { permissionRequestId: requestId, turnId } = event
      if (event.type === "permission.resolved") {
        resolved(requestId, turnId)
        return
      }
      if (
        options.listPendingPermissions &&
        !options
          .listPendingPermissions(thread.id)
          .some((request) => request.permissionRequestId === requestId)
      )
        return
      const preview = approvalPreview(event.action, event.subject)
      options.onSessionAttention?.({
        ...titled(),
        kind: "approval",
        requestId,
        turnId,
        action: event.action,
        ...(preview ? { preview } : {}),
      })
    },
    finish(
      event: Extract<
        SessionEvent,
        { type: "turn.completed" | "turn.failed" | "turn.interrupted" }
      >,
    ) {
      resolveQuestions()
      if (event.input.executionPolicy?.automationAccess) return
      const turnId = event.input.submissionId
      if (event.type === "turn.failed") {
        options.onSessionAttention?.({
          ...titled(),
          kind: "failed",
          turnId,
          preview: event.error.message,
        })
      } else if (
        event.type === "turn.completed" &&
        options.goals?.read(thread.id)?.status !== "active" &&
        (thread.activeTurnId === undefined || thread.activeTurnId === turnId)
      ) {
        options.onRootTurnCompleted?.({
          ...titled(),
          turnId,
          ...(event.completedText ? { preview: event.completedText } : {}),
          ...(event.completion?.reason
            ? { reason: event.completion.reason }
            : {}),
        })
      }
    },
  }
}

export function createSessionEventCoordinator(
  options: ThreadServerHandlerOptions,
) {
  const reporter =
    options.reportOperationalFailure ?? consoleOperationalFailureReporter
  const pumps = new Map<AgentThread, Promise<void>>()
  const pumpReady = new Map<AgentThread, Promise<void>>()
  const publishedThrough = new Map<string, number>()
  const navigationOwners = new WeakMap<AgentThread, string>()
  const activeDisplays = new WeakMap<AgentThread, ActiveTurnDisplay>()
  const admissionTails = new Map<string, Promise<void>>()
  const pendingInitialDrafts = new Map<string, readonly InputContent[]>()
  const pendingSteerDrafts = new Map<string, readonly InputContent[]>()
  const startingQueuedInputs = new Map<string, InputContent>()
  const inputQueue = options.inputQueue ?? new InputQueue()
  const queueOptions = { ...options, inputQueue }
  const queuedItems = new QueuedItemService({
    queue: inputQueue,
    isArchived: async (sessionId) =>
      (await options.sidebar.presentation(sessionId)).archived === true,
    manager: options.manager,
    notifyChanged: (sessionId) => {
      options.notifyQueueChanged?.(sessionId)
      // Recovering an accepted queue head or cancelling the last queued input
      // can restore goal eligibility without another Turn reaching idle.
      options.goals?.wake(sessionId)
    },
    onStarting: (item) =>
      startingQueuedInputs.set(
        `${item.sessionId}\0${item.input.submissionId}`,
        item.input.content,
      ),
    onNotStarted: (item) =>
      startingQueuedInputs.delete(
        `${item.sessionId}\0${item.input.submissionId}`,
      ),
    reporter,
  })
  let closing = false
  let stopPumps: (() => void) | undefined
  const pumpsStopped = new Promise<void>((resolve) => {
    stopPumps = resolve
  })

  async function publishNewRollout(
    threadId: string,
    append: import("../core/thread-store.ts").RolloutAppend,
    publication: RolloutPublication,
  ): Promise<readonly StoredRolloutItem[]> {
    // A fork response can publish a replay before this pump consumes its
    // queued receipts. Side effects must still process each receipt once.
    const after = publication.processedThrough
    const appended = append.records.filter((record) => {
      const seq = hostSeq(record)
      return seq > after && seq <= append.throughSeq
    })
    // Auxiliary writers or a failed delivery can leave a gap. Replay only
    // then; ordinary Session appends already carry their persisted records.
    let records = appended
    const first = records[0]
    if (
      append.throughSeq > after &&
      (first === undefined || hostSeq(first) !== after + 1)
    ) {
      const stored = await options.store.readThread(threadId)
      if (stored === undefined) return []
      const replayed = stored.rollout.filter(
        (record) =>
          hostSeq(record) > after && hostSeq(record) <= append.throughSeq,
      )
      // A staged rollout read omits pending Turn records. The append receipt
      // still owns their assigned identities, so retain it when filling gaps.
      records = [
        ...new Map(
          [...replayed, ...records].map((record) => [record.seq, record]),
        ).values(),
      ].sort((left, right) => left.seq - right.seq)
    }
    if (records.length === 0) return []
    if (records.some((record, index) => hostSeq(record) !== after + index + 1))
      throw new Error("Rollout publication contains a sequence gap.")
    publication.activeDisplay.append(records)
    options.eventHub?.publishDurable(
      records
        .filter(
          (record) => hostSeq(record) > (publishedThrough.get(threadId) ?? 0),
        )
        .map((record) => mapRolloutEvent(record, threadId))
        .filter((event) => event.type !== "session.cursor"),
    )
    const last = records.at(-1)
    if (last !== undefined) {
      publication.processedThrough = hostSeq(last)
      publishedThrough.set(
        threadId,
        Math.max(publishedThrough.get(threadId) ?? 0, hostSeq(last)),
      )
    }
    for (const record of records) {
      if (record.threadId !== threadId) continue
      recordTurnInput(publication, record.item)
      if (isInitialUserInput(record)) {
        publication.firstUserInputId ??= record.item.item.id
        if (publication.firstUserInputId === record.item.item.id)
          maybeGenerateSessionTitle(threadId, record)
      }
      if (record.item.type === "turn_completed") {
        const requestId = record.item.turnId
        options.onTurnRecorded?.(threadId, requestId)
        const key = `${threadId}\0${requestId}`
        const draft = pendingInitialDrafts.get(key)
        pendingInitialDrafts.delete(key)
        const queuedContent = startingQueuedInputs.get(key)
        startingQueuedInputs.delete(key)
        const started = publication.turns.get(requestId)
        publication.turns.delete(requestId)
        if (started !== undefined) {
          const accepted = started.accepted
          if (accepted && draft !== undefined)
            for (const content of draft)
              void discardAdmittedDraftAttachments(threadId, requestId, content)
          if (!accepted)
            void discardUnacceptedRequestAttachments(
              threadId,
              publication.rolloutId,
              requestId,
            )
          if (!accepted && queuedContent !== undefined) {
            for (const ownerId of requestAttachmentOwners(queuedContent))
              if (ownerId !== requestId)
                void discardUnacceptedRequestAttachments(
                  threadId,
                  publication.rolloutId,
                  ownerId,
                )
          }
        }
      }
      if (
        record.item.type === "response_item" &&
        record.item.item.id.startsWith("input_") &&
        record.item.item.item.role === "user"
      ) {
        const requestId = record.item.item.turnId
        const key = `${threadId}\0${requestId}`
        const draft = pendingInitialDrafts.get(key)
        if (draft !== undefined) {
          pendingInitialDrafts.delete(key)
          for (const content of draft)
            void discardAdmittedDraftAttachments(threadId, requestId, content)
        }
      }
      if (
        record.item.type !== "response_item" ||
        !record.item.item.id.startsWith("message_") ||
        record.item.item.item.role !== "user"
      )
        continue
      const requestId = record.item.item.turnId
      const key = `${threadId}\0${requestId}`
      const draft = pendingSteerDrafts.get(key)
      if (draft === undefined) continue
      pendingSteerDrafts.delete(key)
      for (const content of draft)
        void discardAdmittedDraftAttachments(threadId, requestId, content)
    }
    // Replayed gap records restore the transcript but must not post alerts.
    return appended
  }

  // Name an untitled conversation once, from its first user input, when the
  // durable event publishes. The generator re-checks title ownership and
  // never blocks the pump.
  function maybeGenerateSessionTitle(
    threadId: string,
    admitted: StoredRolloutItem & {
      item: Extract<RolloutItem, { type: "response_item" }>
    },
  ) {
    if (options.sessionTitle === undefined) return
    const message = admitted.item.item.item
    if (message.role !== "user") return
    const text = message.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("")
    if (text.trim() === "") return
    const modelSelection = admitted.item.item.submissionMetadata?.modelSelection
    void options.sessionTitle.generate({
      sessionId: threadId,
      text,
      ...(modelSelection === undefined ? {} : { modelSelection }),
    })
  }

  async function ensureEventPump(thread: AgentThread): Promise<void> {
    if (closing) throw new Error("Server handlers are shutting down.")
    const existing = pumpReady.get(thread)
    if (existing !== undefined) {
      await existing
      return
    }
    const ready = (async () => {
      // An evicted actor can still be draining its final events when its
      // replacement is installed. Preserve delivery order across generations.
      for (const [previous, pump] of pumps) {
        if (previous.id === thread.id) await pump
      }
      const stored = await options.store.readThread(thread.id)
      if (!publishedThrough.has(thread.id)) {
        publishedThrough.set(
          thread.id,
          stored === undefined ? 0 : threadSeq(stored),
        )
      }
      const activeDisplay = new ActiveTurnDisplay()
      activeDisplays.set(thread, activeDisplay)
      const installed = thread.snapshot()
      const owner =
        installed.metadata.placement === "side"
          ? (installed.metadata.parentThreadId ?? thread.id)
          : thread.id
      navigationOwners.set(thread, owner)
      const notices = sessionNotifications(
        options,
        thread,
        installed.metadata,
        owner,
      )
      const initialTurnId = installed.activeTurnId
      const publication = {
        activeDisplay,
        rolloutId: installed.metadata.rolloutId,
        firstUserInputId: stored?.rollout
          .filter(
            (record) =>
              stored.metadata.placement !== "side" ||
              record.threadId === thread.id,
          )
          .find(isInitialUserInput)?.item.item.id,
        processedThrough: publishedThrough.get(thread.id) ?? 0,
        turns: new Map<string, { inputItemId?: string; accepted: boolean }>(),
      }
      for (const record of stored?.rollout ?? []) {
        if (hostSeq(record) > (publishedThrough.get(thread.id) ?? 0)) break
        if (initialTurnId !== undefined) activeDisplay.append([record])
        if (record.threadId !== thread.id) continue
        recordTurnInput(publication, record.item)
        if (record.item.type === "turn_completed")
          publication.turns.delete(record.item.turnId)
      }
      const pump = (async () => {
        const presentation = createSessionLivePresentation((event) =>
          options.eventHub?.publishTransient(event),
        )
        for (;;) {
          const event = await Promise.race([
            thread.nextEvent(),
            pumpsStopped.then(() => undefined),
          ])
          if (event === undefined) break
          if (event.type === "rollout.appended") {
            presentation.flush()
            let appended: readonly StoredRolloutItem[]
            try {
              appended = await publishNewRollout(thread.id, event, publication)
            } catch (error) {
              reportOperationalFailure(reporter, {
                component: "thread-event-pump",
                operation: "replay-rollout",
                cause: error,
                sessionId: thread.id,
              })
              // A failed history read must not block runtime terminal events.
              // A later append can catch up from the unchanged durable cursor.
              options.eventHub?.publishTransient({
                type: "session.error",
                sessionId: thread.id,
                operation: "persistence",
                message: `Session history could not be read: ${
                  error instanceof Error
                    ? error.message
                    : "unknown storage error"
                }`,
                createdAt: new Date().toISOString(),
              })
              continue
            }
            for (const record of appended)
              if (record.threadId === thread.id)
                notices?.observeQuestion(record.item)
            continue
          }
          presentation.publish(event)
          if (event.type === "permission") {
            options.notifySidebarChanged?.(owner)
            notices?.permission(event.event)
          }
          if (
            event.type === "turn.completed" ||
            event.type === "turn.failed" ||
            event.type === "turn.interrupted"
          ) {
            publication.activeDisplay.finish(event.input.submissionId)
            notices?.finish(event)
          }
        }
        presentation.flush()
      })()
      pump
        .catch((error) => {
          reportOperationalFailure(reporter, {
            component: "thread-event-pump",
            operation: "deliver",
            cause: error,
            sessionId: thread.id,
          })
        })
        .finally(() => {
          pumps.delete(thread)
          pumpReady.delete(thread)
        })
      pumps.set(thread, pump)
      queuedItems.install(thread)
      if (stored?.metadata.placement !== "side")
        options.goals?.install(thread, async () => {
          if (closing || inputQueue.list(thread.id).length > 0) return false
          const presentation = await options.sidebar.presentation(thread.id)
          if (presentation.archived) return false
          return (
            inputQueue.list(thread.id).length === 0 &&
            ![...admissionTails.keys()].some((key) =>
              key.startsWith(`${thread.id}\0`),
            )
          )
        })
    })()
    pumpReady.set(thread, ready)
    try {
      await ready
    } catch (error) {
      pumpReady.delete(thread)
      throw error
    }
  }

  async function resumeRequired(threadId: string): Promise<AgentThread> {
    const thread = await options.manager.resumeThread(threadId)
    if (thread === undefined) {
      throw notFound(`Session ${threadId} was not found.`, {
        sessionId: threadId,
      })
    }
    await ensureEventPump(thread)
    return thread
  }

  async function withAdmissionLock<T>(
    sessionId: string,
    requestId: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const key = `${sessionId}\0${requestId}`
    const previous = admissionTails.get(key) ?? Promise.resolve()
    let release!: () => void
    const tail = new Promise<void>((resolve) => {
      release = resolve
    })
    admissionTails.set(key, tail)
    await previous
    try {
      return await run()
    } finally {
      release()
      if (admissionTails.get(key) === tail) admissionTails.delete(key)
      options.goals?.wake(sessionId)
    }
  }

  type PromotedContent = Readonly<{
    content: InputContent
    rollback: (() => Promise<void>) | undefined
  }>

  const promoteRequestAttachments = async (
    rolloutId: string,
    requestId: string,
    content: InputContent,
  ): Promise<PromotedContent> => {
    const attachments = content.attachments
    const files = attachmentFiles(attachments)
    if (files.every((attachment) => "url" in attachment.file)) {
      return { content, rollback: undefined }
    }
    if (options.rolloutAssets === undefined) {
      throw invalidInput("Attachments require rollout asset storage.")
    }
    try {
      const allStagedInSession = files.every(
        (attachment) =>
          "url" in attachment.file ||
          (attachment.file.rolloutId === rolloutId &&
            attachment.file.path.startsWith("attachments/staging/")),
      )
      const promotion = allStagedInSession
        ? await options.rolloutAssets.promoteAttachments(
            rolloutId,
            requestId,
            attachments,
          )
        : await options.rolloutAssets.copyAttachments(
            rolloutId,
            requestId,
            attachments,
          )
      return {
        content: replaceInputAttachments(content, promotion.attachments),
        rollback: promotion.rollback,
      }
    } catch (error) {
      if (error instanceof AttachmentConflictError) {
        throw conflict("Input was not submitted: request_conflict.", {
          reason: "request_conflict",
        })
      }
      throw error
    }
  }

  const discardAdmittedDraftAttachments = async (
    sessionId: string,
    requestId: string,
    content: InputContent,
  ) => {
    const drafts = attachmentFiles(content.attachments).filter(
      (attachment) =>
        !("url" in attachment.file) &&
        attachment.file.path.startsWith("attachments/staging/"),
    )
    if (drafts.length === 0) return
    try {
      await options.rolloutAssets?.discardDraftAttachments(drafts)
      options.releaseDraftRolloutAssets?.(
        drafts.flatMap((attachment) =>
          "url" in attachment.file ? [] : [attachment.file.rolloutId],
        ),
      )
    } catch (error) {
      reportOperationalFailure(reporter, {
        component: "thread-handlers",
        operation: "discard-admitted-draft-attachments",
        cause: error,
        sessionId,
        turnId: requestId,
      })
    }
  }

  const discardUnacceptedRequestAttachments = async (
    sessionId: string,
    rolloutId: string,
    requestId: string,
  ) => {
    try {
      await options.rolloutAssets?.discardRequestAttachments(
        rolloutId,
        requestId,
      )
    } catch (error) {
      reportOperationalFailure(reporter, {
        component: "thread-handlers",
        operation: "discard-unaccepted-request-attachments",
        cause: error,
        sessionId,
        turnId: requestId,
      })
    }
  }

  async function startOrSteerInput(
    sessionId: string,
    input: TurnInput,
    questionOrigin?: QuestionOrigin,
  ): Promise<TurnInputSubmission> {
    // Completion briefly owns the Session after steering closes. This safety
    // boundary prevents a stuck persistence barrier from retaining an RPC;
    // it does not wait for an active model or tool to finish.
    const handoffDeadline = Date.now() + INPUT_HANDOFF_WAIT_MS
    for (;;) {
      // Attachment promotion or a previous handoff can outlive an actor.
      const current = await resumeRequired(sessionId)
      const submitted = await current.startOrSteer(input, questionOrigin)
      if (
        submitted.type !== "not_submitted" ||
        submitted.reason !== "turn_finishing"
      )
        return submitted
      const remaining = handoffDeadline - Date.now()
      if (remaining <= 0) return submitted
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timeout)
          unsubscribe()
          resolve()
        }
        const unsubscribe = current.subscribeStatus((status) => {
          if (status !== "active") finish()
        })
        const timeout = setTimeout(finish, remaining)
        if (current.status !== "active") finish()
      })
    }
  }

  async function trackSteeredDraft(
    sessionId: string,
    requestId: string,
    content: InputContent,
  ): Promise<void> {
    if (content.attachments.length === 0) return
    const key = `${sessionId}\0${requestId}`
    pendingSteerDrafts.set(key, [
      ...(pendingSteerDrafts.get(key) ?? []),
      content,
    ])
    // The Turn may record the input before draft tracking is installed.
    const stored = await options.store.readThread(sessionId)
    const recorded = stored?.rollout.some(
      ({ threadId, item }) =>
        threadId === sessionId &&
        item.type === "response_item" &&
        item.item.turnId === requestId &&
        item.item.item.role === "user" &&
        item.item.item.context === undefined,
    )
    if (recorded) {
      const drafts = pendingSteerDrafts.get(key) ?? []
      pendingSteerDrafts.delete(key)
      for (const draft of drafts)
        await discardAdmittedDraftAttachments(sessionId, requestId, draft)
    }
  }

  type SubmitInput = (
    thread: AgentThread,
    content: InputContent,
  ) => Promise<TurnInputSubmission>

  // Interactive and non-interactive submissions share the same request files.
  // Keep promotion, admission and any rollback under the same request lock.
  const submitTurnInput = async (
    request: ReturnType<typeof requireAdmitInputRequest>,
    submit: SubmitInput,
  ) => {
    return await withAdmissionLock(
      request.sessionId,
      request.requestId,
      async () => {
        const thread = await resumeRequired(request.sessionId)
        const rolloutId = thread.snapshot().metadata.rolloutId
        const promoted = await promoteRequestAttachments(
          rolloutId,
          request.requestId,
          request.content,
        )
        const content = promoted.content
        // Session may have appended an admission even when its durability
        // fence failed. Keep promoted files for a retry with the same request
        // ID; deleting them would leave a durable queued attachment dangling.
        const draftKey = `${request.sessionId}\0${request.requestId}`
        const submitted = await submit(thread, content)
        const result = { submitted, content, rolloutId }
        if (submitted.type === "not_submitted") {
          await promoted.rollback?.()
          return result
        }
        if (submitted.type === "steered") {
          await trackSteeredDraft(
            request.sessionId,
            request.requestId,
            request.content,
          )
          return result
        }
        const hasAttachments = request.content.attachments.length !== 0
        if (hasAttachments)
          pendingInitialDrafts.set(draftKey, [
            ...(pendingInitialDrafts.get(draftKey) ?? []),
            request.content,
          ])
        // A fast Turn can publish before draft tracking is installed. Reading
        // after acceptance also covers retries after the original cleanup event.
        if (submitted.type === "replayed" || hasAttachments) {
          const stored = await options.store.readThread(request.sessionId)
          const accepted = stored?.rollout.some(
            ({ threadId, item }) =>
              threadId === request.sessionId &&
              item.type === "response_item" &&
              item.item.id === submitted.inputItemId,
          )
          const completed = stored?.rollout.some(
            ({ threadId, item }) =>
              threadId === request.sessionId &&
              item.type === "turn_completed" &&
              item.turnId === submitted.turnId,
          )
          const drafts = pendingInitialDrafts.get(draftKey) ?? []
          if (accepted || completed) pendingInitialDrafts.delete(draftKey)
          if (accepted)
            for (const draft of drafts)
              await discardAdmittedDraftAttachments(
                request.sessionId,
                request.requestId,
                draft,
              )
          if (completed && !accepted) {
            await promoted.rollback?.()
            await discardUnacceptedRequestAttachments(
              request.sessionId,
              rolloutId,
              request.requestId,
            )
          }
        }
        return result
      },
    )
  }

  const admitTurnInput = async (
    request: ReturnType<typeof requireAdmitInputRequest>,
    submit: SubmitInput,
  ) => {
    await options.prepareModelRouting?.()
    if ((await options.sidebar.presentation(request.sessionId)).archived)
      throw conflict("Restore this conversation before sending a message.")
    requireAvailableProvider(
      request.modelSelection?.provider,
      options.availableProviders,
    )
    const { submitted, content } = await submitTurnInput(request, submit)
    if (submitted.type === "not_submitted")
      throw conflict(`Input was not submitted: ${submitted.reason}.`, {
        reason: submitted.reason,
      })
    const response = {
      requestId: request.requestId,
      turnId: submitted.turnId,
      content,
    }
    if (submitted.type === "steered") return ok(response)
    if (submitted.inputItemId === undefined)
      throw internalError("Input admission did not return an input item.")
    return ok({ ...response, inputId: submitted.inputItemId })
  }

  const unsubscribeThreadInstalled =
    options.manager.subscribeThreadInstalled(ensureEventPump)
  // A durable completion can precede the actor going idle. Refresh status at
  // the running transition, when the sidebar can read both facts together.
  let runningOwners = new Map<string, string>()
  const unsubscribeRunning = options.manager.subscribeRunningTurnCount(() => {
    const previous = runningOwners
    runningOwners = new Map(
      options.manager.runningSessionIds.map((id) => {
        const thread = options.manager.getThread(id)
        return [id, (thread && navigationOwners.get(thread)) || id]
      }),
    )
    for (const id of new Set([...previous.keys(), ...runningOwners.keys()])) {
      if (previous.has(id) !== runningOwners.has(id))
        options.notifySidebarChanged?.(
          runningOwners.get(id) ?? previous.get(id) ?? id,
        )
    }
  })

  async function readLiveSession(
    input: unknown,
  ): Promise<ApplicationResult<LiveSessionSnapshot>> {
    try {
      const { sessionId } = requireReadSessionRequest(input)
      for (;;) {
        const live = options.manager.getThread(sessionId)
        if (live !== undefined) await ensureEventPump(live)
        const turnId = live?.snapshot().activeTurnId
        const activeTurn =
          live === undefined || turnId === undefined
            ? undefined
            : activeDisplays.get(live)?.capture(turnId)
        const published =
          live === undefined ? undefined : publishedThrough.get(sessionId)
        const summary =
          await options.store.readProjectedThreadSummary(sessionId)
        if (summary === undefined)
          throw notFound(`Session ${sessionId} was not found.`, { sessionId })
        const watermarkSeq = Math.min(
          summary.seq + 1,
          published ?? Number.MAX_SAFE_INTEGER,
        )
        const records =
          activeTurn?.records.filter(
            (record) => hostSeq(record) <= watermarkSeq,
          ) ?? []
        const session = await mapStoredThread(
          { metadata: summary, rollout: records },
          activeTurn === undefined ? undefined : live,
          queueOptions,
          summary,
        )
        const current = options.manager.getThread(sessionId)
        // A start or completion can race filesystem catch-up. Capture a
        // replacement snapshot before publishing a watermark for that actor.
        if (current !== live || current?.snapshot().activeTurnId !== turnId)
          continue
        return ok({
          session: {
            ...session,
            seq: watermarkSeq,
            ...(activeTurn === undefined && session.active
              ? {
                  active: false,
                  status:
                    summary.latestTurnOutcome === "failed" ? "failed" : "idle",
                }
              : {}),
          },
          watermarkSeq,
          ...(activeTurn === undefined
            ? {}
            : {
                activeTurn: {
                  turnId: activeTurn.turnId,
                  ...(activeTurn.activityBefore === undefined
                    ? {}
                    : { activityBefore: activeTurn.activityBefore }),
                  events: records
                    .map((record) => mapRolloutEvent(record, sessionId))
                    .filter((event) => event.type !== "session.cursor"),
                },
              }),
        })
      }
    } catch (error) {
      return fail(error, reporter, "read-live-session")
    }
  }

  async function resetHistory(sessionId: string) {
    // Drain the old actor before resetting cursor and display state.
    await Promise.all(
      [...pumps.entries()]
        .filter(([thread]) => thread.id === sessionId)
        .map(([, pump]) => pump),
    )
    publishedThrough.delete(sessionId)
    for (const pending of [
      pendingInitialDrafts,
      pendingSteerDrafts,
      startingQueuedInputs,
    ])
      for (const key of pending.keys())
        if (key.startsWith(`${sessionId}\0`)) pending.delete(key)
    queuedItems.deleteSession(sessionId)
    options.eventHub?.resetSession(sessionId)
    options.notifySessionHistoryReset?.(sessionId)
  }
  function advanceWatermark(sessionId: string, seq: number) {
    publishedThrough.set(
      sessionId,
      Math.max(publishedThrough.get(sessionId) ?? 0, seq),
    )
  }
  const forgetWatermark = (id: string) => publishedThrough.delete(id)
  const hasPendingSteer = (key: string) => pendingSteerDrafts.has(key)
  return {
    reporter,
    queueOptions,
    queuedItems,
    ensureEventPump,
    resumeRequired,
    withAdmissionLock,
    promoteRequestAttachments,
    discardAdmittedDraftAttachments,
    discardUnacceptedRequestAttachments,
    startOrSteerInput,
    trackSteeredDraft,
    admitTurnInput,
    submitTurnInput,
    readLiveSession,
    resetHistory,
    advanceWatermark,
    forgetWatermark,
    hasPendingSteer,
    async close() {
      closing = true
      unsubscribeThreadInstalled()
      unsubscribeRunning()
      await queuedItems.close()
      stopPumps?.()
      await Promise.allSettled([...admissionTails.values()])
      await Promise.allSettled([...pumpReady.values()])
      await Promise.allSettled([...pumps.values()])
      if (options.inputQueue === undefined) inputQueue.close()
    },
  }
}
export type SessionEventCoordinator = ReturnType<
  typeof createSessionEventCoordinator
>
