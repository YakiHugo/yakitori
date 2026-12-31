import type { StoreApi } from "zustand"
import type { ContextExcerpt } from "../../protocol/input-context.ts"
import type { InputContent, InputDraft } from "../../protocol/user-input.ts"
import { parseUserQuestions } from "../../protocol/user-interaction.ts"
import {
  type ExecutionViewState,
  executionEntries,
  reduceExecutionView,
} from "../../shared/execution-view.ts"
import { inputAttachmentOwnership } from "../input-attachment-ownership.ts"
import {
  hasInputDraft,
  joinInputDrafts,
  removeInputDraftPrefix,
  sameInputDraft,
} from "../input-draft.ts"
import {
  inputRecoveryMemory,
  UNCONFIRMED_INPUT_NOTICE,
} from "../input-recovery-memory.ts"
import {
  type QuestionDraft,
  questionAnswerMemory,
  questionAnswerText,
} from "../question-answer-memory.ts"
import type { SessionDraft, SessionStore } from "./session-state.ts"
import { executionViewKey } from "./session-stream-cache.ts"
import {
  readThreadScopeValue,
  writeThreadScopeValue,
} from "./thread-scope-store.ts"
export function createInputRecovery(
  store: StoreApi<SessionStore>,
  inFlightAdmissions: Set<string>,
  rejectedAdmissions: Set<string>,
) {
  const { getState: get, setState: set } = store
  const recoveredDrafts = new Map<
    string,
    SessionDraft & { confirmed?: readonly InputContent[] }
  >()

  const sameResolvedDraft = (left: InputDraft, right: InputDraft) =>
    sameInputDraft(
      inputAttachmentOwnership.resolveDraft(get().apiBase, left),
      inputAttachmentOwnership.resolveDraft(get().apiBase, right),
    )

  const recordPromotedContent = (
    original: InputContent,
    accepted: InputContent,
  ) => {
    if (!original.attachments.length) return
    inputAttachmentOwnership.promote(get().apiBase, original, accepted)
    set((state) => {
      const resolveDraft = (
        sessionId: string | undefined,
        draft: SessionDraft,
      ): SessionDraft => {
        const next = {
          ...draft,
          content:
            draft.content === undefined
              ? undefined
              : inputAttachmentOwnership.resolveDraft(
                  state.apiBase,
                  draft.content,
                ),
        }
        if (sessionId !== undefined) {
          const key = `${state.apiBase}\0${sessionId}`
          const recovered = recoveredDrafts.get(key)
          if (
            recovered?.content === draft.content &&
            recovered?.excerpts === draft.excerpts
          )
            recoveredDrafts.set(key, { ...recovered, ...next })
        }
        return next
      }
      return {
        promptDraft: resolveDraft(state.selection.sessionId, {
          content: state.promptDraft,
          excerpts: state.promptExcerpts,
        }).content,
        newSessionPrompt:
          state.newSessionPrompt === undefined
            ? undefined
            : inputAttachmentOwnership.resolveDraft(
                state.apiBase,
                state.newSessionPrompt,
              ),
        sessionDrafts: Object.fromEntries(
          Object.entries(state.sessionDrafts).map(([id, draft]) => [
            id,
            resolveDraft(id, draft),
          ]),
        ),
      }
    })
  }

  const reconcileRecoveredInput = (
    sessionId: string,
    content: InputContent,
  ): void => {
    set((state) => {
      const selected = state.selection.sessionId === sessionId
      const draft = selected
        ? { content: state.promptDraft, excerpts: state.promptExcerpts }
        : state.sessionDrafts[sessionId]
      if (draft?.content === undefined) return state
      const key = `${state.apiBase}\0${sessionId}`
      const recovered = recoveredDrafts.get(key)
      // Even identical text can be a later human draft. Only retire the draft
      // instance restored by recovery, including its references.
      if (
        recovered?.content !== draft.content ||
        recovered.excerpts !== draft.excerpts
      )
        return state
      let remaining = draft.content
      let excerpts = draft.excerpts
      let confirmed = [...(recovered.confirmed ?? []), content]
      for (;;) {
        const match = confirmed.find(
          (candidate) =>
            removeInputDraftPrefix(
              remaining,
              inputAttachmentOwnership.resolveDraft(state.apiBase, candidate),
            ) !== remaining,
        )
        if (match === undefined) break
        remaining = removeInputDraftPrefix(
          remaining,
          inputAttachmentOwnership.resolveDraft(state.apiBase, match),
        )
        excerpts = excerpts.filter(
          (excerpt) =>
            !(match.references ?? []).some(
              (original) => original.id === excerpt.id,
            ),
        )
        confirmed = confirmed.filter((candidate) => candidate !== match)
      }
      const next = {
        content: hasInputDraft(remaining) ? remaining : undefined,
        excerpts,
        confirmed,
      }
      recoveredDrafts.set(key, next)
      if (remaining === draft.content) return state
      return selected
        ? { promptDraft: next.content, promptExcerpts: next.excerpts }
        : { sessionDrafts: { ...state.sessionDrafts, [sessionId]: next } }
    })
  }

  const restoreUncommittedSteers = (
    sessionId: string,
    turnId?: string,
    requestIds?: ReadonlySet<string>,
  ): void => {
    set((state) => {
      const pending = state.pendingSteers[sessionId] ?? []
      const restoring = pending.filter(
        (steer) =>
          (turnId === undefined || steer.turnId === turnId) &&
          (requestIds === undefined || requestIds.has(steer.requestId)),
      )
      if (restoring.length === 0) return state
      const pendingSteers = {
        ...state.pendingSteers,
        [sessionId]: pending.filter((steer) => !restoring.includes(steer)),
      }
      inputRecoveryMemory.updateSteers(state.apiBase, sessionId, (steers) =>
        steers.map((steer) =>
          restoring.some((item) => item.requestId === steer.requestId)
            ? { ...steer, restored: true }
            : steer,
        ),
      )
      const restoredSteerRequestIds = {
        ...state.restoredSteerRequestIds,
        ...Object.fromEntries(
          restoring.map((steer) => [steer.requestId, true] as const),
        ),
      }
      const selected = state.selection.sessionId === sessionId
      if (!selected) {
        const key = executionViewKey(state.apiBase, sessionId)
        const cached = get().streamCache.executionViews.get(key)
        if (cached !== undefined)
          get().streamCache.executionViews.set(key, {
            ...cached,
            execution: restoring.reduce(
              (execution, steer) =>
                reduceExecutionView(execution, {
                  type: "input_pending_discarded",
                  requestId: steer.requestId,
                }),
              cached.execution,
            ),
          })
      }
      const draft: SessionDraft = selected
        ? {
            content: state.promptDraft,
            excerpts: state.promptExcerpts,
          }
        : (state.sessionDrafts[sessionId] ?? {
            content: undefined,
            excerpts: [],
          })
      const restored: SessionDraft = {
        content: inputAttachmentOwnership.resolveDraft(
          state.apiBase,
          joinInputDrafts([
            ...restoring.map((steer) => steer.content),
            draft.content,
          ]),
        ),
        excerpts: [
          ...restoring.flatMap((steer) =>
            (steer.content.references ?? []).filter(
              (excerpt) =>
                !draft.excerpts.some((current) => current.id === excerpt.id),
            ),
          ),
          ...draft.excerpts,
        ],
      }
      const key = `${state.apiBase}\0${sessionId}`
      const previous = recoveredDrafts.get(key)
      recoveredDrafts.set(key, {
        ...restored,
        confirmed:
          previous?.content === draft.content &&
          previous?.excerpts === draft.excerpts
            ? (previous.confirmed ?? [])
            : [],
      })
      return selected
        ? {
            message: UNCONFIRMED_INPUT_NOTICE,
            pendingSteers,
            restoredSteerRequestIds,
            promptDraft: restored.content,
            promptExcerpts: restored.excerpts,
            execution: restoring.reduce(
              (execution, steer) =>
                reduceExecutionView(execution, {
                  type: "input_pending_discarded",
                  requestId: steer.requestId,
                }),
              state.execution,
            ),
          }
        : {
            pendingSteers,
            restoredSteerRequestIds,
            sessionDrafts: { ...state.sessionDrafts, [sessionId]: restored },
          }
    })
  }

  const restoreQuestionDrafts = (
    sessionId: string,
    execution: ExecutionViewState,
  ): void => {
    const state = get()
    const threadId = state.sessionThreadIds[sessionId] ?? sessionId
    const excerpts: ContextExcerpt[] = execution.pendingQuestionIds.flatMap(
      (toolCallId) => {
        // Submitted answers retain their delivery identity in the outbox. Turning
        // them into ordinary input here could deliver the same answer twice.
        if (
          questionAnswerMemory.read(state.apiBase, sessionId, toolCallId) !==
          undefined
        )
          return []
        const entry = executionEntries(execution).find(
          (entry) => entry.kind === "tool" && entry.toolCallId === toolCallId,
        )
        if (entry?.kind !== "tool") return []
        const request = parseUserQuestions(entry.output)
        if (request === undefined) return []
        const key = `questions:${toolCallId}:answers`
        const answers = readThreadScopeValue<readonly QuestionDraft[]>(
          threadId,
          key,
          [],
        )
        writeThreadScopeValue(threadId, key, [])
        return request.questions.flatMap((question, index) => {
          const answer = questionAnswerText(answers[index] ?? "").trim()
          return answer
            ? [
                {
                  id: `question_${entry.execution.itemId}_${index}`,
                  text: question.title,
                  comment: answer,
                  source: {
                    kind: "message" as const,
                    label: "Question",
                    sessionId,
                    messageId: entry.execution.itemId,
                  },
                },
              ]
            : []
        })
      },
    )
    if (excerpts.length === 0) return
    set((current) => {
      const selected = current.selection.sessionId === sessionId
      const draft = selected
        ? { content: current.promptDraft, excerpts: current.promptExcerpts }
        : (current.sessionDrafts[sessionId] ?? {
            content: undefined,
            excerpts: [],
          })
      const restored = [
        ...draft.excerpts,
        ...excerpts.filter(
          (excerpt) =>
            !draft.excerpts.some((current) => current.id === excerpt.id),
        ),
      ]
      const key = `${current.apiBase}\0${sessionId}`
      const recovered = recoveredDrafts.get(key)
      if (
        recovered?.content === draft.content &&
        recovered?.excerpts === draft.excerpts
      )
        recoveredDrafts.set(key, { ...recovered, excerpts: restored })
      return selected
        ? { promptExcerpts: restored }
        : {
            sessionDrafts: {
              ...current.sessionDrafts,
              [sessionId]: { ...draft, excerpts: restored },
            },
          }
    })
  }

  const dismissSessionQuestions = (
    sessionId: string,
    questionIds?: readonly string[],
  ): void => {
    const state = get()
    const selected = state.selection.sessionId === sessionId
    const key = executionViewKey(state.apiBase, sessionId)
    const cached = get().streamCache.executionViews.get(key)
    const execution = selected ? state.execution : cached?.execution
    if (execution === undefined) return
    const ids = questionIds ?? execution.pendingQuestionIds
    if (ids.length === 0) return
    const threadId = state.sessionThreadIds[sessionId] ?? sessionId
    for (const id of ids)
      if (questionAnswerMemory.read(state.apiBase, sessionId, id) === undefined)
        writeThreadScopeValue(threadId, `questions:${id}:answers`, [])
    const next = reduceExecutionView(execution, {
      type: "questions_dismissed",
      questionIds: ids,
    })
    if (selected) set({ execution: next })
    else if (cached !== undefined)
      get().streamCache.executionViews.set(key, {
        ...cached,
        execution: next,
      })
  }

  const restoreUncommittedAdmission = (
    sessionId: string,
    requestId: string,
  ): void => {
    const state = get()
    const execution =
      state.selection.sessionId === sessionId
        ? state.execution
        : get().streamCache.executionViews.get(
            executionViewKey(state.apiBase, sessionId),
          )?.execution
    if (execution?.admittedRequestIds[requestId]) return
    const admission = inputRecoveryMemory.readAdmissionByRequestId(
      get().apiBase,
      sessionId,
      requestId,
    )
    if (admission === undefined) return
    if (get().selection.sessionId === sessionId)
      set({ message: UNCONFIRMED_INPUT_NOTICE })
    if (admission.restored) return
    if (inFlightAdmissions.has(requestId)) rejectedAdmissions.add(requestId)
    inputRecoveryMemory.markAdmissionRestored(admission)
    set((state) => {
      const selected = state.selection.sessionId === sessionId
      if (!selected) {
        const key = executionViewKey(state.apiBase, sessionId)
        const cached = get().streamCache.executionViews.get(key)
        if (cached !== undefined)
          get().streamCache.executionViews.set(key, {
            ...cached,
            execution: reduceExecutionView(cached.execution, {
              type: "input_pending_discarded",
              requestId,
            }),
          })
      }
      const draft: SessionDraft = selected
        ? {
            content: state.promptDraft,
            excerpts: state.promptExcerpts,
          }
        : (state.sessionDrafts[sessionId] ?? {
            content: undefined,
            excerpts: [],
          })
      const restored: SessionDraft = {
        content: inputAttachmentOwnership.resolveDraft(
          state.apiBase,
          joinInputDrafts([admission.content, draft.content]),
        ),
        excerpts: [
          ...(admission.content.references ?? []).filter(
            (excerpt) =>
              !draft.excerpts.some((current) => current.id === excerpt.id),
          ),
          ...draft.excerpts,
        ],
      }
      const key = `${state.apiBase}\0${sessionId}`
      const previous = recoveredDrafts.get(key)
      recoveredDrafts.set(key, {
        ...restored,
        confirmed:
          previous?.content === draft.content &&
          previous?.excerpts === draft.excerpts
            ? (previous.confirmed ?? [])
            : [],
      })
      return selected
        ? {
            promptDraft: restored.content,
            promptExcerpts: restored.excerpts,
            execution: reduceExecutionView(state.execution, {
              type: "input_pending_discarded",
              requestId,
            }),
          }
        : {
            sessionDrafts: { ...state.sessionDrafts, [sessionId]: restored },
          }
    })
  }

  const syncInputRecoveryNotice = (sessionId: string): void => {
    const selected = get().selection.sessionId === sessionId
    const restored = [
      ...inputRecoveryMemory.listAdmissionsForSession(get().apiBase, sessionId),
      ...inputRecoveryMemory.readSteers(get().apiBase, sessionId),
    ].filter((input) => input.restored)
    if (restored.some((input) => !input.noticeDismissed)) {
      if (selected) set({ message: UNCONFIRMED_INPUT_NOTICE })
    } else {
      if (restored.length === 0)
        recoveredDrafts.delete(`${get().apiBase}\0${sessionId}`)
      if (selected && get().message === UNCONFIRMED_INPUT_NOTICE)
        set({ message: undefined })
    }
  }
  return {
    dismissSessionQuestions,
    reconcileRecoveredInput,
    recordPromotedContent,
    recoveredDrafts,
    restoreQuestionDrafts,
    restoreUncommittedAdmission,
    restoreUncommittedSteers,
    sameResolvedDraft,
    syncInputRecoveryNotice,
  }
}
