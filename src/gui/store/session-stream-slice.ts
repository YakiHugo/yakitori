import type {
  ApiSessionDetail,
  ApiSessionSummary,
} from "../../protocol/application.ts"
import {
  isInputAdmittedEvent,
  isTurnCompletedEvent,
} from "../../protocol/event-validation.ts"
import type { AppSessionEventEnvelope } from "../../protocol/events.ts"
import type { LiveSessionEvent } from "../../protocol/live-events.ts"
import {
  appendTurnActivityPage,
  createExecutionViewState,
  type ExecutionViewState,
  executionEntries,
  reduceExecutionView,
} from "../execution-view.ts"
import {
  inputRecoveryMemory,
  UNCONFIRMED_INPUT_NOTICE,
} from "../input-recovery-memory.ts"
import {
  ApiRequestError,
  getAppRpcClient,
  type SessionStream,
} from "../lib/rpc-client.ts"
import {
  hydrateSessionExecution,
  prependSessionTurns,
  reduceSessionExecution,
  sessionDisplayEvents,
  turnHistoryPage,
} from "../lib/session-turn-history.ts"
import type { RetainedSessionStream } from "./background-session-streams.ts"
import { persistModelSelections } from "./session-composer-slice.ts"
import type { SessionContext } from "./session-context.ts"
import { errorMessage, type SessionStoreActions } from "./session-state.ts"
import {
  type EarlierHistoryPage,
  executionViewKey,
  type SessionSelection,
} from "./session-stream-cache.ts"
import { type ProjectSessionList, withGoal } from "./sidebar-store.ts"
export function createSessionStream(context: SessionContext) {
  const {
    authoritativeTurnRevisions,
    authoritativeTurns,
    confirmAdmissionRequest,
    currentSelection,
    get,
    goalSnapshots,
    historyRevision,
    inFlightAdmissions,
    isCurrentHistory,
    isCurrentSelection,
    pendingCancellations,
    projectQueuedInputs,
    queueReads,
    reconcileRecoveredInput,
    reconcileRecoveryRollout,
    recordPromotedContent,
    releaseUnsentSession,
    restoreQuestionDrafts,
    restoreUncommittedAdmission,
    restoreUncommittedSteers,
    runTask,
    set,
    sidebarStore,
    syncInputRecoveryNotice,
  } = context
  const isCurrentEarlierPage = (page: EarlierHistoryPage): boolean =>
    isCurrentSelection(page.selection) &&
    get().selectedSession?.rolloutId === page.rolloutId &&
    get().historyBefore === page.before

  const readEarlierHistory = (): EarlierHistoryPage | undefined => {
    const selection = currentSelection()
    const before = get().historyBefore
    const rolloutId = get().selectedSession?.rolloutId
    if (!selection || before === undefined || rolloutId === undefined) return
    const cached = get().streamCache.earlierHistoryPage
    if (cached && isCurrentEarlierPage(cached)) return cached
    const response = getAppRpcClient(selection.apiBase)
      .request("session/turns/list", {
        sessionId: selection.sessionId,
        rolloutId,
        before,
        view: "summary",
      })
      .then((history) => {
        if (history.view !== "summary")
          throw new ApiRequestError("Expected a Turn summary page.")
        return turnHistoryPage(history)
      })
    const page = {
      selection,
      rolloutId,
      before,
      response,
    }
    get().streamCache.earlierHistoryPage = page
    return page
  }
  const activityLoads = new Map<string, Promise<void>>()

  const closeStream = (): void => {
    get().stream?.close()
    foregroundStream = undefined
    set({ stream: undefined })
  }

  let foregroundStream: RetainedSessionStream | undefined
  let runningSessionIds = new Set<string>()

  context.store.subscribe((state, previous) => {
    if (
      previous.streamCache === state.streamCache &&
      previous.apiBase === state.apiBase
    )
      return
    previous.streamCache.clear()
    activityLoads.clear()
    runningSessionIds.clear()
    if (previous.stream === undefined) return
    previous.stream.close()
    if (foregroundStream?.source === previous.stream)
      foregroundStream = undefined
    if (state.stream === previous.stream) {
      set({
        stream: undefined,
        hydratingSessionId: undefined,
        historyBefore: undefined,
        selectedSession: undefined,
        execution: createExecutionViewState(),
        queuedItems: [],
        sessionSelectionIntentRevision:
          state.sessionSelectionIntentRevision + 1,
      })
    }
  })

  const parkSelectedStream = (): void => {
    const state = get()
    const sessionId = state.selection.sessionId
    const stream = foregroundStream
    if (
      sessionId === undefined ||
      stream?.source !== state.stream ||
      !stream?.ready()
    ) {
      closeStream()
      return
    }
    get().streamCache.rememberExecutionView(state)
    const key = executionViewKey(state.apiBase, sessionId)
    const view = get().streamCache.executionViews.get(key)
    if (view === undefined) {
      closeStream()
      return
    }
    get().streamCache.backgroundStreams.park(
      key,
      stream,
      runningSessionIds.has(sessionId) ||
        view.execution.activeTurnId !== undefined,
    )
    foregroundStream = undefined
    set({ stream: undefined })
  }

  const connectEvents = (
    selection: SessionSelection,
    after: number,
    preload = false,
    pendingQuestions?: ExecutionViewState,
  ): void => {
    if (!preload) {
      if (!isCurrentSelection(selection)) return
      closeStream()
      authoritativeTurns.delete(selection.sessionId)
      set((state) => ({
        pendingSteers: {
          ...state.pendingSteers,
          [selection.sessionId]: inputRecoveryMemory
            .readSteers(state.apiBase, selection.sessionId)
            .filter((steer) => !state.restoredSteerRequestIds[steer.requestId]),
        },
        hydratingSessionId: selection.sessionId,
      }))
    }
    let ready = false
    const viewKey = executionViewKey(selection.apiBase, selection.sessionId)
    const parkedView = (source: SessionStream) =>
      isCurrentHistory(selection) &&
      get().streamCache.backgroundStreams.get(viewKey)?.source === source
        ? get().streamCache.executionViews.get(viewKey)
        : undefined
    const dropParkedStream = (source: SessionStream): void => {
      if (get().streamCache.backgroundStreams.get(viewKey)?.source === source)
        get().streamCache.backgroundStreams.drop(viewKey)
    }
    const updateParkedActivity = (execution: ExecutionViewState): void => {
      get().streamCache.backgroundStreams.updateActivity(
        viewKey,
        !ready ||
          execution.activeTurnId !== undefined ||
          runningSessionIds.has(selection.sessionId),
      )
    }
    const reconcileAdmissionEvent = (event: AppSessionEventEnvelope): void => {
      if (
        !isInputAdmittedEvent(event) ||
        event.sessionId !== selection.sessionId
      )
        return
      releaseUnsentSession(event.sessionId)
      confirmAdmissionRequest(event.data.requestId)
      const admission = inputRecoveryMemory.readAdmissionByRequestId(
        get().apiBase,
        selection.sessionId,
        event.data.requestId,
      )
      const steer = inputRecoveryMemory
        .readSteers(get().apiBase, selection.sessionId)
        .find((candidate) => candidate.requestId === event.data.requestId)
      const original = admission?.content ?? steer?.content
      if (original !== undefined)
        recordPromotedContent(original, event.data.content)
      if (admission?.restored)
        reconcileRecoveredInput(selection.sessionId, admission.content)
      if (steer?.restored)
        reconcileRecoveredInput(selection.sessionId, steer.content)
      if (admission !== undefined)
        inputRecoveryMemory.acknowledgeAdmission(admission)
      inputRecoveryMemory.updateSteers(
        get().apiBase,
        selection.sessionId,
        (steers) =>
          steers.filter((steer) => steer.requestId !== event.data.requestId),
      )
      syncInputRecoveryNotice(selection.sessionId)
      set((state) => ({
        pendingSteers: {
          ...state.pendingSteers,
          [selection.sessionId]: (
            state.pendingSteers[selection.sessionId] ?? []
          ).filter((steer) => steer.requestId !== event.data.requestId),
        },
        restoredSteerRequestIds: Object.fromEntries(
          Object.entries(state.restoredSteerRequestIds).filter(
            ([requestId]) => requestId !== event.data.requestId,
          ),
        ),
      }))
    }
    const goalAtSubscribe = goalSnapshots.get(selection.sessionId)
    try {
      const source = getAppRpcClient(get().apiBase).openSessionStream(
        selection.sessionId,
        after,
        {
          onSnapshot: (response) => {
            const foreground =
              get().stream === source && isCurrentSelection(selection)
            const parked = foreground ? undefined : parkedView(source)
            if (!foreground && parked === undefined) {
              dropParkedStream(source)
              return
            }
            if (foreground && !reconcileRecoveryRollout(response.session))
              return
            ready = false

            const previous = parked?.execution ?? get().execution
            const execution = hydrateSessionExecution(response, previous)
            const latestGoal = goalSnapshots.get(selection.sessionId)
            const selectedSession =
              latestGoal !== undefined && latestGoal !== goalAtSubscribe
                ? withGoal(response.session, latestGoal.goal)
                : response.session
            if (parked !== undefined) {
              get().streamCache.executionViews.set(viewKey, {
                queuedItems: parked.queuedItems,
                execution,
                selectedSession,
                ...(response.historyBefore === undefined
                  ? {}
                  : { historyBefore: response.historyBefore }),
              })
              if (execution.activeTurnId === undefined)
                restoreQuestionDrafts(selection.sessionId, previous)
              for (const event of sessionDisplayEvents(response))
                reconcileAdmissionEvent(event)
              updateParkedActivity(execution)
              return
            }
            let modelSelections = get().modelSelections
            let restoringModelSelectionFor = get().restoringModelSelectionFor
            if (
              restoringModelSelectionFor === selection.sessionId &&
              selectedSession.currentModel !== undefined
            ) {
              modelSelections = {
                ...modelSelections,
                [selection.sessionId]: selectedSession.currentModel,
              }
              persistModelSelections(modelSelections)
              restoringModelSelectionFor = undefined
            }
            sidebarStore.setState({
              sessionsByProject: replaceSessionSummaryInLists(
                sidebarStore.getState().sessionsByProject,
                selectedSession,
              ),
              currentProject: response.session.projectId,
            })
            set({
              selectedSession,
              historyBefore: response.historyBefore,
              hydratingSessionId: undefined,
              modelSelections,
              restoringModelSelectionFor,
              execution,
            })
            if (execution.activeTurnId === undefined)
              restoreQuestionDrafts(
                selection.sessionId,
                pendingQuestions ?? previous,
              )
            pendingQuestions = undefined
            for (const event of sessionDisplayEvents(response))
              reconcileAdmissionEvent(event)
          },
          onReady: () => {
            ready = true
            if (get().stream !== source || !isCurrentSelection(selection)) {
              const parked = parkedView(source)
              if (parked !== undefined) updateParkedActivity(parked.execution)
              return
            }
            set((state) => ({
              hydratingSessionId: undefined,
              ...(state.message === "The connection to the server was lost."
                ? { message: undefined }
                : {}),
            }))
            authoritativeTurns.set(
              selection.sessionId,
              get().execution.activeTurnId,
            )
            authoritativeTurnRevisions.set(
              selection.sessionId,
              (authoritativeTurnRevisions.get(selection.sessionId) ?? 0) + 1,
            )
            for (const [turnId, pending] of pendingCancellations) {
              if (
                pending.sessionId === selection.sessionId &&
                turnId !== get().execution.activeTurnId
              )
                pending.finish()
            }
            if (get().restoringModelSelectionFor === selection.sessionId) {
              set({ restoringModelSelectionFor: undefined })
            }
            void (async () => {
              const recoverableRequests = new Set(
                inputRecoveryMemory
                  .listAdmissionsForSession(get().apiBase, selection.sessionId)
                  .filter(
                    (admission) => !inFlightAdmissions.has(admission.requestId),
                  )
                  .map((admission) => admission.requestId),
              )
              const requestIds = [
                ...new Set([
                  ...inputRecoveryMemory
                    .listAdmissionsForSession(
                      selection.apiBase,
                      selection.sessionId,
                    )
                    .map((admission) => admission.requestId),
                  ...inputRecoveryMemory
                    .readSteers(selection.apiBase, selection.sessionId)
                    .map((steer) => steer.requestId),
                ]),
              ]
              const checkedRequestIds = new Set(requestIds)
              if (requestIds.length > 0) {
                const rolloutId = get().selectedSession?.rolloutId
                let confirmed = false
                const checked = await runTask(
                  async () => {
                    const status = await getAppRpcClient(
                      selection.apiBase,
                    ).request("session/input/status", {
                      sessionId: selection.sessionId,
                      requestIds,
                    })
                    if (
                      !isCurrentSelection(selection) ||
                      get().selectedSession?.rolloutId !== rolloutId ||
                      status.rolloutId !== rolloutId
                    )
                      return
                    for (const event of status.events) {
                      if (
                        !isInputAdmittedEvent(event) ||
                        event.sessionId !== selection.sessionId ||
                        !requestIds.includes(event.data.requestId)
                      )
                        continue
                      reconcileAdmissionEvent(event)
                      // This lookup proves admission without adding an old
                      // message to the bounded, currently displayed window.
                      set((state) => ({
                        execution: {
                          ...state.execution,
                          admittedRequestIds: {
                            ...state.execution.admittedRequestIds,
                            [event.data.requestId]: true,
                          },
                        },
                      }))
                    }
                    confirmed = true
                  },
                  () => isCurrentSelection(selection),
                  false,
                  false,
                  { preserveInputRecoveryNotice: true },
                )
                // A failed lookup proves no absence. Keep recovery unresolved.
                if (!checked || !confirmed) return
              }
              if (!isCurrentSelection(selection)) return
              const confirmedSteers = inputRecoveryMemory
                .readSteers(selection.apiBase, selection.sessionId)
                .filter(
                  (steer) =>
                    get().execution.admittedRequestIds[steer.requestId],
                )
              for (const steer of confirmedSteers) {
                if (steer.restored)
                  reconcileRecoveredInput(selection.sessionId, steer.content)
              }
              inputRecoveryMemory.updateSteers(
                selection.apiBase,
                selection.sessionId,
                (steers) =>
                  steers.filter(
                    (steer) =>
                      !get().execution.admittedRequestIds[steer.requestId],
                  ),
              )
              set((state) => ({
                pendingSteers: {
                  ...state.pendingSteers,
                  [selection.sessionId]: (
                    state.pendingSteers[selection.sessionId] ?? []
                  ).filter(
                    (steer) =>
                      !state.execution.admittedRequestIds[steer.requestId],
                  ),
                },
              }))
              if (get().execution.activeTurnId !== undefined) {
                for (const steer of get().pendingSteers[selection.sessionId] ??
                  []) {
                  if (
                    steer.restored ||
                    steer.turnId !== get().execution.activeTurnId
                  )
                    restoreUncommittedSteers(
                      selection.sessionId,
                      steer.turnId,
                      checkedRequestIds,
                    )
                }
              } else {
                restoreUncommittedSteers(
                  selection.sessionId,
                  undefined,
                  checkedRequestIds,
                )
              }
              let queuedRequestIds = new Set<string>()
              try {
                const revision = ++queueReads.revision
                const queue = await getAppRpcClient(get().apiBase).request(
                  "session/queue/list",
                  { sessionId: selection.sessionId },
                )
                if (!isCurrentSelection(selection)) return
                if (revision === queueReads.revision)
                  projectQueuedInputs(queue.items)
                queuedRequestIds = new Set(
                  queue.items.map((item) => item.input.submissionId),
                )
                for (const item of queue.items) {
                  const pending = inputRecoveryMemory.readAdmissionByRequestId(
                    get().apiBase,
                    selection.sessionId,
                    item.input.submissionId,
                  )
                  if (pending)
                    recordPromotedContent(pending.content, item.input.content)
                }
              } catch {
                // A failed queue lookup leaves the in-memory snapshot available
                // for retry. Restoring it favors recovery over deduplication.
              }
              if (!isCurrentSelection(selection)) return
              const execution = get().execution
              for (const admission of inputRecoveryMemory.listAdmissionsForSession(
                get().apiBase,
                selection.sessionId,
              )) {
                if (
                  execution.admittedRequestIds[admission.requestId] ||
                  queuedRequestIds.has(admission.requestId)
                ) {
                  confirmAdmissionRequest(admission.requestId)
                  if (admission.restored)
                    reconcileRecoveredInput(
                      selection.sessionId,
                      admission.content,
                    )
                  inputRecoveryMemory.acknowledgeAdmission(admission)
                } else if (
                  recoverableRequests.has(admission.requestId) &&
                  !inFlightAdmissions.has(admission.requestId) &&
                  execution.activeTurnId !== admission.requestId
                ) {
                  // Recover only pre-existing orphaned submissions. An idle
                  // snapshot cannot reject sends overlapping this queue read.
                  restoreUncommittedAdmission(
                    selection.sessionId,
                    admission.requestId,
                  )
                }
              }
              syncInputRecoveryNotice(selection.sessionId)
            })()
          },
          onEvent: (event) => {
            if (event.sessionId !== selection.sessionId) return
            if (get().stream !== source || !isCurrentSelection(selection)) {
              const parked = parkedView(source)
              if (parked === undefined || event.seq <= parked.execution.lastSeq)
                return
              reconcileAdmissionEvent(event)
              const execution = reduceSessionExecution(parked.execution, {
                type: "durable",
                event,
              })
              const session = applyDurableSessionDetail(
                parked.selectedSession,
                event,
              )
              get().streamCache.executionViews.set(viewKey, {
                ...parked,
                execution,
                selectedSession: session,
              })
              if (isTurnCompletedEvent(event)) {
                authoritativeTurns.set(
                  selection.sessionId,
                  execution.activeTurnId,
                )
                authoritativeTurnRevisions.set(
                  selection.sessionId,
                  (authoritativeTurnRevisions.get(selection.sessionId) ?? 0) +
                    1,
                )
                restoreUncommittedSteers(selection.sessionId, event.data.turnId)
                restoreUncommittedAdmission(
                  selection.sessionId,
                  event.data.turnId,
                )
                restoreQuestionDrafts(selection.sessionId, parked.execution)
              }
              updateParkedActivity(execution)
              sidebarStore.setState((sidebar) => ({
                sessionsByProject: updateSessionSummaryInLists(
                  sidebar.sessionsByProject,
                  session,
                ),
              }))
              return
            }
            if (event.seq <= get().execution.lastSeq) return
            reconcileAdmissionEvent(event)
            const questionsBeforeEvent = get().execution
            set((state) => {
              const selectedSession = applyDurableSessionDetail(
                state.selectedSession,
                event,
              )
              sidebarStore.setState({
                sessionsByProject: updateSessionSummaryInLists(
                  sidebarStore.getState().sessionsByProject,
                  selectedSession,
                ),
              })
              return {
                selectedSession,
                execution: reduceSessionExecution(state.execution, {
                  type: "durable",
                  event,
                }),
              }
            })
            if (isTurnCompletedEvent(event)) {
              authoritativeTurns.set(
                selection.sessionId,
                get().execution.activeTurnId,
              )
              authoritativeTurnRevisions.set(
                selection.sessionId,
                (authoritativeTurnRevisions.get(selection.sessionId) ?? 0) + 1,
              )
              restoreUncommittedSteers(selection.sessionId, event.data.turnId)
              restoreUncommittedAdmission(
                selection.sessionId,
                event.data.turnId,
              )
              if (event.seq > questionsBeforeEvent.lastSeq)
                restoreQuestionDrafts(selection.sessionId, questionsBeforeEvent)
            }
          },
          onTransient: (event) => {
            if (event.sessionId !== selection.sessionId) return
            if (get().stream !== source || !isCurrentSelection(selection)) {
              const parked = parkedView(source)
              if (parked === undefined) return
              const execution = reduceExecutionView(parked.execution, {
                type: "transient",
                event,
              })
              const selectedSession = applyTransientSessionDetail(
                parked.selectedSession,
                event,
              )
              get().streamCache.executionViews.set(viewKey, {
                ...parked,
                execution,
                selectedSession,
              })
              if (event.type === "turn.finished")
                restoreQuestionDrafts(selection.sessionId, parked.execution)
              updateParkedActivity(execution)
              return
            }
            const questionsBeforeEvent = get().execution
            set((state) => ({
              selectedSession: applyTransientSessionDetail(
                state.selectedSession,
                event,
              ),
              execution: reduceExecutionView(state.execution, {
                type: "transient",
                event,
              }),
              ...((event.type === "runtime.warning" &&
                event.code !== "model.retry") ||
              (event.type === "session.error" &&
                event.operation !== "turn_input")
                ? { message: event.message }
                : {}),
            }))
            if (event.type === "turn.finished")
              restoreQuestionDrafts(selection.sessionId, questionsBeforeEvent)
          },
          onError: (error) => {
            if (get().stream !== source || !isCurrentSelection(selection)) {
              dropParkedStream(source)
              return
            }
            foregroundStream = undefined
            set({
              stream: undefined,
              hydratingSessionId: undefined,
              execution: reduceExecutionView(get().execution, {
                type: "stream_unavailable",
              }),
              message:
                get().message === UNCONFIRMED_INPUT_NOTICE
                  ? UNCONFIRMED_INPUT_NOTICE
                  : errorMessage(error, "Could not open event stream."),
            })
          },
          onDisconnected: (error) => {
            if (get().stream !== source || !isCurrentSelection(selection)) {
              dropParkedStream(source)
              return
            }
            ready = false
            set({
              hydratingSessionId: undefined,
              execution: reduceExecutionView(get().execution, {
                type: "stream_unavailable",
              }),
              message:
                get().message === UNCONFIRMED_INPUT_NOTICE
                  ? UNCONFIRMED_INPUT_NOTICE
                  : errorMessage(
                      error,
                      "The connection to the server was lost.",
                    ),
            })
          },
        },
      )
      const controls = {
        source,
        ready: () => ready,
        activate(revision: number) {
          selection = { ...selection, revision }
          foregroundStream = controls
          set({ stream: source })
        },
      }
      if (preload) {
        get().streamCache.executionViews.set(viewKey, {
          execution: createExecutionViewState(),
          selectedSession: undefined,
          queuedItems: [],
        })
        get().streamCache.backgroundStreams.park(viewKey, controls, true)
      } else {
        foregroundStream = controls
        set({ stream: source })
      }
    } catch (error) {
      if (preload) throw error
      closeStream()
      if (!isCurrentSelection(selection)) return
      set({
        hydratingSessionId: undefined,
        message: errorMessage(error, "Could not open event stream."),
      })
    }
  }

  const preloadRunningSession = (sessionId: string): void => {
    const state = get()
    if (
      state.selection.sessionId === sessionId ||
      get().streamCache.backgroundStreams.get(
        executionViewKey(state.apiBase, sessionId),
      ) !== undefined
    )
      return
    connectEvents(
      {
        apiBase: state.apiBase,
        sessionId,
        revision: state.sessionSelectionIntentRevision,
        historyRevision: historyRevision(state.apiBase, sessionId),
      },
      0,
      true,
    )
  }

  const actions: Pick<
    SessionStoreActions,
    | "prefetchEarlierHistory"
    | "loadTurnActivity"
    | "loadEarlierHistory"
    | "loadHistoryThrough"
  > = {
    prefetchEarlierHistory: async () => {
      const page = readEarlierHistory()
      if (!page) return false
      try {
        await page.response
        const current = isCurrentEarlierPage(page)
        if (!current && get().streamCache.earlierHistoryPage === page)
          get().streamCache.earlierHistoryPage = undefined
        return current
      } catch {
        // A speculative read can be retried by the demand path, which owns
        // user-visible history errors.
        if (get().streamCache.earlierHistoryPage === page)
          get().streamCache.earlierHistoryPage = undefined
        return false
      }
    },

    loadTurnActivity: async (turnId) => {
      const selection = currentSelection()
      const state = get()
      const rolloutId = state.selectedSession?.rolloutId
      const before = state.execution.deferredTurnActivity[turnId]
      if (
        !selection ||
        rolloutId === undefined ||
        before === undefined ||
        before === "loaded"
      )
        return
      const key = JSON.stringify([selection.revision, rolloutId, turnId])
      const ongoing = activityLoads.get(key)
      if (ongoing) return ongoing
      const request = getAppRpcClient(selection.apiBase)
        .request("session/turn/activity", {
          sessionId: selection.sessionId,
          rolloutId,
          turnId,
          ...(before === "unloaded" ? {} : { before }),
        })
        .then((page) => {
          if (
            !isCurrentSelection(selection) ||
            get().selectedSession?.rolloutId !== rolloutId ||
            get().execution.deferredTurnActivity[turnId] !== before
          )
            return
          if (
            before !== "unloaded" &&
            page.nextBefore !== undefined &&
            page.nextBefore >= before
          )
            throw new ApiRequestError("Earlier activity did not advance.")
          set((current) => ({
            execution: appendTurnActivityPage(
              current.execution,
              turnId,
              page.events,
              page.nextBefore,
            ),
          }))
        })
        .finally(() => {
          if (activityLoads.get(key) === request) activityLoads.delete(key)
        })
      activityLoads.set(key, request)
      return request
    },

    loadEarlierHistory: async (options) => {
      const page = readEarlierHistory()
      if (!page) return false
      const { selection, before } = page
      const sessionId = selection.sessionId
      const key = `history:${sessionId}`
      const loading = get().streamCache.earlierHistoryLoads.get(sessionId)
      if (loading && isCurrentEarlierPage(loading)) return false
      get().streamCache.earlierHistoryLoads.set(sessionId, page)
      set((state) => ({
        inFlightActions: new Set(state.inFlightActions).add(key),
      }))
      try {
        const response = await page.response
        if (!isCurrentEarlierPage(page)) return false
        if (
          response.historyBefore !== undefined &&
          response.historyBefore >= before
        ) {
          throw new ApiRequestError("Earlier history did not advance.")
        }
        options?.beforePrepend?.()
        if (!isCurrentEarlierPage(page)) return false
        if (get().streamCache.earlierHistoryPage === page)
          get().streamCache.earlierHistoryPage = undefined
        set({
          historyBefore: response.historyBefore,
          execution: prependSessionTurns(get().execution, response.turns),
        })
        return true
      } catch (error) {
        if (get().streamCache.earlierHistoryPage === page)
          get().streamCache.earlierHistoryPage = undefined
        if (isCurrentEarlierPage(page)) {
          set({
            message: errorMessage(error, "Could not load earlier messages."),
          })
        }
        return false
      } finally {
        if (
          get().streamCache.earlierHistoryPage === page &&
          !isCurrentEarlierPage(page)
        )
          get().streamCache.earlierHistoryPage = undefined
        if (get().streamCache.earlierHistoryLoads.get(sessionId) === page) {
          get().streamCache.earlierHistoryLoads.delete(sessionId)
          set((state) => {
            const inFlightActions = new Set(state.inFlightActions)
            inFlightActions.delete(key)
            return { inFlightActions }
          })
        }
      }
    },

    loadHistoryThrough: async (itemId, signal) => {
      const selectionRevision = get().sessionSelectionIntentRevision
      for (;;) {
        if (
          signal?.aborted ||
          get().sessionSelectionIntentRevision !== selectionRevision
        )
          return false
        if (
          executionEntries(get().execution).some((entry) =>
            entry.kind === "user_input" || entry.kind === "agent_input"
              ? entry.inputId === itemId
              : entry.kind === "tool"
                ? entry.execution.itemId === itemId
                : (entry.kind === "assistant" || entry.kind === "reasoning") &&
                  (entry.itemId === itemId || entry.source?.itemId === itemId),
          )
        )
          return true
        if (!(await get().loadEarlierHistory())) return false
      }
    },
  }
  return {
    actions,
    closeStream,
    parkSelectedStream,
    connectEvents,
    preloadRunningSession,
    setRunningSessions: (active: Set<string>) => {
      runningSessionIds = active
    },
  }
}
function applyDurableSessionDetail(
  session: ApiSessionDetail | undefined,
  event: AppSessionEventEnvelope,
): ApiSessionDetail | undefined {
  if (
    session === undefined ||
    event.sessionId !== session.id ||
    event.seq <= session.seq ||
    event.type === "session.cursor"
  ) {
    return session
  }

  const next: ApiSessionDetail = {
    ...session,
    seq: event.seq,
    updatedAt: event.createdAt,
  }
  switch (event.type) {
    case "input.admitted":
      return {
        ...next,
        counts: { ...session.counts, inputs: session.counts.inputs + 1 },
      }
    case "turn.started":
      return {
        ...next,
        active: true,
        status: "working",
        activeTurnId: event.data.turnId,
      }
    case "turn.completed": {
      const { activeTurnId: _, ...withoutActiveTurn } = next
      return {
        ...withoutActiveTurn,
        active: false,
        status: event.data.outcome.status === "failed" ? "failed" : "idle",
        ...(event.data.outcome.status === "completed"
          ? { latestCompletionSeq: event.seq }
          : {}),
      }
    }
    default:
      return next
  }
}

function applyTransientSessionDetail(
  session: ApiSessionDetail | undefined,
  event: LiveSessionEvent,
): ApiSessionDetail | undefined {
  if (session === undefined || event.sessionId !== session.id) return session
  if (event.type === "turn.finished" && event.turnId === session.activeTurnId) {
    const { activeTurnId: _, ...withoutActiveTurn } = session
    return { ...withoutActiveTurn, active: false }
  }
  return session
}

// Both sides are Object.is-stable when no summary field would change, so
// durable stream events do not rebuild lists the selected session is not in.
function updateSessionSummary(
  sessions: ProjectSessionList["sessions"],
  selectedSession: ApiSessionDetail | undefined,
): ProjectSessionList["sessions"] {
  if (selectedSession === undefined) return sessions
  const index = sessions.findIndex(
    (session) => session.id === selectedSession.id,
  )
  const session = index < 0 ? undefined : sessions[index]
  if (
    session === undefined ||
    "engineId" in session ||
    selectedSession.seq < session.seq ||
    (session.seq === selectedSession.seq &&
      session.updatedAt === selectedSession.updatedAt)
  ) {
    return sessions
  }
  return sessions.map((entry, entryIndex) =>
    entryIndex === index && !("engineId" in entry)
      ? {
          ...entry,
          seq: selectedSession.seq,
          updatedAt: selectedSession.updatedAt,
          ...(selectedSession.latestCompletionSeq === undefined
            ? {}
            : {
                latestCompletionSeq: Math.max(
                  entry.latestCompletionSeq ?? 0,
                  selectedSession.latestCompletionSeq,
                ),
              }),
        }
      : entry,
  )
}

function updateSessionSummaryInLists(
  lists: Record<string, ProjectSessionList>,
  selectedSession: ApiSessionDetail | undefined,
): Record<string, ProjectSessionList> {
  if (selectedSession === undefined) return lists
  let changed = false
  const next = Object.fromEntries(
    Object.entries(lists).map(([key, list]) => {
      const sessions = updateSessionSummary(list.sessions, selectedSession)
      if (sessions === list.sessions) return [key, list]
      changed = true
      return [key, { ...list, sessions }]
    }),
  )
  return changed ? next : lists
}

export function replaceSessionSummaryInLists(
  lists: Record<string, ProjectSessionList>,
  summary: ApiSessionSummary,
): Record<string, ProjectSessionList> {
  return Object.fromEntries(
    Object.entries(lists).map(([key, list]) => [
      key,
      {
        ...list,
        sessions: list.sessions.map((session) =>
          session.id === summary.id ? summary : session,
        ),
      },
    ]),
  )
}
