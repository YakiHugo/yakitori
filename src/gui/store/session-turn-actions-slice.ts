import { COMPACT_DIRECTIVE } from "../../protocol/directives.ts"
import type { ModelSelection } from "../../protocol/events.ts"
import { createRequestId } from "../../protocol/request-id.ts"
import type { RpcMethodResponses } from "../../protocol/rpc-methods.ts"
import type { InputContent } from "../../protocol/user-input.ts"
import { inputContent, inputContentText } from "../../protocol/user-input.ts"
import { reduceExecutionView } from "../execution-view.ts"
import { translate } from "../i18n/use-translation.ts"
import { trimInputDraft } from "../input-draft.ts"
import {
  inputRecoveryMemory,
  type PendingAdmission,
  type StoredSteer,
  UNCONFIRMED_INPUT_NOTICE,
} from "../input-recovery-memory.ts"
import { rememberGoalReviewer } from "../lib/goal-reviewer.ts"
import { ApiRequestError, getAppRpcClient } from "../lib/rpc-client.ts"
import {
  consumeVisualizationSelection,
  isCurrentVisualizationSelection,
  selectionReferences,
} from "../visualization-selection.ts"
import type { SessionContext } from "./session-context.ts"
import {
  errorMessage,
  firstInputDraftSessionId,
  resolveEffectiveModel,
  selectCurrentThreadId,
  type SessionStoreActions,
} from "./session-state.ts"
import {
  executionViewKey,
  type SessionSelection,
} from "./session-stream-cache.ts"
import type { createSessionStream } from "./session-stream-slice.ts"
export function createSessionTurnActions(
  context: SessionContext,
  connectEvents: ReturnType<typeof createSessionStream>["connectEvents"],
): Pick<
  SessionStoreActions,
  | "admitInput"
  | "resumeTurn"
  | "cancelTurn"
  | "refreshQueuedInputs"
  | "updateQueuedInput"
  | "reorderQueuedInputs"
  | "startQueuedInput"
  | "cancelQueuedInput"
  | "resolvePermission"
  | "setGoal"
  | "clearGoal"
> {
  const {
    admissionLockOwners,
    admissionRequests,
    applyGoal,
    authoritativeTurnRevisions,
    authoritativeTurns,
    confirmAdmissionRequest,
    currentSelection,
    dismissSessionQuestions,
    get,
    goalSnapshots,
    historyRevision,
    inFlightAdmissions,
    isCurrentHistory,
    isCurrentSelection,
    pendingCancellations,
    pendingCreateIntents,
    projectQueuedInputs,
    providersStore,
    queueReads,
    reconcileRecoveredInput,
    recordPromotedContent,
    rejectedAdmissions,
    releaseUnsentSession,
    restoreUncommittedAdmission,
    restoreUncommittedSteers,
    runTask,
    sameResolvedDraft,
    set,
    sidebarStore,
    store,
    syncInputRecoveryNotice,
  } = context

  // The server broadcasts a queue change before acknowledging the write.
  // Reuse that read, even if it already finished, without suppressing changes
  // from automatic dispatch or another window.
  function refreshAfterQueueWrite(
    selection: SessionSelection,
    previous: Promise<void> | undefined,
  ): Promise<void> | undefined {
    if (!isCurrentSelection(selection)) return
    return queueReads.notification === previous
      ? get().refreshQueuedInputs()
      : queueReads.notification
  }

  function applyQueue(
    selection: SessionSelection,
    items: RpcMethodResponses["session/queue/list"]["items"],
    revision: number,
  ): void {
    projectQueuedInputs(items, revision)
    for (const item of items) {
      confirmAdmissionRequest(item.input.submissionId)
      const admission = inputRecoveryMemory.readAdmissionByRequestId(
        selection.apiBase,
        selection.sessionId,
        item.input.submissionId,
      )
      if (admission === undefined) continue
      recordPromotedContent(admission.content, item.input.content)
      if (admission.restored)
        reconcileRecoveredInput(selection.sessionId, admission.content)
      inputRecoveryMemory.acknowledgeAdmission(admission)
    }
    syncInputRecoveryNotice(selection.sessionId)
  }

  return {
    admitInput: async (parts, mode = "auto", visualization) => {
      if (
        visualization &&
        !isCurrentVisualizationSelection(
          {
            threadId: selectCurrentThreadId(get()),
            apiBase: get().apiBase,
            sessionId: get().selection.sessionId,
            rolloutId: get().selectedSession?.rolloutId,
          },
          visualization,
        )
      )
        return
      const excerpts = get().promptExcerpts
      const submittedDraft = get().promptDraft
      const clearsSubmittedDraft =
        submittedDraft !== undefined &&
        sameResolvedDraft(trimInputDraft(submittedDraft), parts)
      const queueAdmission =
        mode === "queue" && get().execution.activeTurnId !== undefined
      const content: InputContent = inputContent(
        parts,
        selectionReferences(excerpts, visualization),
      )
      const text = inputContentText(content)
      if (text === COMPACT_DIRECTIVE && excerpts.length > 0) return
      let queuedModelSelection: ModelSelection | undefined
      let queuedForCreation = false
      let firstInputAdmission: PendingAdmission | undefined
      if (get().selection.sessionId === undefined) {
        if (text === COMPACT_DIRECTIVE) return
        const revision = get().sessionSelectionIntentRevision
        if (pendingCreateIntents.has(revision)) return
        // createSession advances the selection intent synchronously. Track
        // that intent so the composer stays pending until creation settles.
        const queuedKey = `queue-first-input:${revision + 1}`
        if (get().inFlightActions.has(queuedKey)) return
        queuedForCreation = true
        const state = get()
        queuedModelSelection = resolveEffectiveModel({
          sessionCurrent: state.draftModelSelection,
          userPreference: providersStore.getState().userPreference,
          defaultProvider: providersStore.getState().defaultProvider,
          defaultModel: providersStore.getState().defaultModel,
        })
        set((current) => ({
          inFlightActions: new Set(current.inFlightActions).add(queuedKey),
        }))
        // Drafts stay local until the first send; creation preserves their
        // workspace identity and staged input for admission.
        let sessionId: string | undefined
        try {
          firstInputAdmission = inputRecoveryMemory.reserveAdmission({
            apiBase: state.apiBase,
            sessionId: firstInputDraftSessionId,
            ...(state.recoveredAdmission === undefined
              ? {}
              : { supersedesRequestId: state.recoveredAdmission.requestId }),
            content,
            ...(queuedModelSelection === undefined
              ? {}
              : { modelSelection: queuedModelSelection }),
          })
          if (state.recoveredAdmission?.sessionId === firstInputDraftSessionId)
            inputRecoveryMemory.acknowledgeAdmission(state.recoveredAdmission)
          sessionId = await get().createSession()
        } finally {
          set((current) => {
            const inFlightActions = new Set(current.inFlightActions)
            inFlightActions.delete(queuedKey)
            return { inFlightActions }
          })
        }
        if (sessionId === undefined || get().selection.sessionId !== sessionId)
          return
      }
      const selection = currentSelection()
      if (
        !selection ||
        get().restoringModelSelectionFor === selection.sessionId ||
        get().inFlightActions.has(`revert:${selection.sessionId}`)
      )
        return
      const key = `admit:${selection.sessionId}`
      if (get().inFlightActions.has(key)) return
      const questionsAtSubmission = get().execution.pendingQuestionIds
      const lockOwner = Symbol(key)
      admissionLockOwners.set(key, lockOwner)
      const release = () => {
        if (admissionLockOwners.get(key) !== lockOwner) return
        admissionLockOwners.delete(key)
        set((state) => {
          const inFlightActions = new Set(state.inFlightActions)
          inFlightActions.delete(key)
          return { inFlightActions }
        })
      }
      set((state) => ({
        inFlightActions: new Set(state.inFlightActions).add(key),
      }))

      if (!isCurrentHistory(selection)) {
        release()
        return
      }
      // The compact directive takes a dedicated lane: no input recovery,
      // no model selection — the server admits it as a runtime-role Input.
      // A per-invocation requestId keeps a retried call from admitting a
      // duplicate compact directive.
      if (text === COMPACT_DIRECTIVE) {
        await runTask(
          async () => {
            const requestId = createRequestId()
            const response = await getAppRpcClient(get().apiBase).request(
              "session/compact",
              {
                sessionId: selection.sessionId,
                requestId,
              },
            )
            if (response.requestId !== requestId) {
              throw new Error("Compact response did not match the request.")
            }
            if (!isCurrentSelection(selection)) return
            if (clearsSubmittedDraft && get().promptDraft === submittedDraft) {
              set({ promptDraft: undefined })
            }
          },
          () => isCurrentSelection(selection),
          true,
          false,
        )
        release()
        return
      }

      await runTask(
        async () => {
          const state = get()
          const observedActiveTurnId = state.execution.activeTurnId
          const modelSelection = resolveEffectiveModel({
            sessionCurrent: state.modelSelections[selection.sessionId],
            userPreference: providersStore.getState().userPreference,
            defaultProvider: providersStore.getState().defaultProvider,
            defaultModel: providersStore.getState().defaultModel,
          })
          const admittedModelSelection = queuedForCreation
            ? queuedModelSelection
            : modelSelection
          const pendingAdmission = inputRecoveryMemory.reserveAdmission({
            apiBase: get().apiBase,
            sessionId: selection.sessionId,
            content,
            ...(admittedModelSelection === undefined
              ? {}
              : { modelSelection: admittedModelSelection }),
            ...(firstInputAdmission === undefined
              ? {}
              : {
                  supersedesRequestId:
                    firstInputAdmission.supersedesRequestId ??
                    firstInputAdmission.requestId,
                }),
          })
          inFlightAdmissions.add(pendingAdmission.requestId)
          const request = { confirmed: false, release }
          const authoritativeRevision = authoritativeTurnRevisions.get(
            selection.sessionId,
          )
          admissionRequests.set(pendingAdmission.requestId, request)
          try {
            if (firstInputAdmission !== undefined) {
              inputRecoveryMemory.acknowledgeAdmission(firstInputAdmission)
            }
            // Recovery owns this snapshot before editor cleanup can release
            // its staged files. A later identical draft is a separate input.
            if (visualization) consumeVisualizationSelection(visualization)
            set((current) => ({
              recoveredAdmission: undefined,
              promptDraft:
                clearsSubmittedDraft && current.promptDraft === submittedDraft
                  ? undefined
                  : current.promptDraft,
              promptExcerpts: current.promptExcerpts.filter(
                (excerpt) => !excerpts.includes(excerpt),
              ),
              ...(!queueAdmission
                ? {
                    execution: reduceExecutionView(current.execution, {
                      type: "input_pending",
                      requestId: pendingAdmission.requestId,
                      content: pendingAdmission.content,
                      at: new Date().toISOString(),
                    }),
                  }
                : {}),
            }))
            const notification = queueReads.notification
            let response: RpcMethodResponses["session/input"]
            try {
              // Every explicit send is a new input; old IDs remain for history checks.
              response = await getAppRpcClient(selection.apiBase).request(
                queueAdmission ? "session/input/queue" : "session/input",
                {
                  sessionId: selection.sessionId,
                  requestId: pendingAdmission.requestId,
                  content: pendingAdmission.content,
                  ...(pendingAdmission.modelSelection === undefined
                    ? {}
                    : { modelSelection: pendingAdmission.modelSelection }),
                },
              )
              if (response.requestId !== pendingAdmission.requestId) {
                throw new Error("Admission response did not match the request.")
              }
            } catch (error) {
              // The rollout event can arrive before the RPC fails and before
              // navigation. It remains authoritative after the view changes.
              if (request.confirmed) return
              if (!isCurrentHistory(selection)) return
              restoreUncommittedAdmission(
                selection.sessionId,
                pendingAdmission.requestId,
              )
              if (
                !(error instanceof ApiRequestError) ||
                (!error.overloaded &&
                  (error.code === undefined || error.code === "internal_error"))
              ) {
                if (isCurrentSelection(selection))
                  set({ message: UNCONFIRMED_INPUT_NOTICE })
                return
              }
              inputRecoveryMemory.acknowledgeAdmission(pendingAdmission)
              rejectedAdmissions.delete(pendingAdmission.requestId)
              syncInputRecoveryNotice(selection.sessionId)
              if (error.overloaded)
                throw new Error(
                  translate("The server is busy. Try again in a moment."),
                )
              throw error
            }
            if (!isCurrentHistory(selection)) return
            dismissSessionQuestions(selection.sessionId, questionsAtSubmission)
            recordPromotedContent(pendingAdmission.content, response.content)
            releaseUnsentSession(selection.sessionId)
            if (request.confirmed) return
            if ("inputId" in response) {
              // A direct start still waits for input.admitted. The explicit
              // queue response acknowledges its durable queue write.
              if (queueAdmission)
                inputRecoveryMemory.acknowledgeAdmission(pendingAdmission)
              if (rejectedAdmissions.delete(pendingAdmission.requestId)) return
            } else {
              // The server chose steering and supplies the authoritative Turn.
              // Keep the existing steering recovery lifecycle from here on.
              const admission = inputRecoveryMemory.readAdmissionByRequestId(
                selection.apiBase,
                selection.sessionId,
                pendingAdmission.requestId,
              )
              const steer: StoredSteer = {
                requestId: pendingAdmission.requestId,
                turnId: response.turnId,
                content: response.content,
                restored: admission?.restored ?? false,
                ...(admission?.noticeDismissed === undefined
                  ? {}
                  : { noticeDismissed: admission.noticeDismissed }),
              }
              inputRecoveryMemory.reserveSteer(
                selection.apiBase,
                selection.sessionId,
                steer,
              )
              inputRecoveryMemory.acknowledgeAdmission(pendingAdmission)
              rejectedAdmissions.delete(pendingAdmission.requestId)
              set((current) => ({
                pendingSteers: {
                  ...current.pendingSteers,
                  [selection.sessionId]: [
                    ...(current.pendingSteers[selection.sessionId] ?? []),
                    ...(!steer.restored ? [steer] : []),
                  ],
                },
                ...(steer.restored
                  ? {
                      restoredSteerRequestIds: {
                        ...current.restoredSteerRequestIds,
                        [steer.requestId]: true,
                      },
                    }
                  : {}),
              }))
              const execution =
                get().selection.sessionId === selection.sessionId
                  ? get().execution
                  : get().streamCache.executionViews.get(
                      executionViewKey(selection.apiBase, selection.sessionId),
                    )?.execution
              // Evidence about the preceding Turn cannot reject a new Turn
              // selected by the server. A matching live Turn stays consumed.
              if (
                execution?.activeTurnId !== response.turnId &&
                (execution?.turnTimings[response.turnId]?.completedAt !==
                  undefined ||
                  (response.turnId === observedActiveTurnId &&
                    authoritativeTurns.has(selection.sessionId) &&
                    authoritativeTurnRevisions.get(selection.sessionId) !==
                      authoritativeRevision &&
                    authoritativeTurns.get(selection.sessionId) !==
                      response.turnId))
              )
                restoreUncommittedSteers(selection.sessionId, response.turnId)
            }
            if (!isCurrentSelection(selection)) return
            if (queueAdmission)
              void refreshAfterQueueWrite(selection, notification)
            void sidebarStore.getState().refreshSidebar()
          } finally {
            inFlightAdmissions.delete(pendingAdmission.requestId)
            rejectedAdmissions.delete(pendingAdmission.requestId)
            admissionRequests.delete(pendingAdmission.requestId)
            release()
          }
        },
        () => isCurrentSelection(selection),
        true,
        false,
      )
      release()
    },

    resumeTurn: async (turnId, modelSelection) => {
      const selection = currentSelection()
      if (!selection) return
      const key = `resume:${selection.sessionId}`
      if (get().inFlightActions.has(key)) return
      set((state) => ({
        inFlightActions: new Set(state.inFlightActions).add(key),
      }))
      await runTask(
        async () => {
          await getAppRpcClient(get().apiBase).request("session/turn/resume", {
            sessionId: selection.sessionId,
            requestId: createRequestId(),
            expectedTurnId: turnId,
            ...(modelSelection === undefined ? {} : { modelSelection }),
          })
        },
        () => isCurrentSelection(selection),
      )
      set((state) => {
        if (!isCurrentHistory(selection)) return state
        const inFlightActions = new Set(state.inFlightActions)
        inFlightActions.delete(key)
        return { inFlightActions }
      })
    },

    cancelTurn: async (turnId) => {
      const selection = currentSelection()
      if (
        !selection ||
        (get().execution.activeTurnId !== turnId &&
          (get().execution.activeTurnId !== undefined ||
            get().execution.turnTimings[turnId]?.outcome !== undefined))
      )
        return
      const key = `cancel:${turnId}`
      if (get().inFlightActions.has(key)) return
      set((state) => ({
        inFlightActions: new Set(state.inFlightActions).add(key),
      }))
      // Acknowledgement only means the interrupt was requested. Keep the
      // addressed turn disabled until observation moves on, or the RPC fails.
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        unsubscribe()
        pendingCancellations.delete(turnId)
        set((state) => {
          const inFlightActions = new Set(state.inFlightActions)
          inFlightActions.delete(key)
          return { inFlightActions }
        })
      }
      const unsubscribe = store.subscribe((state) => {
        if (
          !isCurrentSelection(selection) ||
          state.execution.turnTimings[turnId]?.completedAt !== undefined ||
          (state.execution.activeTurnId !== undefined &&
            state.execution.activeTurnId !== turnId)
        )
          finish()
      })
      // Losing the stream hides active execution but is not terminal evidence.
      // An idle authoritative replay also releases this pending interruption.
      pendingCancellations.set(turnId, {
        sessionId: selection.sessionId,
        finish,
      })
      const acknowledged = await runTask(
        async () => {
          try {
            await getAppRpcClient(get().apiBase).request(
              "session/turn/cancel",
              {
                sessionId: selection.sessionId,
                turnId,
                reason: "user_cancel",
              },
            )
          } catch (error) {
            if (
              error instanceof ApiRequestError &&
              error.code === "not_found" &&
              isCurrentSelection(selection) &&
              !settled
            ) {
              connectEvents(selection, get().execution.lastSeq)
            }
            throw error
          }
        },
        () => isCurrentSelection(selection) && !settled,
      )
      if (!acknowledged) finish()
    },

    refreshQueuedInputs: async () => {
      const selection = currentSelection()
      if (!selection) return
      const revision = ++queueReads.revision
      try {
        const { items } = await getAppRpcClient(get().apiBase).request(
          "session/queue/list",
          { sessionId: selection.sessionId },
        )
        if (!isCurrentSelection(selection) || revision !== queueReads.revision)
          return
        applyQueue(selection, items, revision)
      } catch (error) {
        if (
          isCurrentSelection(selection) &&
          revision === queueReads.revision &&
          get().message !== UNCONFIRMED_INPUT_NOTICE
        )
          set({
            message: errorMessage(error, "Could not load queued inputs."),
          })
      }
    },

    updateQueuedInput: async (inputId, parts) => {
      const selection = currentSelection()
      if (!selection) return false
      const item = get().queuedItems.find((entry) => entry.id === inputId)
      if (item === undefined) return false
      const requestId = createRequestId()
      return runTask(
        async () => {
          const notification = queueReads.notification
          await getAppRpcClient(get().apiBase).request("session/queue/update", {
            sessionId: selection.sessionId,
            inputId,
            requestId,
            content: inputContent(parts, item.input.content.references),
            ...(item.input.modelSelection === undefined
              ? {}
              : { modelSelection: item.input.modelSelection }),
          })
          await refreshAfterQueueWrite(selection, notification)
        },
        () => isCurrentSelection(selection),
      )
    },

    reorderQueuedInputs: async (inputIds) => {
      const selection = currentSelection()
      if (!selection) return
      const pendingRead = queueReads.applied < queueReads.revision
      const revision = ++queueReads.revision
      const completed = await runTask(
        async () => {
          const { items } = await getAppRpcClient(selection.apiBase).request(
            "session/queue/reorder",
            {
              sessionId: selection.sessionId,
              inputIds,
            },
          )
          // A notification read may already be in flight. Use this result
          // immediately unless a newer snapshot has actually been applied.
          if (isCurrentSelection(selection) && queueReads.applied < revision)
            applyQueue(selection, items, revision)
        },
        () => isCurrentSelection(selection),
      )
      if (
        !completed &&
        pendingRead &&
        revision === queueReads.revision &&
        isCurrentSelection(selection)
      )
        await get().refreshQueuedInputs()
    },

    startQueuedInput: async (inputId) => {
      const selection = currentSelection()
      if (!selection) return
      await runTask(
        async () => {
          const notification = queueReads.notification
          await getAppRpcClient(get().apiBase).request("session/queue/start", {
            sessionId: selection.sessionId,
            inputId,
          })
          await refreshAfterQueueWrite(selection, notification)
        },
        () => isCurrentSelection(selection),
      )
    },

    cancelQueuedInput: async (inputId) => {
      const selection = currentSelection()
      if (!selection) return
      const key = `cancel-input:${inputId}`
      if (get().inFlightActions.has(key)) return
      set((state) => ({
        inFlightActions: new Set(state.inFlightActions).add(key),
      }))
      await runTask(
        async () => {
          try {
            const notification = queueReads.notification
            await getAppRpcClient(get().apiBase).request(
              "session/input/cancel",
              {
                sessionId: selection.sessionId,
                inputId,
                reason: "user_cancel",
              },
            )
            await refreshAfterQueueWrite(selection, notification)
          } catch (error) {
            if (
              !(error instanceof ApiRequestError && error.code === "conflict")
            ) {
              throw error
            }
          }
        },
        () => isCurrentSelection(selection),
      )
      set((state) => {
        const inFlightActions = new Set(state.inFlightActions)
        inFlightActions.delete(key)
        return { inFlightActions }
      })
    },

    // The answer channel correlates by permissionRequestId alone; the turnId
    // stays in the signature because the approval UI addresses a Turn.
    resolvePermission: async (_turnId, permissionRequestId, behavior) => {
      const selection = currentSelection()
      if (!selection) return
      const key = `permission:${permissionRequestId}`
      if (get().inFlightActions.has(key)) return
      set((state) => ({
        inFlightActions: new Set(state.inFlightActions).add(key),
        execution: reduceExecutionView(state.execution, {
          type: "permission_resolving",
          permissionRequestId,
          behavior,
        }),
      }))
      const completed = await runTask(
        async () => {
          // Answering the server→client request replaces the old resolve
          // POST; the confirmation still arrives through the event stream.
          getAppRpcClient(get().apiBase).answerPermission(permissionRequestId, {
            behavior,
            reason: {
              kind: behavior === "allow" ? "user_allowed" : "user_denied",
            },
          })
        },
        () => isCurrentSelection(selection),
      )
      set((state) => {
        const inFlightActions = new Set(state.inFlightActions)
        inFlightActions.delete(key)
        return {
          inFlightActions,
          ...(!completed &&
          state.sessionSelectionIntentRevision === selection.revision &&
          state.selection.sessionId === selection.sessionId
            ? {
                execution: reduceExecutionView(state.execution, {
                  type: "permission_retry",
                  permissionRequestId,
                  behavior,
                }),
              }
            : {}),
        }
      })
    },

    setGoal: async (input) => {
      const apiBase = get().apiBase
      const historyAtRequest = historyRevision(apiBase, input.sessionId)
      const isCurrent = () =>
        get().apiBase === apiBase &&
        historyRevision(apiBase, input.sessionId) === historyAtRequest
      const goalAtRequest = goalSnapshots.get(input.sessionId)
      const key = `goal:${input.sessionId}`
      if (get().inFlightActions.has(key)) return false
      set((state) => ({
        inFlightActions: new Set(state.inFlightActions).add(key),
      }))
      const completed = await runTask(
        async () => {
          const response = await getAppRpcClient(apiBase).request(
            "goal/set",
            input,
          )
          if (!isCurrent()) return
          const latest = goalSnapshots.get(input.sessionId)
          // The goal/changed notification for this save may arrive first.
          if (
            input.objective !== undefined &&
            (latest === goalAtRequest ||
              (latest?.goal?.id === response.goal.id &&
                latest.goal.objective === response.goal.objective))
          )
            rememberGoalReviewer(
              apiBase,
              response.goal.reviewer ?? { kind: "self" },
            )
          if (latest !== goalAtRequest) return
          goalSnapshots.set(input.sessionId, { goal: response.goal })
          applyGoal(input.sessionId, response.goal)
        },
        isCurrent,
        false,
        false,
      )
      set((state) => {
        const inFlightActions = new Set(state.inFlightActions)
        inFlightActions.delete(key)
        return { inFlightActions }
      })
      return completed
    },

    clearGoal: async (sessionId) => {
      const apiBase = get().apiBase
      const historyAtRequest = historyRevision(apiBase, sessionId)
      const isCurrent = () =>
        get().apiBase === apiBase &&
        historyRevision(apiBase, sessionId) === historyAtRequest
      const goalAtRequest = goalSnapshots.get(sessionId)
      const key = `goal:${sessionId}`
      if (get().inFlightActions.has(key)) return false
      set((state) => ({
        inFlightActions: new Set(state.inFlightActions).add(key),
      }))
      const completed = await runTask(
        async () => {
          const response = await getAppRpcClient(apiBase).request(
            "goal/clear",
            { sessionId },
          )
          if (!isCurrent() || goalSnapshots.get(sessionId) !== goalAtRequest)
            return
          goalSnapshots.set(sessionId, { goal: response.goal })
          applyGoal(sessionId, response.goal)
        },
        isCurrent,
        false,
        false,
      )
      set((state) => {
        const inFlightActions = new Set(state.inFlightActions)
        inFlightActions.delete(key)
        return { inFlightActions }
      })
      return completed
    },
  }
}
