import type { StoreApi } from "zustand"
import type { ApiSessionSummary } from "../../protocol/application.ts"
import type { ThreadGoal } from "../../protocol/goal.ts"
import type { QueuedInput } from "../../protocol/input-queue.ts"
import { inputContentText } from "../../protocol/user-input.ts"
import {
  inputRecoveryMemory,
  UNCONFIRMED_INPUT_NOTICE,
} from "../input-recovery-memory.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import type { createProvidersStore } from "./providers-store.ts"
import { createInputRecovery } from "./session-input-recovery.ts"
import { errorMessage, type SessionStore } from "./session-state.ts"
import {
  executionViewKey,
  type SessionSelection,
} from "./session-stream-cache.ts"
import {
  createSidebarRevisions,
  createSidebarStore,
  projectGoal,
  withSidebarPresentation,
} from "./sidebar-store.ts"
import {
  readThreadScopeValue,
  removeThreadScope,
  writeThreadScopeValue,
} from "./thread-scope-store.ts"
export function createSessionContext(
  store: StoreApi<SessionStore>,
  providersStore: ReturnType<typeof createProvidersStore>,
  preloadRunningSession: (sessionId: string) => void,
) {
  const { getState: get, setState: set } = store
  const revisions = createSidebarRevisions()
  const {
    sessionListRevisions,
    goalSnapshots,
    summarySnapshots,
    summaryReadRevisions,
    unpublishedSessionIds,
  } = revisions
  let activeTaskCount = 0
  const pendingCreateIntents = new Set<number>()
  const inFlightAdmissions = new Set<string>()
  const rejectedAdmissions = new Set<string>()
  const admissionRequests = new Map<
    string,
    { confirmed: boolean; release(): void }
  >()
  const confirmAdmissionRequest = (requestId: string): void => {
    const request = admissionRequests.get(requestId)
    if (request === undefined) return
    request.confirmed = true
    request.release()
  }
  const admissionLockOwners = new Map<string, symbol>()
  // Set only after a complete replay or a durable terminal event. A live
  // snapshot alone may still have subsequent history to deliver.
  const authoritativeTurns = new Map<string, string | undefined>()
  const authoritativeTurnRevisions = new Map<string, number>()
  const pendingCancellations = new Map<
    string,
    { sessionId: string; finish(): void }
  >()
  const queueReads: {
    revision: number
    applied: number
    notification?: Promise<void>
    latest?: Promise<void>
  } = { revision: 0, applied: 0 }
  const recovery = createInputRecovery(
    store,
    inFlightAdmissions,
    rejectedAdmissions,
  )
  const { recoveredDrafts } = recovery
  const historyRevisions = new Map<string, number>()
  const recoveryRollouts = new Map<string, string | undefined>()
  const pendingHistoryResets = new Set<string>()
  const historyRevision = (apiBase: string, sessionId: string): number =>
    historyRevisions.get(executionViewKey(apiBase, sessionId)) ?? 0
  const runTask = async (
    task: () => Promise<void>,
    isCurrent: () => boolean = () => true,
    clearMessage = true,
    tracksBusy = true,
    options: Readonly<{ preserveInputRecoveryNotice?: boolean }> = {},
  ): Promise<boolean> => {
    if (tracksBusy) {
      activeTaskCount += 1
      set({ busy: true })
    }
    if (
      clearMessage &&
      isCurrent() &&
      !(
        options.preserveInputRecoveryNotice &&
        get().message === UNCONFIRMED_INPUT_NOTICE
      )
    )
      set({ message: undefined, messageKind: undefined })
    try {
      await task()
      return true
    } catch (error) {
      if (
        isCurrent() &&
        !(
          options.preserveInputRecoveryNotice &&
          get().message === UNCONFIRMED_INPUT_NOTICE
        )
      )
        set({
          message: errorMessage(error, "Request failed."),
          messageKind: "error",
        })
      return false
    } finally {
      if (tracksBusy) {
        activeTaskCount -= 1
        set({ busy: activeTaskCount > 0 })
      }
    }
  }
  const applyGoal = (sessionId: string, goal: ThreadGoal | null) => {
    const next = projectGoal(
      { ...sidebarStore.getState(), selectedSession: get().selectedSession },
      sessionId,
      goal,
    )
    sidebarStore.setState({ sessionsByProject: next.sessionsByProject })
    set({ selectedSession: next.selectedSession })
  }
  const activateSession = (sessionId: string): SessionSelection => {
    queueReads.revision += 1
    const threadId = get().sessionThreadIds[sessionId] ?? sessionId
    set({ selection: { sessionId }, threadId, queuedItems: [] })
    return {
      revision: get().sessionSelectionIntentRevision,
      sessionId,
      apiBase: get().apiBase,
      historyRevision: historyRevision(get().apiBase, sessionId),
    }
  }

  const currentSelection = (): SessionSelection | undefined => {
    const sessionId = get().selection.sessionId
    if (sessionId === undefined) return
    return {
      revision: get().sessionSelectionIntentRevision,
      sessionId,
      apiBase: get().apiBase,
      historyRevision: historyRevision(get().apiBase, sessionId),
    }
  }

  const isCurrentHistory = (selection: SessionSelection): boolean =>
    get().apiBase === selection.apiBase &&
    historyRevision(selection.apiBase, selection.sessionId) ===
      selection.historyRevision

  const isCurrentSelection = (selection: SessionSelection): boolean =>
    isCurrentHistory(selection) &&
    get().sessionSelectionIntentRevision === selection.revision &&
    get().selection.sessionId === selection.sessionId

  const applyQueue = (
    selection: SessionSelection,
    items: readonly QueuedInput[],
    revision: number,
  ): void => {
    queueReads.applied = revision
    const pendingInputs = items.map((item) => ({
      id: item.id,
      text: inputContentText(item.input.content),
      admittedAt: item.createdAt,
    }))
    set((state) => ({
      queuedItems: items,
      execution: {
        ...state.execution,
        queuedInputs: Object.fromEntries(
          pendingInputs.map((item) => [item.id, item]),
        ),
      },
    }))
    for (const item of items) {
      confirmAdmissionRequest(item.input.submissionId)
      const admission = inputRecoveryMemory.readAdmissionByRequestId(
        selection.apiBase,
        selection.sessionId,
        item.input.submissionId,
      )
      if (admission === undefined) continue
      recovery.recordPromotedContent(admission.content, item.input.content)
      if (admission.restored)
        recovery.reconcileRecoveredInput(selection.sessionId, admission.content)
      inputRecoveryMemory.acknowledgeAdmission(admission)
    }
    recovery.syncInputRecoveryNotice(selection.sessionId)
  }

  function refreshQueue(
    selection: SessionSelection,
    source: "replay" | "live",
  ) {
    const revision = ++queueReads.revision
    const current = () =>
      isCurrentSelection(selection) && revision === queueReads.revision
    const read = getAppRpcClient(selection.apiBase)
      .request("session/queue/list", { sessionId: selection.sessionId })
      .then(
        ({ items }) => {
          if (current()) applyQueue(selection, items, revision)
        },
        (error: unknown) => {
          // A failed replay keeps unconfirmed submissions available for retry.
          if (
            source === "live" &&
            current() &&
            get().message !== UNCONFIRMED_INPUT_NOTICE
          )
            set({
              message: errorMessage(error, "Could not load queued inputs."),
            })
        },
      )
    queueReads.latest = read
    return read
  }

  const retireRolloutRecovery = (apiBase: string, sessionId: string) => {
    const cacheKey = executionViewKey(apiBase, sessionId)
    recoveryRollouts.delete(cacheKey)
    recoveredDrafts.delete(cacheKey)
    const retiredRequests = new Set(
      inputRecoveryMemory
        .readSteers(apiBase, sessionId)
        .map((steer) => steer.requestId),
    )
    for (const admission of inputRecoveryMemory.listAdmissionsForSession(
      apiBase,
      sessionId,
    )) {
      retiredRequests.add(admission.requestId)
      inputRecoveryMemory.acknowledgeAdmission(admission)
    }
    inputRecoveryMemory.updateSteers(apiBase, sessionId, () => [])
    for (const requestId of retiredRequests) {
      inFlightAdmissions.delete(requestId)
      rejectedAdmissions.delete(requestId)
      admissionRequests.get(requestId)?.release()
      admissionRequests.delete(requestId)
    }
    const state = get()
    removeThreadScope(state.sessionThreadIds[sessionId] ?? sessionId)
    return {
      pendingSteers: { ...state.pendingSteers, [sessionId]: [] },
      restoredSteerRequestIds: Object.fromEntries(
        Object.entries(state.restoredSteerRequestIds).filter(
          ([requestId]) => !retiredRequests.has(requestId),
        ),
      ),
      ...(state.recoveredAdmission?.sessionId === sessionId
        ? { recoveredAdmission: undefined }
        : {}),
    }
  }

  const invalidateSessionHistory = (
    apiBase: string,
    sessionId: string,
    preserveRecovery = false,
  ): void => {
    const cacheKey = executionViewKey(apiBase, sessionId)
    historyRevisions.set(cacheKey, historyRevision(apiBase, sessionId) + 1)
    if (get().streamCache.earlierHistoryPage?.selection.sessionId === sessionId)
      get().streamCache.earlierHistoryPage = undefined
    get().streamCache.earlierHistoryLoads.delete(sessionId)
    get().streamCache.backgroundStreams.drop(cacheKey)
    get().streamCache.executionViews.delete(cacheKey)
    summarySnapshots.delete(sessionId)
    summaryReadRevisions.set(
      sessionId,
      (summaryReadRevisions.get(sessionId) ?? 0) + 1,
    )
    sidebarStore.getState().invalidateSessionListReads()
    providersStore.getState().invalidateUsage()
    authoritativeTurns.delete(sessionId)
    authoritativeTurnRevisions.delete(sessionId)
    const retired = preserveRecovery
      ? undefined
      : retireRolloutRecovery(apiBase, sessionId)
    const threadId = get().sessionThreadIds[sessionId] ?? sessionId
    // The namespaced scope also owns the editor's undo history. Retire only
    // history-derived state so reverting a rollout cannot erase a human draft.
    writeThreadScopeValue(
      `${apiBase}:${threadId}`,
      "composer.history",
      undefined,
    )
    const findScope = `${apiBase}:${sessionId}`
    writeThreadScopeValue(findScope, "find.result", undefined)
    writeThreadScopeValue(findScope, "find.unlocated", false)
    writeThreadScopeValue(findScope, "find.active", 0)
    writeThreadScopeValue(
      findScope,
      "find.revision",
      readThreadScopeValue(findScope, "find.revision", 0) + 1,
    )
    if (get().selection.sessionId === sessionId) queueReads.revision += 1
    set((state) => {
      sidebarStore.setState({
        sessionsByProject: Object.fromEntries(
          Object.entries(sidebarStore.getState().sessionsByProject).map(
            ([key, list]) => {
              const { loading: _loading, ...settled } = list
              return [
                key,
                {
                  ...settled,
                  sessions: list.sessions.map((session) => {
                    if (session.id !== sessionId || "engineId" in session)
                      return session
                    const {
                      active: _active,
                      status: _status,
                      latestCompletionSeq: _completion,
                      seq: _seq,
                      ...retained
                    } = session
                    return { ...retained, seq: 0 }
                  }),
                },
              ]
            },
          ),
        ),
      })
      return {
        sessionHistoryRevisions: {
          ...state.sessionHistoryRevisions,
          [sessionId]: (state.sessionHistoryRevisions[sessionId] ?? 0) + 1,
        },
        inFlightActions: new Set(
          [...state.inFlightActions].filter(
            (key) =>
              key !== `admit:${sessionId}` &&
              key !== `history:${sessionId}` &&
              key !== `resume:${sessionId}`,
          ),
        ),
        ...retired,
      }
    })
  }

  const confirmRecoveryRollout = (session: ApiSessionSummary): boolean => {
    const key = executionViewKey(get().apiBase, session.id)
    const previousRollout = recoveryRollouts.get(key)
    recoveryRollouts.delete(key)
    return (
      previousRollout === undefined || previousRollout === session.rolloutId
    )
  }

  const reconcileRecoveryRollout = (session: ApiSessionSummary): boolean => {
    if (confirmRecoveryRollout(session)) return true
    get().resetSessionHistory(session.id)
    return false
  }

  const loadSkills = (
    owner: Readonly<{ sessionId?: string; projectId?: string }>,
  ): void => {
    const revision = get().sessionSelectionIntentRevision
    const apiBase = get().apiBase
    set({ sessionSkills: [], sessionSkillsError: undefined })
    void getAppRpcClient(apiBase)
      .request("session/skills", owner)
      .then((response) => {
        if (
          get().selection.sessionId !== owner.sessionId ||
          get().sessionSelectionIntentRevision !== revision ||
          (owner.projectId !== undefined &&
            sidebarStore.getState().currentProject !== owner.projectId) ||
          get().apiBase !== apiBase
        ) {
          return
        }
        set({ sessionSkills: response.skills })
      })
      .catch((error: unknown) => {
        if (
          get().selection.sessionId !== owner.sessionId ||
          get().sessionSelectionIntentRevision !== revision ||
          (owner.projectId !== undefined &&
            sidebarStore.getState().currentProject !== owner.projectId) ||
          get().apiBase !== apiBase
        )
          return
        set({
          sessionSkillsError: errorMessage(error, "Could not load skills."),
        })
      })
  }
  const loadSessionSkills = (sessionId: string): void =>
    loadSkills({ sessionId })
  const loadDraftSkills = (projectId: string | undefined): void => {
    if (projectId) loadSkills({ projectId })
    else set({ sessionSkills: [], sessionSkillsError: undefined })
  }

  const releaseUnsentSession = (sessionId: string): void => {
    set((state) => {
      const projectKey = Object.entries(state.unsentSessionByProject).find(
        ([, id]) => id === sessionId,
      )?.[0]
      if (projectKey === undefined) return state
      const unsentSessionByProject = { ...state.unsentSessionByProject }
      delete unsentSessionByProject[projectKey]
      return { unsentSessionByProject }
    })
  }

  const sidebarStore = createSidebarStore(revisions, {
    read: get,
    setMessage: (message) =>
      set({
        message,
        messageKind: message === undefined ? undefined : "error",
      }),
    markAction: (key, active) =>
      set((state) => {
        const inFlightActions = new Set(state.inFlightActions)
        if (active) inFlightActions.add(key)
        else inFlightActions.delete(key)
        return { inFlightActions }
      }),
    runTask,
    confirmBackgroundRollout(session) {
      // The foreground uses its open snapshot. Background histories were
      // already invalidated on reconnect, so retiring their old input must
      // not invalidate the other sidebar pages still in flight.
      if (
        session.id !== get().selection.sessionId &&
        !confirmRecoveryRollout(session)
      )
        set(retireRolloutRecovery(get().apiBase, session.id))
    },
    activeSessionDiscovered: preloadRunningSession,
    projectsLoaded: (id) => {
      if (get().selection.sessionId === undefined) loadDraftSkills(id)
    },
  })

  sidebarStore.subscribe((navigation, previous) => {
    if (navigation.sidebar === previous.sidebar) return
    const selected = get().selectedSession
    if (selected)
      set({
        selectedSession: withSidebarPresentation(selected, navigation.sidebar),
      })
  })

  return {
    ...recovery,
    activateSession,
    admissionLockOwners,
    admissionRequests,
    applyGoal,
    authoritativeTurnRevisions,
    authoritativeTurns,
    confirmAdmissionRequest,
    currentSelection,
    get,
    goalSnapshots,
    historyRevision,
    inFlightAdmissions,
    invalidateSessionHistory,
    isCurrentHistory,
    isCurrentSelection,
    loadDraftSkills,
    loadSessionSkills,
    pendingCancellations,
    pendingCreateIntents,
    pendingHistoryResets,
    applyQueue,
    refreshQueue,
    providersStore,
    queueReads,
    reconcileRecoveryRollout,
    recoveryRollouts,
    rejectedAdmissions,
    releaseUnsentSession,
    revisions,
    runTask,
    sessionListRevisions,
    set,
    sidebarStore,
    store,
    summaryReadRevisions,
    summarySnapshots,
    unpublishedSessionIds,
  }
}
export type SessionContext = ReturnType<typeof createSessionContext>
