import type { TurnInput } from "../core/session-io.ts"
import { InputRole } from "../kernel/index.ts"
import { fingerprintInputAdmission } from "../kernel/operation.ts"
import { InputQueueFullError } from "./input-queue.ts"
import {
  QueuedInputTooLargeError,
  QueuedSessionArchivedError,
} from "./queued-item-service.ts"
import { conflict, invalidInput } from "./thread-handler-errors.ts"
import type {
  ThreadServerHandlerOptions,
  ThreadServerHandlers,
} from "./session-handler-contract.ts"
import { requireStoredThread, requestAttachmentOwners } from "./session-dto.ts"
import {
  requireReadSessionRequest,
  requireAdmitInputRequest,
  requireAvailableProvider,
  requireRecord,
  requireSessionId,
  requireInputId,
  ok,
  fail,
  notFound,
  internalError,
} from "./session-request-validation.ts"
import type { SessionEventCoordinator } from "./session-event-coordinator.ts"
import {
  DEFAULT_MAX_INPUT_BYTES,
  MAX_QUEUED_INPUT_TEXT_BYTES,
} from "./session-input-limits.ts"
export function createQueueHandlers(
  options: ThreadServerHandlerOptions,
  coordinator: SessionEventCoordinator,
): Pick<
  ThreadServerHandlers,
  | "queueInput"
  | "listQueuedInputs"
  | "updateQueuedInput"
  | "reorderQueuedInputs"
  | "startQueuedInput"
> {
  const {
    reporter,
    queuedItems,
    promoteRequestAttachments,
    discardAdmittedDraftAttachments,
    discardUnacceptedRequestAttachments,
  } = coordinator
  return {
    async queueInput(input, mode) {
      try {
        const request = requireAdmitInputRequest(
          input,
          options.maxInputBytes ?? MAX_QUEUED_INPUT_TEXT_BYTES,
          options.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES,
        )
        if (request.role !== undefined && request.role !== InputRole.User)
          throw invalidInput("Only user input can be queued.")
        if (mode === "start_or_queue") await options.prepareModelRouting?.()
        if ((await options.sidebar.presentation(request.sessionId)).archived)
          throw conflict("Restore this conversation before sending a message.")
        requireAvailableProvider(
          request.modelSelection?.provider,
          options.availableProviders,
        )
        const toTurn = (content: TurnInput["content"]): TurnInput => ({
          submissionId: request.requestId,
          content,
          ...(request.modelSelection && {
            modelSelection: request.modelSelection,
          }),
          ...(request.metadata && { metadata: request.metadata }),
          ...(request.parentInputId && {
            parentInputId: request.parentInputId,
          }),
        })
        const item = await queuedItems.withLock(request.sessionId, async () => {
          // Decide and enqueue under one lock. A third send cannot overtake
          // the second if the active turn finishes during attachment I/O.
          if (
            mode === "start_or_queue" &&
            !queuedItems.list(request.sessionId).length
          ) {
            const { submitted, content } = await coordinator.submitTurnInput(
              request,
              (thread, promoted) => thread.startIfIdle(toTurn(promoted)),
            )
            if (submitted.type !== "not_submitted") {
              if (submitted.type === "steered" || !submitted.inputItemId)
                throw internalError("Expected a durable start or replay.")
              return {
                requestId: request.requestId,
                turnId: submitted.turnId,
                inputId: submitted.inputItemId,
                content,
              }
            }
            if (submitted.reason !== "not_idle")
              throw conflict(`Input was not submitted: ${submitted.reason}.`, {
                reason: submitted.reason,
              })
          }
          const stored = await requireStoredThread(
            options.store,
            request.sessionId,
          )
          const existing = queuedItems.getByRequest(
            request.sessionId,
            request.requestId,
          )
          if (existing !== undefined) {
            const retry = await promoteRequestAttachments(
              stored.metadata.rolloutId,
              request.requestId,
              request.content,
            )
            try {
              if (
                fingerprintInputAdmission({
                  role: InputRole.User,
                  content: existing.input.content,
                  modelSelection: existing.input.modelSelection,
                  metadata: existing.input.metadata,
                  parentInputId: existing.input.parentInputId,
                }) !==
                fingerprintInputAdmission({
                  role: InputRole.User,
                  content: retry.content,
                  modelSelection: request.modelSelection,
                  metadata: request.metadata,
                  parentInputId: request.parentInputId,
                })
              )
                throw conflict("Input was not queued: request_conflict.")
            } catch (error) {
              await retry.rollback?.()
              throw error
            }
            await discardAdmittedDraftAttachments(
              request.sessionId,
              request.requestId,
              request.content,
            )
            return existing
          }
          const rolloutId = stored.metadata.rolloutId
          const promoted = await promoteRequestAttachments(
            rolloutId,
            request.requestId,
            request.content,
          )
          const turnInput = toTurn(promoted.content)
          try {
            const queued = queuedItems.enqueue(request.sessionId, turnInput)
            await discardAdmittedDraftAttachments(
              request.sessionId,
              request.requestId,
              request.content,
            )
            return queued
          } catch (error) {
            await promoted.rollback?.()
            throw error
          }
        })
        if ("inputId" in item) return ok(item)
        queuedItems.wake(request.sessionId)
        return ok({
          requestId: request.requestId,
          turnId: request.requestId,
          inputId: item.id,
          content: item.input.content,
          ...(mode === "start_or_queue" && { queued: true as const }),
        })
      } catch (error) {
        return fail(
          error instanceof InputQueueFullError ||
            error instanceof QueuedInputTooLargeError
            ? invalidInput(error.message)
            : error,
          reporter,
          "queue-input",
        )
      }
    },

    async listQueuedInputs(input) {
      try {
        const { sessionId } = requireReadSessionRequest(input)
        if ((await options.store.readThreadMetadata(sessionId)) === undefined)
          throw notFound(`Session ${sessionId} was not found.`, { sessionId })
        return ok({ items: queuedItems.list(sessionId) })
      } catch (error) {
        return fail(error, reporter, "list-queued-inputs")
      }
    },

    async updateQueuedInput(input) {
      try {
        const record = requireRecord(input, "Queue update must be an object.")
        const inputId = requireInputId(record.inputId, "inputId")
        const request = requireAdmitInputRequest(
          input,
          options.maxInputBytes ?? MAX_QUEUED_INPUT_TEXT_BYTES,
          options.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES,
        )
        requireAvailableProvider(
          request.modelSelection?.provider,
          options.availableProviders,
        )
        const item = await queuedItems.withLock(request.sessionId, async () => {
          const existing = queuedItems.get(request.sessionId, inputId)
          if (existing === undefined)
            throw notFound("Queued input was not found.")
          const stored = await requireStoredThread(
            options.store,
            request.sessionId,
          )
          const rolloutId = stored.metadata.rolloutId
          const sameAttachments =
            JSON.stringify(request.content.attachments) ===
            JSON.stringify(existing.input.content.attachments)
          if (
            !sameAttachments &&
            request.requestId === existing.input.submissionId
          )
            throw invalidInput("Attachment edits require a new requestId.")
          if (
            !sameAttachments &&
            queuedItems.getByRequest(request.sessionId, request.requestId) !==
              undefined
          )
            throw conflict("Attachment owner is already used by queued input.")
          const promoted = sameAttachments
            ? { content: request.content, rollback: undefined }
            : await promoteRequestAttachments(
                rolloutId,
                request.requestId,
                request.content,
              )
          const updatedInput: TurnInput = {
            ...existing.input,
            content: promoted.content,
            ...(request.modelSelection === undefined
              ? {}
              : { modelSelection: request.modelSelection }),
          }
          try {
            const updated = queuedItems.update(
              request.sessionId,
              inputId,
              updatedInput,
            )
            if (updated === undefined)
              throw notFound("Queued input was not found.")
            await discardAdmittedDraftAttachments(
              request.sessionId,
              request.requestId,
              request.content,
            )
            if (!sameAttachments) {
              for (const ownerId of requestAttachmentOwners(
                existing.input.content,
              ))
                await discardUnacceptedRequestAttachments(
                  request.sessionId,
                  rolloutId,
                  ownerId,
                )
            }
            return updated
          } catch (error) {
            await promoted.rollback?.()
            throw error
          }
        })
        return ok({ item })
      } catch (error) {
        return fail(
          error instanceof QueuedInputTooLargeError
            ? invalidInput(error.message)
            : error,
          reporter,
          "update-queued-input",
        )
      }
    },

    async reorderQueuedInputs(input) {
      try {
        const record = requireRecord(input, "Queue reorder must be an object.")
        const sessionId = requireSessionId(record.sessionId, "sessionId")
        if (
          !Array.isArray(record.inputIds) ||
          !record.inputIds.every((id) => typeof id === "string")
        )
          throw invalidInput("inputIds must be an array of input IDs.")
        const inputIds = record.inputIds as string[]
        const items = await queuedItems.withLock(sessionId, async () => {
          const currentIds = queuedItems.list(sessionId).map((item) => item.id)
          if (
            currentIds.length !== inputIds.length ||
            new Set(inputIds).size !== currentIds.length ||
            inputIds.some((id) => !currentIds.includes(id))
          )
            throw invalidInput(
              "Reorder must include every queued input exactly once.",
            )
          return queuedItems.reorder(sessionId, inputIds)
        })
        return ok({ items })
      } catch (error) {
        return fail(error, reporter, "reorder-queued-inputs")
      }
    },

    async startQueuedInput(input) {
      try {
        const record = requireRecord(input, "Queue start must be an object.")
        const sessionId = requireSessionId(record.sessionId, "sessionId")
        const inputId =
          record.inputId === undefined
            ? undefined
            : requireInputId(record.inputId, "inputId")
        const result = await queuedItems.withLock(sessionId, async () => {
          const item =
            inputId === undefined
              ? queuedItems.list(sessionId)[0]
              : queuedItems.get(sessionId, inputId)
          if (item === undefined) throw notFound("Queued input was not found.")
          const thread = options.manager.getThread(sessionId)
          if (thread === undefined)
            throw conflict(
              "Resume this conversation before starting queued input.",
            )
          const submission = await queuedItems.start(thread, item)
          if (submission.type === "not_submitted")
            throw conflict(
              `Queued input was not started: ${submission.reason}.`,
            )
          if (submission.type !== "started" && submission.type !== "replayed")
            throw internalError("Queue start returned an unexpected result.")
          return { item, submission }
        })
        if (result.submission.inputItemId === undefined)
          throw internalError("Queued input did not return an input item.")
        return ok({
          requestId: result.item.input.submissionId,
          turnId: result.submission.turnId,
          inputId: result.submission.inputItemId,
          content: result.item.input.content,
        })
      } catch (error) {
        return fail(
          error instanceof QueuedSessionArchivedError
            ? conflict(error.message)
            : error,
          reporter,
          "start-queued-input",
        )
      }
    },

    // Steering injects input into an already-running Turn (Codex turn/steer).
    // Unlike session/input, acceptance is ephemeral: the input becomes durable
    // when the Turn records it at its next sampling point, so the response
    // carries the steered Turn id rather than a durable input event.
  }
}
