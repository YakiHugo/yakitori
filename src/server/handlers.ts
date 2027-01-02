import { listSessions, searchSessions } from "./session-workbench.ts"
import { replaceInputAttachments } from "../core/user-input.ts"
import {
  createRequestId,
  type InputContent,
  InputRole,
  isKernelEvent,
  isRequestId,
} from "../kernel/index.ts"
import { assetSourceKey } from "../protocol/asset-types.ts"
import { MAX_EXEC_TIMEOUT_MS } from "../protocol/input-queue.ts"
import { isJsonObject } from "../protocol/json.ts"
import {
  isVisualizationContent,
  isVisualizationId,
  type VisualizationAddress,
} from "../protocol/visualization.ts"
import {
  liveProjectIds,
  mapStoredThread,
  mapThreadSummary,
  sideChatsByParent,
  requestAttachmentOwners,
  requireRolloutAssets,
  requireStoredThread,
  turnIdForInput,
} from "./session-dto.ts"
import { createSideSessionHandlers } from "./session-side-handlers.ts"
import { createSessionEventCoordinator } from "./session-event-coordinator.ts"
import {
  mapRolloutEvent,
  modelUserInputContent,
} from "./session-event-projection.ts"
import type {
  ThreadServerHandlerOptions,
  ThreadServerHandlers,
} from "./session-handler-contract.ts"
import { DEFAULT_MAX_INPUT_BYTES } from "./session-input-limits.ts"
import { createQueueHandlers } from "./session-queue-handlers.ts"
import {
  applySessionCreateDefaults,
  decodeSearchCursor,
  encodeSearchCursor,
  fail,
  internalError,
  notFound,
  ok,
  optionalModelSelectionField,
  requireAdmitInputRequest,
  requireAvailableProvider,
  requireCancelInputRequest,
  requireCancelTurnRequest,
  requireCompactSessionRequest,
  requireCreateSessionRequest,
  requireDeleteSessionRequest,
  requireOptionalSequence,
  requireReadSessionRequest,
  requireRecord,
  requireRequestId,
  requireResolvePermissionRequest,
  requireRevertSessionRequest,
  requireSearchSessionOccurrencesRequest,
  requireSessionId,
  requireSteerInputRequest,
  requireString,
} from "./session-request-validation.ts"
import { isUserSession } from "./session-navigation.ts"
import { parseSidebarChange } from "./session-sidebar.ts"
import { resolveContainingProjectId } from "./session-workspace.ts"
import { conflict, invalidInput } from "./thread-handler-errors.ts"
import { readWorkspaceGitInfo } from "./workspace.ts"
import { parseUsageRead } from "./usage/read-params.ts"

function visualizationAddress(
  request: Record<string, unknown>,
): VisualizationAddress {
  if (!isVisualizationId(request.id))
    throw invalidInput("Invalid visualization id.")
  return {
    sessionId: requireSessionId(request.sessionId, "sessionId"),
    rolloutId: requireString(request.rolloutId, "rolloutId"),
    turnId: requireString(request.turnId, "turnId"),
    id: request.id,
  }
}

// App-server projection over the live Session actor and canonical rollout.
// It translates host DTOs only; execution never reads this projection.
export function createThreadServerHandlers(
  options: ThreadServerHandlerOptions,
  coordinator = createSessionEventCoordinator(options),
): ThreadServerHandlers {
  const {
    reporter,
    queueOptions,
    queuedItems,
    ensureEventPump,
    resumeRequired,
    withAdmissionLock,
    promoteRequestAttachments,
    discardUnacceptedRequestAttachments,
    startOrSteerInput,
    trackSteeredDraft,
    admitTurnInput,
    submitTurnInput,
    readLiveSession,
    resetHistory,
    advanceWatermark,
    hasPendingSteer,
  } = coordinator
  const handlers: ThreadServerHandlers = {
    close: coordinator.close,
    ...createSideSessionHandlers(options, coordinator),
    async createSession(input = {}, reservedThreadId, owner) {
      try {
        // Only internal callers can select a different, server-resolved profile.
        const request = await applySessionCreateDefaults(
          requireCreateSessionRequest(input),
          owner && options.sessionDefaults
            ? { ...options.sessionDefaults, ...owner }
            : options.sessionDefaults,
        )
        let resolvedProjectId = request.projectId
        if (resolvedProjectId !== undefined) {
          const project = await options.projectStore?.readProject(
            resolvedProjectId,
          )
          if (project === undefined) {
            throw invalidInput("projectId must name an existing project.", {
              field: "projectId",
            })
          }
        } else if (
          request.workingDirectory !== undefined &&
          options.projectStore !== undefined
        ) {
          resolvedProjectId = await resolveContainingProjectId(
            options.projectStore,
            request.workingDirectory,
          )
        }
        const gitInfo =
          request.workingDirectory === undefined
            ? undefined
            : await readWorkspaceGitInfo({
                cwd: request.workingDirectory,
              }).catch(() => undefined)
        const thread = await options.manager.createThread({
          ...request,
          ...(resolvedProjectId === undefined
            ? {}
            : { projectId: resolvedProjectId }),
          ...(reservedThreadId && { threadId: reservedThreadId }),
          ...(gitInfo === undefined ? {} : { gitInfo }),
          ...(request.parentSessionId === undefined
            ? {}
            : { parentThreadId: request.parentSessionId }),
        })
        await ensureEventPump(thread)
        const stored = await requireStoredThread(options.store, thread.id)
        const metadataRecord = stored.rollout[0]
        if (metadataRecord === undefined) {
          throw internalError("Created Thread contained an empty rollout.")
        }
        const event = mapRolloutEvent(metadataRecord, thread.id)
        if (!isKernelEvent(event)) {
          throw internalError(
            "Created Thread did not contain Session metadata.",
          )
        }
        advanceWatermark(thread.id, event.seq)
        options.eventHub?.publishDurable([event])
        return ok({
          session: await mapStoredThread(stored, thread, queueOptions),
          event,
        })
      } catch (error) {
        return fail(error, reporter, "create-session")
      }
    },

    async readSidebar() {
      try {
        return ok(await options.sidebar.read())
      } catch (error) {
        return fail(error, reporter, "read-sidebar")
      }
    },
    async updateSidebar(input) {
      try {
        const change = parseSidebarChange(input)
        if (change.type === "session" && change.archived !== undefined) {
          // Queue dispatch and archive transitions share admission ownership.
          // Otherwise a queued start could race the idle check and run hidden.
          return await queuedItems.withLock(change.sessionId, async () => {
            if (
              change.archived === true &&
              options.manager.getThread(change.sessionId)?.snapshot()
                .activeTurnId !== undefined
            )
              throw conflict(
                "Wait for the active turn to finish before archiving.",
              )
            const sidebar = await options.sidebar.update(change)
            if (!change.archived) options.goals?.wake(change.sessionId)
            return ok(sidebar)
          })
        }
        return ok(await options.sidebar.update(change))
      } catch (error) {
        return fail(error, reporter, "update-sidebar")
      }
    },

    async readUsage(input = {}) {
      try {
        const params = parseUsageRead(input)
        if (!options.usage) throw internalError("Usage service is unavailable.")
        return ok({ usage: await options.usage.read(params) })
      } catch (error) {
        return fail(error, reporter, "read-usage")
      }
    },

    async refreshUsagePricing() {
      try {
        if (!options.usage) throw internalError("Usage service is unavailable.")
        return ok({ pricing: await options.usage.refreshPricing() })
      } catch (error) {
        return fail(error, reporter, "refresh-usage-pricing")
      }
    },
    async listWorkbench(input = {}) {
      try {
        return ok(await listSessions(options, input, "workbench"))
      } catch (error) {
        return fail(error, reporter, "list-workbench")
      }
    },
    async searchWorkbench(input = {}) {
      try {
        return ok(await searchSessions(options, input, "workbench"))
      } catch (error) {
        return fail(error, reporter, "search-workbench")
      }
    },
    async listSessions(input = {}) {
      try {
        return ok(await listSessions(options, input, "native"))
      } catch (error) {
        return fail(error, reporter, "list-sessions")
      }
    },
    async searchSessions(input = {}) {
      try {
        return ok(await searchSessions(options, input, "native"))
      } catch (error) {
        return fail(error, reporter, "search-sessions")
      }
    },

    async searchSessionOccurrences(input) {
      try {
        const request = requireSearchSessionOccurrencesRequest(input)
        const resource = JSON.stringify([
          "session-occurrences",
          request.sessionId,
          request.toolActivity,
        ])
        const storeCursor =
          request.cursor === undefined
            ? undefined
            : decodeSearchCursor(
                request.cursor,
                resource,
                request.searchTerm,
                request.limit,
              )
        const result = await options.store.searchThreadOccurrences({
          threadId: request.sessionId,
          searchTerm: request.searchTerm,
          visibleOnly: true,
          ...(request.toolActivity ? { toolActivity: true } : {}),
          limit: request.limit,
          ...(storeCursor === undefined ? {} : { cursor: storeCursor }),
        })
        if (result === undefined) {
          throw notFound(`Session ${request.sessionId} was not found.`, {
            sessionId: request.sessionId,
          })
        }
        return ok({
          data: result.occurrences,
          ...(result.nextCursor === undefined
            ? {}
            : {
                nextCursor: encodeSearchCursor(
                  resource,
                  request.searchTerm,
                  request.limit,
                  result.nextCursor,
                ),
              }),
        })
      } catch (error) {
        return fail(error, reporter, "search-session-occurrences")
      }
    },

    async readSessionSummary(input) {
      try {
        const { sessionId } = requireReadSessionRequest(input)
        const summary = await options.store.readThreadSummary(sessionId)
        if (summary === undefined)
          throw notFound(`Session ${sessionId} was not found.`, { sessionId })
        const presented = {
          ...summary,
          ...(await options.sidebar.presentation(sessionId)),
        }
        const sides = (await sideChatsByParent(options, [sessionId])).get(
          sessionId,
        )
        return ok(
          mapThreadSummary(
            presented,
            await liveProjectIds(options, [summary]),
            options,
            sides,
          ),
        )
      } catch (error) {
        return fail(error, reporter, "read-session-summary")
      }
    },

    async mateMode(input) {
      try {
        const params = requireRecord(input, "Expected a Mate mode request.")
        const sessionId = requireSessionId(params.sessionId, "sessionId")
        const { mode } = params
        if (mode !== undefined && mode !== "normal" && mode !== "super_agent")
          throw invalidInput('mode must be "normal" or "super_agent".')
        if (
          Object.keys(params).some(
            (key) => key !== "sessionId" && key !== "mode",
          )
        )
          throw invalidInput("Unexpected Mate mode field.")
        if (!options.mateMode) throw conflict("Mate mode is unavailable.")
        return ok(await options.mateMode(sessionId, mode))
      } catch (error) {
        return fail(error, reporter, "mate-mode")
      }
    },

    async readSession(input) {
      try {
        const { sessionId } = requireReadSessionRequest(input)
        const live = options.manager.getThread(sessionId)
        // Spawned children bypass handler admission. Attach their one event
        // consumer before the subscription snapshot establishes its watermark.
        if (live !== undefined) await ensureEventPump(live)
        const stored = await options.store.readThread(sessionId)
        if (stored === undefined) {
          throw notFound(`Session ${sessionId} was not found.`, { sessionId })
        }
        return ok({
          session: await mapStoredThread(stored, live, queueOptions),
        })
      } catch (error) {
        return fail(error, reporter, "read-session")
      }
    },

    async listAgents(input) {
      try {
        const { sessionId } = requireReadSessionRequest(input)
        const stored = await options.store.readThread(sessionId)
        if (stored === undefined) {
          throw notFound(`Session ${sessionId} was not found.`, { sessionId })
        }
        return ok({
          agents: (await options.listAgents?.(stored)) ?? [],
        })
      } catch (error) {
        return fail(error, reporter, "list-agents")
      }
    },

    async listSkills(input) {
      try {
        const { sessionId } = requireReadSessionRequest(input)
        const metadata = await options.store.readThreadMetadata(sessionId)
        const external =
          metadata === undefined
            ? options.readExternalSessionLocation?.(sessionId)
            : undefined
        if (metadata === undefined && external === undefined) {
          throw notFound(`Session ${sessionId} was not found.`, { sessionId })
        }
        if (options.listSessionSkills === undefined) {
          return ok({ skills: [] })
        }
        const workingDirectory =
          metadata?.workingDirectory ??
          external?.workingDirectory ??
          options.sessionDefaults?.workingDirectory
        if (workingDirectory === undefined) return ok({ skills: [] })
        const projectId = metadata?.projectId ?? external?.projectId
        const discovered = await options.listSessionSkills({
          sessionId,
          workingDirectory,
          ...(projectId === undefined ? {} : { projectId }),
        })
        return ok({
          skills: discovered
            .filter((skill) => skill.enabled !== false)
            .map((skill) => ({
              name: skill.name,
              description: skill.description,
              path: skill.path,
              scope: skill.scope,
            })),
        })
      } catch (error) {
        return fail(error, reporter, "list-skills")
      }
    },

    async closeSession(input) {
      try {
        const { sessionId } = requireDeleteSessionRequest(input)
        if (!(await options.manager.closeThread(sessionId))) {
          throw notFound(`Session ${sessionId} was not found.`, { sessionId })
        }
        return ok({ sessionId })
      } catch (error) {
        return fail(error, reporter, "close-session")
      }
    },

    async revertSession(input) {
      try {
        const request = requireRevertSessionRequest(
          input,
          options.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES,
        )
        if ((await options.sidebar.presentation(request.sessionId)).archived)
          throw conflict("Restore this conversation before sending a message.")
        requireAvailableProvider(
          request.modelSelection?.provider,
          options.availableProviders,
        )
        return await queuedItems.withLock(request.sessionId, async () => {
          const source = await requireStoredThread(
            options.store,
            request.sessionId,
          )
          const beforeTurnId = turnIdForInput(source, request.atInputId)
          const sourceInput = source.rollout.find(
            ({ item }) =>
              item.type === "response_item" &&
              item.item.id === request.atInputId,
          )?.item
          let editedContent: InputContent | undefined
          if (request.content !== undefined) {
            if (
              sourceInput?.type !== "response_item" ||
              sourceInput.item.item.role !== "user"
            )
              throw invalidInput("Edited input must be a user message.")
            const sourceContent = modelUserInputContent(sourceInput.item.item)
            const sourceAttachments = sourceContent.attachments
            editedContent = {
              ...request.content,
              ...(request.content.references === undefined &&
              sourceContent.references !== undefined
                ? { references: sourceContent.references }
                : {}),
            }
            for (const attachment of editedContent.attachments) {
              if (
                !sourceAttachments.some(
                  (original) =>
                    assetSourceKey(original.file) ===
                      assetSourceKey(attachment.file) &&
                    original.name === attachment.name &&
                    original.mediaType === attachment.mediaType &&
                    (!("storyboard" in attachment) ||
                      ("storyboard" in original &&
                        original.durationMs === attachment.durationMs &&
                        assetSourceKey(original.storyboard.file) ===
                          assetSourceKey(attachment.storyboard.file))) &&
                    original.sizeBytes === attachment.sizeBytes,
                )
              )
                throw invalidInput(
                  "Edited attachments must reference attachments from the source input.",
                )
            }
          }
          const previouslyDeferred =
            options.goals?.deferContinuation(request.sessionId, true) ?? false
          let replaced = false
          let resubmitted = false
          try {
            const reverted = await options.manager.revertThread({
              threadId: request.sessionId,
              beforeTurnId,
              onHistoryReplaced: async () => {
                replaced = true
                await resetHistory(request.sessionId)
              },
            })
            const rolloutId = reverted.thread.snapshot().metadata.rolloutId
            await ensureEventPump(reverted.thread)
            if (editedContent !== undefined) {
              const submissionId = createRequestId()
              const attachments = editedContent.attachments
              const copied =
                attachments.length === 0
                  ? undefined
                  : await requireRolloutAssets(options).copyAttachments(
                      rolloutId,
                      submissionId,
                      attachments,
                    )
              const submitted = await reverted.thread.startIfIdle({
                submissionId,
                content:
                  copied === undefined
                    ? editedContent
                    : replaceInputAttachments(
                        editedContent,
                        copied.attachments,
                      ),
                ...(request.modelSelection === undefined
                  ? {}
                  : { modelSelection: request.modelSelection }),
              })
              if (submitted.type !== "started") {
                await options.rolloutAssets?.discardRequestAttachments(
                  rolloutId,
                  submissionId,
                )
                throw conflict(
                  `Edited input was not started: ${submitted.type}.`,
                )
              }
              resubmitted = true
            }
            await options.store.flushThread(request.sessionId)
            const snapshot = await readLiveSession({
              sessionId: request.sessionId,
            })
            if (!snapshot.ok) return snapshot
            advanceWatermark(request.sessionId, snapshot.value.watermarkSeq)
            options.notifySidebarChanged?.(request.sessionId)
            return ok({
              session: snapshot.value.session,
              historyEndSeqExclusive:
                (reverted.result.historyEndSeqExclusive ?? 1) + 1,
            })
          } finally {
            options.goals?.deferContinuation(
              request.sessionId,
              replaced ? !resubmitted : previouslyDeferred,
            )
          }
        })
      } catch (error) {
        return fail(error, reporter, "revert-session")
      }
    },

    async admitInput(input, admission) {
      try {
        const request = requireAdmitInputRequest(
          input,
          options.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES,
        )
        if (request.role !== undefined && request.role !== InputRole.User) {
          throw invalidInput(
            "Only user input can be submitted to a live Session.",
            {
              field: "role",
            },
          )
        }
        if (
          admission !== "start_if_idle" &&
          (await options.mateMode?.(request.sessionId))?.mode === "super_agent"
        )
          return await handlers.queueInput(input, "start_or_queue")
        return await admitTurnInput(request, (thread, content) => {
          const submission = {
            submissionId: request.requestId,
            content,
            ...(request.modelSelection === undefined
              ? {}
              : { modelSelection: request.modelSelection }),
            ...(request.metadata === undefined
              ? {}
              : { metadata: request.metadata }),
            ...(request.parentInputId === undefined
              ? {}
              : { parentInputId: request.parentInputId }),
          }
          return admission === "start_if_idle"
            ? thread.startIfIdle(submission)
            : startOrSteerInput(thread.id, submission)
        })
      } catch (error) {
        return fail(error, reporter, "admit-input")
      }
    },

    async execSession(input, automationAccess) {
      try {
        await options.prepareModelRouting?.()
        const record = requireRecord(input, "session/exec")
        const sessionId = requireSessionId(record.sessionId, "sessionId")
        if (options.hasExternalSession?.(sessionId)) {
          throw invalidInput(
            `Session ${sessionId} belongs to an external engine and is not supported by native session/exec.`,
            { field: "sessionId", reason: "unsupported_engine" },
          )
        }
        const request = requireAdmitInputRequest(
          input,
          options.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES,
        )
        const approvalMode = record.approvalMode
        if (
          approvalMode !== "noninteractive-deny" &&
          approvalMode !== "noninteractive-auto"
        ) {
          throw invalidInput(
            'approvalMode must be "noninteractive-deny" or "noninteractive-auto".',
            { field: "approvalMode" },
          )
        }
        const timeoutMs = record.timeoutMs
        if (
          timeoutMs !== undefined &&
          (typeof timeoutMs !== "number" ||
            !Number.isInteger(timeoutMs) ||
            timeoutMs <= 0 ||
            timeoutMs > MAX_EXEC_TIMEOUT_MS)
        ) {
          throw invalidInput(
            `timeoutMs must be an integer between 1 and ${MAX_EXEC_TIMEOUT_MS}.`,
            { field: "timeoutMs" },
          )
        }
        const metadata = await options.store.readThreadMetadata(sessionId)
        if (metadata === undefined) {
          throw notFound(`Session ${sessionId} was not found.`, { sessionId })
        }
        if (!isUserSession(metadata)) {
          throw invalidInput(
            `Session ${sessionId} is not a root user session.`,
            { field: "sessionId" },
          )
        }
        if ((await options.sidebar.presentation(sessionId)).archived) {
          throw conflict(`Session ${sessionId} is archived.`, {
            sessionId,
            reason: "session_archived",
          })
        }
        if (request.modelSelection !== undefined) {
          requireAvailableProvider(
            request.modelSelection.provider,
            options.availableProviders,
          )
        }
        return await queuedItems.withLock(sessionId, async () => {
          if (queuedItems.list(sessionId).length > 0) {
            throw conflict(`Session ${sessionId} has queued inputs waiting.`, {
              sessionId,
              reason: "session_busy",
            })
          }
          const unsuppressGoal = options.goals?.suppress(sessionId)
          try {
            const { submitted, rolloutId } = await submitTurnInput(
              request,
              async (thread, content) => {
                const snapshot = thread.snapshot()
                const resolvedModelSelection =
                  request.modelSelection ??
                  (snapshot.configuration === undefined &&
                  snapshot.inheritedModelChoice === undefined
                    ? await options.readDefaultModelSelection?.()
                    : undefined)
                return thread.startIfIdle({
                  submissionId: request.requestId,
                  ...(automationAccess
                    ? { source: "runtime" as const, purpose: "task" as const }
                    : {}),
                  content,
                  ...(resolvedModelSelection === undefined
                    ? {}
                    : { modelSelection: resolvedModelSelection }),
                  ...(request.metadata === undefined
                    ? {}
                    : { metadata: request.metadata }),
                  executionPolicy: {
                    approvalMode,
                    ...(automationAccess && { automationAccess }),
                    ...(timeoutMs === undefined ? {} : { timeoutMs }),
                  },
                })
              },
            )
            if (
              submitted.type !== "started" &&
              submitted.type !== "replayed"
            ) {
              if (
                submitted.type === "not_submitted" &&
                submitted.reason === "not_idle"
              ) {
                throw conflict(`Session ${sessionId} is busy.`, {
                  sessionId,
                  reason: "session_busy",
                })
              }
              throw conflict(
                `Session ${sessionId} could not accept non-interactive execution.`,
                {
                  sessionId,
                  reason:
                    submitted.type === "not_submitted"
                      ? submitted.reason
                      : "unexpected_steering",
                },
              )
            }
            return ok({
              sessionId,
              rolloutId,
              turnId: submitted.turnId,
              requestId: request.requestId,
            })
          } finally {
            unsuppressGoal?.()
          }
        })
      } catch (error) {
        return fail(error, reporter, "exec-session")
      }
    },

    async admitQuestionAnswer(input) {
      try {
        const request = requireAdmitInputRequest(
          input,
          options.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES,
        )
        return await admitTurnInput(request, (thread, content) =>
          startOrSteerInput(
            thread.id,
            {
              submissionId: request.requestId,
              purpose: "question_answer",
              content,
              ...(request.modelSelection === undefined
                ? {}
                : { modelSelection: request.modelSelection }),
              ...(request.metadata === undefined
                ? {}
                : { metadata: request.metadata }),
            },
            input.questionOrigin,
          ),
        )
      } catch (error) {
        return fail(error, reporter, "admit-question-answer")
      }
    },

    // Queue storage owns the input until the core accepts a Turn start. It is
    // editable while waiting and independent of replay.
    ...createQueueHandlers(options, coordinator),
    async steerInput(input) {
      try {
        await options.prepareModelRouting?.()
        const request = requireSteerInputRequest(
          input,
          options.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES,
        )
        if ((await options.sidebar.presentation(request.sessionId)).archived)
          throw conflict("Restore this conversation before sending a message.")
        requireAvailableProvider(
          request.modelSelection?.provider,
          options.availableProviders,
        )
        return await withAdmissionLock(
          request.sessionId,
          request.requestId,
          async () => {
            const thread = await resumeRequired(request.sessionId)
            const steerKey = `${request.sessionId}\0${request.requestId}`
            // A consumed steering draft can disappear while attachment promotion
            // reads it. Reject accepted human request IDs before touching assets.
            const stored = await options.store.readThread(request.sessionId)
            if (
              hasPendingSteer(steerKey) ||
              stored?.rollout.some(
                ({ item }) =>
                  (item.type === "turn_started" &&
                    item.turnId === request.requestId) ||
                  (item.type === "response_item" &&
                    item.item.turnId === request.requestId &&
                    item.item.item.role === "user" &&
                    item.item.item.context === undefined),
              )
            ) {
              throw conflict("Input was not submitted: request_conflict.", {
                reason: "request_conflict",
              })
            }
            const rolloutId = thread.snapshot().metadata.rolloutId
            const promoted = await promoteRequestAttachments(
              rolloutId,
              request.requestId,
              request.content,
            )
            const submitted = await thread
              .steer(
                {
                  submissionId: request.requestId,
                  content: promoted.content,
                  ...(request.modelSelection === undefined
                    ? {}
                    : { modelSelection: request.modelSelection }),
                  ...(request.metadata === undefined
                    ? {}
                    : { metadata: request.metadata }),
                },
                request.expectedTurnId,
              )
              .catch(async (error: unknown) => {
                await promoted.rollback?.()
                throw error
              })
            if (submitted.type === "not_submitted") {
              await promoted.rollback?.()
              throw conflict(`Input was not submitted: ${submitted.reason}.`, {
                reason: submitted.reason,
              })
            }
            await trackSteeredDraft(
              request.sessionId,
              request.requestId,
              request.content,
            )
            // Steering acceptance is ephemeral. Preserve draft assets until the
            // model records this input, so a lost response or an interrupted Turn
            // leaves the client's draft retryable.
            return ok({
              requestId: request.requestId,
              turnId: submitted.turnId,
              content: promoted.content,
            })
          },
        )
      } catch (error) {
        return fail(error, reporter, "steer-input")
      }
    },

    async resumeTurn(input) {
      try {
        await options.prepareModelRouting?.()
        const record = requireRecord(
          input,
          "Turn resume request must be an object.",
        )
        const sessionId = requireSessionId(record.sessionId, "sessionId")
        const requestId = requireRequestId(record.requestId)
        const expectedTurnId = requireString(
          record.expectedTurnId,
          "expectedTurnId",
        )
        const { modelSelection } = optionalModelSelectionField(
          record,
          "modelSelection",
        )
        if ((await options.sidebar.presentation(sessionId)).archived)
          throw conflict("Restore this conversation before resuming.")
        const submitted = await withAdmissionLock(
          sessionId,
          requestId,
          async () => {
            const thread = await resumeRequired(sessionId)
            return thread.resumeTurn({
              requestId,
              expectedTurnId,
              ...(modelSelection === undefined ? {} : { modelSelection }),
            })
          },
        )
        if (submitted.type !== "started" && submitted.type !== "replayed")
          throw conflict("This Turn can no longer be resumed.", {
            reason:
              submitted.type === "not_submitted"
                ? submitted.reason
                : "unexpected_steering",
          })
        return ok({ requestId, turnId: submitted.turnId })
      } catch (error) {
        return fail(error, reporter, "resume-turn")
      }
    },

    async compactSession(input) {
      try {
        await options.prepareModelRouting?.()
        const request = requireCompactSessionRequest(input)
        if ((await options.sidebar.presentation(request.sessionId)).archived) {
          throw conflict("Restore this conversation before compacting.")
        }
        const requestId = request.requestId ?? createRequestId()
        const submitted = await withAdmissionLock(
          request.sessionId,
          requestId,
          async () => {
            const thread = await resumeRequired(request.sessionId)
            return thread.compact(requestId)
          },
        )
        if (submitted.type === "not_submitted")
          throw conflict(`Compaction was not submitted: ${submitted.reason}.`, {
            reason: submitted.reason,
          })
        if (submitted.type !== "started" && submitted.type !== "replayed")
          throw internalError("Compaction unexpectedly queued or steered.")
        return ok({
          requestId,
          turnId: submitted.turnId,
        })
      } catch (error) {
        return fail(error, reporter, "compact-session")
      }
    },

    async cancelInput(input) {
      try {
        const request = requireCancelInputRequest(input)
        const item = await queuedItems.withLock(request.sessionId, async () => {
          const queued = queuedItems.get(request.sessionId, request.inputId)
          if (queued === undefined)
            throw conflict(
              `Input ${request.inputId} is already started or unknown.`,
            )
          if (!queuedItems.delete(request.sessionId, request.inputId))
            throw conflict(
              `Input ${request.inputId} is already started or unknown.`,
            )
          return queued
        })
        const stored = await requireStoredThread(
          options.store,
          request.sessionId,
        )
        for (const ownerId of requestAttachmentOwners(item.input.content))
          await discardUnacceptedRequestAttachments(
            request.sessionId,
            stored.metadata.rolloutId,
            ownerId,
          )
        return ok({
          sessionId: request.sessionId,
          inputId: request.inputId,
        })
      } catch (error) {
        return fail(error, reporter, "cancel-input")
      }
    },

    async cancelTurn(input) {
      try {
        const request = requireCancelTurnRequest(input)
        const thread = await resumeRequired(request.sessionId)
        options.goals?.pauseForInterrupt(request.sessionId, request.turnId)
        // This only acknowledges the cancellation request. The event pump
        // publishes the terminal outcome after cleanup and persistence.
        const requested = await thread.interruptTurn(
          request.turnId,
          "reason" in request && typeof request.reason === "string"
            ? request.reason
            : undefined,
        )
        if (!requested) {
          throw notFound(`Active Turn ${request.turnId} was not found.`, {
            sessionId: request.sessionId,
            turnId: request.turnId,
          })
        }
        return ok({
          sessionId: request.sessionId,
          turnId: request.turnId,
        })
      } catch (error) {
        return fail(error, reporter, "cancel-turn")
      }
    },

    async resolvePermission(input) {
      try {
        const request = requireResolvePermissionRequest(input)
        await resumeRequired(request.sessionId)
        if (
          !(
            options.resolvePermission?.({
              sessionId: request.sessionId,
              permissionRequestId: request.permissionRequestId,
              behavior: request.behavior,
              turnId: request.turnId,
              ...(request.reason === undefined
                ? {}
                : { reason: request.reason }),
            }) ?? false
          )
        ) {
          throw notFound(
            `Active permission ${request.permissionRequestId} was not found.`,
            { permissionRequestId: request.permissionRequestId },
          )
        }
        return ok(request)
      } catch (error) {
        return fail(error, reporter, "resolve-permission")
      }
    },

    async readInputStatus(input) {
      try {
        const record = requireRecord(
          input,
          "Input status request must be an object.",
        )
        const sessionId = requireSessionId(record.sessionId, "sessionId")
        if (
          !Array.isArray(record.requestIds) ||
          !record.requestIds.every(
            (id): id is string => typeof id === "string" && isRequestId(id),
          )
        )
          throw invalidInput("requestIds must contain valid request IDs.")
        const status = await options.store.readInputAdmissions(sessionId, [
          ...new Set(record.requestIds),
        ])
        if (status === undefined)
          throw notFound(`Session ${sessionId} was not found.`, { sessionId })
        return ok({
          rolloutId: status.metadata.rolloutId,
          seq: status.endSeq + 1,
          events: status.records
            .map((item) => mapRolloutEvent(item, sessionId))
            .filter((event) => event.type === "input.admitted"),
        })
      } catch (error) {
        return fail(error, reporter, "read-input-status")
      }
    },

    readLiveSession,

    async listCompletedTurns(input) {
      try {
        const request = requireRecord(
          input,
          "Turn list request must be an object.",
        )
        const sessionId = requireSessionId(request.sessionId, "sessionId")
        const { view } = request
        if (view !== "summary" && view !== "outline")
          throw invalidInput("view must be summary or outline.")
        const limit = request.limit ?? (view === "summary" ? 5 : 50)
        if (
          typeof limit !== "number" ||
          !Number.isSafeInteger(limit) ||
          limit < 1 ||
          limit > 100
        )
          throw invalidInput(
            "Turn list limit must be an integer from 1 to 100.",
          )
        const before = requireOptionalSequence(request.before, "before")
        const after = requireOptionalSequence(request.after, "after")
        const through = requireOptionalSequence(request.through, "through")
        if (
          [before, after, through].some(
            (seq) =>
              seq !== undefined && (!Number.isSafeInteger(seq) || seq < 1),
          )
        )
          throw invalidInput(
            "Turn cursors must be positive completion sequences.",
          )
        const aroundTurnId =
          request.aroundTurnId === undefined
            ? undefined
            : requireString(request.aroundTurnId, "aroundTurnId")
        if (
          [aroundTurnId, before, after].filter((value) => value !== undefined)
            .length > 1
        )
          throw invalidInput("Specify one of aroundTurnId, before or after.")
        const rolloutId =
          request.rolloutId === undefined
            ? undefined
            : requireString(request.rolloutId, "rolloutId")
        if (
          rolloutId === undefined &&
          (before !== undefined || after !== undefined || through !== undefined)
        )
          throw invalidInput("A Turn cursor must include its rolloutId.")
        const activeTurnId =
          through === undefined
            ? options.manager.getThread(sessionId)?.snapshot().activeTurnId
            : request.activeTurnId === undefined
              ? undefined
              : requireString(request.activeTurnId, "activeTurnId")
        const activeMatch =
          view === "summary" &&
          through === undefined &&
          aroundTurnId !== undefined &&
          aroundTurnId === activeTurnId
            ? await readLiveSession({ sessionId })
            : undefined
        if (activeMatch !== undefined && !activeMatch.ok) return activeMatch
        const activeTurn =
          activeMatch?.value.activeTurn?.turnId === aroundTurnId
            ? activeMatch?.value.activeTurn
            : undefined
        const cut =
          activeTurn === undefined ? through : activeMatch?.value.watermarkSeq
        const page = await options.store.readCompletedTurns?.(sessionId, {
          limit,
          view,
          ...(before === undefined ? {} : { before }),
          ...(after === undefined ? {} : { after }),
          ...(cut === undefined ? {} : { through: cut }),
          ...(activeTurnId === undefined ? {} : { activeTurnId }),
          ...(aroundTurnId === undefined || activeTurn !== undefined
            ? {}
            : { aroundTurnId }),
          ...(rolloutId === undefined ? {} : { rolloutId }),
        })
        if (page === undefined)
          throw notFound("This session or Turn is no longer available.", {
            sessionId,
          })
        const { turns, ...state } = page
        return view === "outline"
          ? ok({
              ...state,
              view,
              turns: turns.map(({ records: _records, ...turn }) => turn),
            })
          : ok({
              ...state,
              view,
              ...(activeTurn === undefined ? {} : { activeTurn }),
              turns: turns.map(({ records, ...turn }) => ({
                ...turn,
                events: (records ?? [])
                  .map((record) => mapRolloutEvent(record, sessionId))
                  .filter((event) => event.type !== "session.cursor"),
              })),
            })
      } catch (error) {
        return fail(error, reporter, "list-completed-turns")
      }
    },

    async readVisualization(input) {
      try {
        const request = requireRecord(
          input,
          "Expected a visualization request.",
        )
        const address = visualizationAddress(request)
        const document = await options.store.readVisualization(address)
        if (document === undefined)
          throw notFound("This visualization is no longer available.", {
            sessionId: address.sessionId,
          })
        return ok(document)
      } catch (error) {
        return fail(error, reporter, "read-visualization")
      }
    },

    async updateVisualization(input) {
      try {
        const request = requireRecord(input, "Expected a visualization update.")
        const address = visualizationAddress(request)
        const { revision, content } = request
        if (
          typeof revision !== "number" ||
          !Number.isSafeInteger(revision) ||
          revision < 0 ||
          revision >= Number.MAX_SAFE_INTEGER
        )
          throw invalidInput("Invalid visualization revision.")
        if (!isVisualizationContent(content) || !isJsonObject(content))
          throw invalidInput("Invalid visualization content.")
        const result = await options.store.updateVisualization({
          ...address,
          revision,
          content,
        })
        if (result === undefined)
          throw notFound("This visualization is no longer available.", {
            sessionId: address.sessionId,
          })
        return ok(result)
      } catch (error) {
        return fail(error, reporter, "update-visualization")
      }
    },

    async readDisplayActivity(input) {
      try {
        const request = requireRecord(
          input,
          "Session activity request must be an object.",
        )
        const sessionId = requireSessionId(request.sessionId, "sessionId")
        const rolloutId = requireString(request.rolloutId, "rolloutId")
        const turnId = requireString(request.turnId, "turnId")
        const before = requireOptionalSequence(request.before, "before")
        const aroundItemId =
          request.aroundItemId === undefined
            ? undefined
            : requireString(request.aroundItemId, "aroundItemId")
        if (before !== undefined && aroundItemId !== undefined)
          throw invalidInput("Specify one of aroundItemId or before.")
        const page = await options.store.readDisplayActivity(
          sessionId,
          rolloutId,
          turnId,
          aroundItemId === undefined
            ? (before ?? Number.MAX_SAFE_INTEGER)
            : { aroundItemId },
        )
        if (page === undefined)
          throw notFound("This session history is no longer available.", {
            sessionId,
          })
        return ok({
          events: page.records.map((record) =>
            mapRolloutEvent(record, sessionId),
          ),
          ...(page.nextBefore === undefined
            ? {}
            : { nextBefore: page.nextBefore }),
        })
      } catch (error) {
        return fail(error, reporter, "read-display-activity")
      }
    },
  }
  return handlers
}
