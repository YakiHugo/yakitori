import type { ModelSelection } from "../../protocol/events.ts"
import { executionEntries } from "../../shared/execution-view.ts"
import {
  inputRecoveryMemory,
  UNCONFIRMED_INPUT_NOTICE,
} from "../input-recovery-memory.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { questionAnswerMemory } from "../question-answer-memory.ts"
import type { SessionContext } from "./session-context.ts"
import type { SessionStoreActions } from "./session-state.ts"
import { setClientState } from "./client-state-store.ts"
import { executionViewKey } from "./session-stream-cache.ts"
export function createSessionComposerActions(
  context: SessionContext,
): Pick<
  SessionStoreActions,
  | "dismissQuestions"
  | "restoreQuestionDraft"
  | "dismissInputRecoveryNotice"
  | "dismissMessage"
  | "setPromptDraft"
  | "addPromptExcerpt"
  | "removePromptExcerpt"
  | "updatePromptExcerpt"
  | "setModelSelection"
> {
  const {
    dismissSessionQuestions,
    get,
    providersStore,
    restoreQuestionDrafts,
    runTask,
    set,
  } = context
  return {
    dismissQuestions: (toolCallId) => {
      const state = get()
      const sessionId = state.selection.sessionId
      if (
        sessionId === undefined ||
        questionAnswerMemory.read(state.apiBase, sessionId, toolCallId) !==
          undefined
      )
        return
      dismissSessionQuestions(sessionId, [toolCallId])
    },

    restoreQuestionDraft: (sessionId, toolCallId) => {
      const state = get()
      const execution =
        state.selection.sessionId === sessionId
          ? state.execution
          : get().streamCache.executionViews.get(
              executionViewKey(state.apiBase, sessionId),
            )?.execution
      if (
        execution === undefined ||
        execution.pendingQuestionIds.includes(toolCallId) ||
        executionEntries(execution).some(
          (entry) =>
            entry.kind === "user_input" && entry.questionId === toolCallId,
        )
      )
        return
      restoreQuestionDrafts(sessionId, {
        ...execution,
        pendingQuestionIds: [toolCallId],
      })
    },

    dismissInputRecoveryNotice: () => {
      const sessionId = get().selection.sessionId
      if (sessionId === undefined) return
      // Dismiss only the reminder, never the unresolved request or its draft.
      // A late durable acknowledgement must still reconcile the original ID.
      inputRecoveryMemory.dismissNotices(get().apiBase, sessionId)
      if (get().message === UNCONFIRMED_INPUT_NOTICE)
        set({ message: undefined, messageKind: undefined })
    },

    dismissMessage: () => {
      if (get().message === UNCONFIRMED_INPUT_NOTICE) {
        get().dismissInputRecoveryNotice()
        return
      }
      set({ message: undefined, messageKind: undefined })
    },

    setPromptDraft: (parts) => {
      set({ promptDraft: parts })
    },

    addPromptExcerpt: (excerpt) => {
      set((state) => ({
        promptExcerpts: [
          ...state.promptExcerpts,
          { ...excerpt, source: { ...excerpt.source } },
        ],
        composerFocusRevision: state.composerFocusRevision + 1,
      }))
    },

    removePromptExcerpt: (id) => {
      set((state) => ({
        promptExcerpts: state.promptExcerpts.filter(
          (excerpt) => excerpt.id !== id,
        ),
      }))
    },

    updatePromptExcerpt: (excerpt) => {
      set((state) => ({
        promptExcerpts: state.promptExcerpts.map((current) =>
          current.id === excerpt.id
            ? { ...excerpt, source: { ...excerpt.source } }
            : current,
        ),
      }))
    },

    setModelSelection: (sessionId, selection) => {
      if (sessionId === undefined) {
        if (sameModelSelection(get().draftModelSelection, selection)) return
        set({ draftModelSelection: selection })
      } else {
        if (sameModelSelection(get().modelSelections[sessionId], selection)) {
          if (get().restoringModelSelectionFor === sessionId)
            set({ restoringModelSelectionFor: undefined })
          return
        }
        const modelSelections = { ...get().modelSelections }
        if (selection === undefined) delete modelSelections[sessionId]
        else modelSelections[sessionId] = selection
        set({
          modelSelections,
          ...(get().restoringModelSelectionFor === sessionId
            ? { restoringModelSelectionFor: undefined }
            : {}),
        })
        persistModelSelections(modelSelections)
      }
      const apiBase = get().apiBase
      if (selection === undefined) return
      const isCurrent = () =>
        apiBase === get().apiBase &&
        sameModelSelection(
          sessionId === undefined
            ? get().draftModelSelection
            : get().modelSelections[sessionId],
          selection,
        )
      void runTask(async () => {
        const response = await getAppRpcClient(apiBase).request(
          "userPreference/write",
          selection,
        )
        if (!isCurrent()) return
        providersStore.setState({
          userPreference: response.userPreference,
        })
      }, isCurrent)
    },
  }
}
function sameModelSelection(
  left: ModelSelection | undefined,
  right: ModelSelection | undefined,
): boolean {
  return (
    left?.provider === right?.provider &&
    left?.model === right?.model &&
    left?.effort === right?.effort &&
    left?.speed === right?.speed
  )
}

export function persistModelSelections(
  modelSelections: Readonly<Record<string, ModelSelection>>,
): void {
  setClientState("modelSelections", JSON.stringify(modelSelections))
}
