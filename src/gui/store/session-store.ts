import { create } from "zustand"
import type {
  ApiSessionDetail,
  ApiSessionSummary,
} from "../../protocol/application.ts"
import {
  createExecutionViewState,
  reduceExecutionView,
} from "../execution-view.ts"
import { inputAttachmentOwnership } from "../input-attachment-ownership.ts"
import { inputRecoveryMemory } from "../input-recovery-memory.ts"
import {
  ApiRequestError,
  type AppRpcClient,
  getAppRpcClient,
} from "../lib/rpc-client.ts"
import {
  readActiveSessionRecord,
  setClientState,
  subscribeClientState,
  writeActiveSessionRecord,
} from "./client-state-store.ts"
import type { createProvidersStore } from "./providers-store.ts"
import {
  createSessionComposerActions,
  persistModelSelections,
} from "./session-composer-slice.ts"
import { createSessionContext } from "./session-context.ts"
import {
  createDraftThreadId,
  createInitialSessionState,
  errorMessage,
  firstInputDraftSessionId,
  readSavedModelSelections,
  resolveEffectiveModel,
  type SessionStore,
  stashSessionDraft,
  takeSessionDraft,
  unsentProjectKey,
} from "./session-state.ts"
import { executionViewKey } from "./session-stream-cache.ts"
import {
  createSessionStream,
  replaceSessionSummaryInLists,
} from "./session-stream-slice.ts"
import { createSessionTurnActions } from "./session-turn-actions-slice.ts"
import {
  type createSidebarStore,
  findCachedSession,
  findSessionSummary,
  persistCollapsedProjects,
  sessionListKey,
  withGoal,
} from "./sidebar-store.ts"
import { removeThreadScope } from "./thread-scope-store.ts"
import type { createUiOverlayStore } from "./ui-overlay-store.ts"
import { useWorkspaceStore } from "./workspace-store.ts"
export function createSessionStores(
  providersStore: ReturnType<typeof createProvidersStore>,
  overlayStore: ReturnType<typeof createUiOverlayStore>,
) {
  let sidebar: ReturnType<typeof createSidebarStore> | undefined
  const session = create<SessionStore>()((_set, _get, store) => {
    const context = createSessionContext(store, providersStore, (sessionId) =>
      stream.preloadRunningSession(sessionId),
    )
    const stream = createSessionStream(context)
    const {
      preloadRunningSession,
      closeStream,
      parkSelectedStream,
      connectEvents,
    } = stream
    let projectChangesSubscribedClient: AppRpcClient | undefined
    const {
      activateSession,
      applyGoal,
      currentSelection,
      get,
      goalSnapshots,
      historyRevision,
      invalidateSessionHistory,
      isCurrentSelection,
      loadDraftSkills,
      loadSessionSkills,
      pendingCreateIntents,
      pendingHistoryResets,
      queueReads,
      recoveredDrafts,
      recoveryRollouts,
      releaseUnsentSession,
      revisions,
      runTask,
      sessionListRevisions,
      set,
      sidebarStore,
      summaryReadRevisions,
      summarySnapshots,
      unpublishedSessionIds,
    } = context
    sidebar = sidebarStore
    return {
      ...createInitialSessionState(),
      ...stream.actions,
      ...createSessionComposerActions(context),
      ...createSessionTurnActions(context, connectEvents),

      boot: async () => {
        const intentRevision = get().sessionSelectionIntentRevision
        const client = getAppRpcClient(get().apiBase)
        if (projectChangesSubscribedClient !== client) {
          projectChangesSubscribedClient = client
          stream.setRunningSessions(new Set())
          client.subscribeToSessionHistoryChanges((sessionId) => {
            if (getAppRpcClient(get().apiBase) !== client) return
            if (
              sessionId !== undefined &&
              get().inFlightActions.has(`revert:${sessionId}`)
            ) {
              pendingHistoryResets.add(sessionId)
              return
            }
            get().resetSessionHistory(sessionId)
          })
          client.subscribeToProviderChanges(() => {
            if (getAppRpcClient(get().apiBase) !== client) return
            void providersStore.getState().loadProviders()
          })
          goalSnapshots.clear()
          summarySnapshots.clear()
          summaryReadRevisions.clear()
          client.subscribeToGoalChanges((notification) => {
            if (getAppRpcClient(get().apiBase) !== client) return
            if (notification === undefined) {
              goalSnapshots.clear()
              const sessionId = get().selection.sessionId
              if (sessionId !== undefined) {
                const apiBase = get().apiBase
                const historyAtRead = historyRevision(apiBase, sessionId)
                const isCurrent = () =>
                  getAppRpcClient(get().apiBase) === client &&
                  historyRevision(apiBase, sessionId) === historyAtRead
                void runTask(
                  async () => {
                    const response = await client.request("goal/read", {
                      sessionId,
                    })
                    if (!isCurrent() || goalSnapshots.has(sessionId)) return
                    goalSnapshots.set(sessionId, { goal: response.goal })
                    applyGoal(sessionId, response.goal)
                  },
                  isCurrent,
                  false,
                  false,
                  { preserveInputRecoveryNotice: true },
                )
              }
              return
            }
            goalSnapshots.set(notification.sessionId, {
              goal: notification.goal,
            })
            applyGoal(notification.sessionId, notification.goal)
          })
          sidebarStore.getState().subscribeToNavigation(client)
          client.subscribeToSessionActivity((activeSessionIds) => {
            if (getAppRpcClient(get().apiBase) !== client) return
            if (activeSessionIds === undefined) {
              // Reinitialization also invalidates navigation. Its sidebar
              // listener owns the list refresh, including active sessions.
              stream.setRunningSessions(new Set())
              return
            }
            const active = new Set(activeSessionIds)
            stream.setRunningSessions(active)
            const prefix = `${get().apiBase}\0`
            for (const [key, view] of get().streamCache.executionViews) {
              if (!key.startsWith(prefix)) continue
              get().streamCache.backgroundStreams.updateActivity(
                key,
                active.has(key.slice(prefix.length)) ||
                  get().streamCache.backgroundStreams.get(key)?.ready() ===
                    false ||
                  view.execution.activeTurnId !== undefined,
              )
            }
            sidebarStore.setState((sidebar) => {
              let changed = false
              const sessionsByProject = Object.fromEntries(
                Object.entries(sidebar.sessionsByProject).map(([key, list]) => {
                  let listChanged = false
                  const sessions = list.sessions.map((session) => {
                    if ("engineId" in session) return session
                    const nextActive = active.has(session.id)
                    if ((session.active ?? false) === nextActive) return session
                    listChanged = true
                    return {
                      ...session,
                      active: nextActive,
                      ...(nextActive && session.status !== "waiting"
                        ? { status: "working" as const }
                        : session.status === "working"
                          ? { status: "idle" as const }
                          : {}),
                    }
                  })
                  if (!listChanged) return [key, list]
                  changed = true
                  return [key, { ...list, sessions }]
                }),
              )
              return changed ? { sessionsByProject } : {}
            })
            for (const sessionId of active)
              if (
                findCachedSession(
                  {
                    ...sidebarStore.getState(),
                    selectedSession: get().selectedSession,
                  },
                  sessionId,
                ) !== undefined
              )
                preloadRunningSession(sessionId)
          })
          client.subscribeToQueueChanges((sessionId) => {
            if (getAppRpcClient(get().apiBase) !== client) return
            if (get().selection.sessionId === sessionId)
              queueReads.notification = get().refreshQueuedInputs()
          })
        }
        await Promise.all([
          sidebarStore.getState().loadSidebar(),
          providersStore.getState().loadProviders(),
          sidebarStore.getState().loadProjects(),
        ])
        const currentProject = sidebarStore.getState().currentProject
        const loaded = await sidebarStore
          .getState()
          .loadSessions(currentProject)
        if (
          !loaded ||
          get().sessionSelectionIntentRevision !== intentRevision
        ) {
          return
        }
        const admissions = inputRecoveryMemory.listAdmissionsForApiBase(
          get().apiBase,
        )
        const superseded = new Set(
          admissions.flatMap((admission) =>
            admission.supersedesRequestId === undefined
              ? []
              : [admission.supersedesRequestId],
          ),
        )
        for (const admission of admissions) {
          if (superseded.has(admission.requestId))
            inputRecoveryMemory.acknowledgeAdmission(admission)
        }
        const pending = admissions
          .filter((admission) => !superseded.has(admission.requestId))
          .at(-1)
        if (pending !== undefined) {
          let missing = pending.sessionId === firstInputDraftSessionId
          if (!missing) {
            try {
              await client.request("session/read", {
                sessionId: pending.sessionId,
              })
              if (get().sessionSelectionIntentRevision !== intentRevision)
                return
              await get().selectSession(pending.sessionId)
              return
            } catch (error) {
              if (
                !(error instanceof ApiRequestError) ||
                error.code !== "not_found"
              ) {
                throw error
              }
              missing = true
            }
          }
          if (
            missing &&
            get().sessionSelectionIntentRevision === intentRevision
          ) {
            closeStream()
            set({
              selection: {},
              selectedSession: undefined,
              execution: createExecutionViewState(),
              queuedItems: [],
              promptDraft: inputAttachmentOwnership.resolveDraft(
                get().apiBase,
                pending.content,
              ),
              promptExcerpts: pending.content.references ?? [],
              recoveredAdmission: pending,
            })
            return
          }
        }
        const rememberedSession = readActiveSessionRecord()
        if (rememberedSession?.kind === "engine") {
          const fallback = sidebarStore
            .getState()
            .sessionsByProject[sessionListKey(currentProject)]?.sessions.at(0)
          return fallback && "engineId" in fallback ? fallback : undefined
        }
        if (rememberedSession?.kind === "native") {
          try {
            const response = await client.request("session/read", {
              sessionId: rememberedSession.sessionId,
            })
            if (get().sessionSelectionIntentRevision !== intentRevision) return
            if (!response.session.archived) {
              await get().selectSession(rememberedSession.sessionId)
              return
            }
          } catch (error) {
            if (
              !(error instanceof ApiRequestError) ||
              error.code !== "not_found"
            ) {
              throw error
            }
          }
          writeActiveSessionRecord(undefined)
        }
        const session = sidebarStore
          .getState()
          .sessionsByProject[sessionListKey(currentProject)]?.sessions.at(0)
        if (session) {
          if ("engineId" in session) return session
          await get().selectSession(session.id)
          return
        }
        closeStream()
        set({
          selection: {},
          selectedSession: undefined,
          execution: createExecutionViewState(),
          queuedItems: [],
        })
      },

      clearSessionSelection: (input) => {
        overlayStore.setState({
          settingsSection: undefined,
          commandPanel: undefined,
        })
        parkSelectedStream()
        set((state) => {
          sidebarStore.setState({
            currentProject:
              input === undefined
                ? sidebarStore.getState().currentProject
                : input.projectId,
          })
          return {
            sessionDrafts: stashSessionDraft(state),
            selection: {},
            threadId: input?.threadId ?? state.newSessionThreadId,
            newSessionThreadId: input?.threadId ?? state.newSessionThreadId,
            selectedSession: undefined,
            execution: createExecutionViewState(),
            queuedItems: [],
            sessionSkills: [],
            sessionSkillsError: undefined,
            promptDraft:
              state.selection.sessionId === undefined
                ? state.promptDraft
                : state.newSessionPrompt,
            promptExcerpts:
              state.selection.sessionId === undefined
                ? state.promptExcerpts
                : state.newSessionExcerpts,
            hydratingSessionId: undefined,
            message: undefined,
            messageKind: undefined,
            sessionSelectionIntentRevision:
              state.sessionSelectionIntentRevision + 1,
          }
        })
      },

      startNewSession: (projectId = sidebarStore.getState().currentProject) => {
        const unsent = get().unsentSessionByProject[unsentProjectKey(projectId)]
        if (unsent !== undefined) {
          if (get().selection.sessionId === unsent) {
            set((state) => ({
              composerFocusRevision: state.composerFocusRevision + 1,
            }))
            return
          }
          // The created session still owns the unsent composer. Return to it
          // instead of opening a blank draft and orphaning the text.
          void get().selectSession(unsent)
          return
        }
        if (
          get().selection.sessionId === undefined &&
          sidebarStore.getState().currentProject === projectId
        ) {
          overlayStore.setState({
            settingsSection: undefined,
            commandPanel: undefined,
          })
          set((state) => ({
            composerFocusRevision: state.composerFocusRevision + 1,
          }))
          return
        }
        const state = get()
        overlayStore.setState({
          settingsSection: undefined,
          commandPanel: undefined,
        })
        parkSelectedStream()
        writeActiveSessionRecord(undefined)
        sidebarStore.setState({
          currentProject: projectId,
        })
        set({
          sessionDrafts: stashSessionDraft(state),
          selection: {},
          threadId: state.newSessionThreadId,
          selectedSession: undefined,
          execution: createExecutionViewState(),
          queuedItems: [],
          hydratingSessionId: undefined,
          historyBefore: undefined,
          message: undefined,
          messageKind: undefined,
          sessionSkills: [],
          promptExcerpts:
            state.selection.sessionId === undefined
              ? state.promptExcerpts
              : state.newSessionExcerpts,
          promptDraft:
            state.selection.sessionId === undefined
              ? state.promptDraft
              : state.newSessionPrompt,
          sessionSelectionIntentRevision:
            state.sessionSelectionIntentRevision + 1,
          composerFocusRevision: state.composerFocusRevision + 1,
        })
        loadDraftSkills(projectId)
      },

      setNewSessionProject: (projectId) => {
        const state = get()
        if (sidebarStore.getState().currentProject === projectId) return
        sidebarStore.setState({
          currentProject: projectId,
        })
        set({
          sessionSelectionIntentRevision:
            state.sessionSelectionIntentRevision + 1,
        })
        if (state.selection.sessionId === undefined) loadDraftSkills(projectId)
        setClientState("activeProject", projectId ?? "")
      },

      createSession: async (title) => {
        if (pendingCreateIntents.has(get().sessionSelectionIntentRevision))
          return
        let createdId: string | undefined
        const threadId = get().threadId
        const intentRevision = get().sessionSelectionIntentRevision + 1
        pendingCreateIntents.add(intentRevision)
        set({ sessionSelectionIntentRevision: intentRevision })
        await runTask(
          async () => {
            const project = sidebarStore
              .getState()
              .projects.find(
                (candidate) =>
                  candidate.id === sidebarStore.getState().currentProject,
              )
            const firstRoot = project?.roots[0]
            const response = await getAppRpcClient(get().apiBase).request(
              "session/create",
              {
                ...(title === undefined ? {} : { title }),
                ...(project === undefined ? {} : { projectId: project.id }),
                ...(firstRoot === undefined
                  ? {}
                  : { workingDirectory: firstRoot }),
              },
            )

            if (get().sessionSelectionIntentRevision !== intentRevision) {
              // Creation succeeded after its draft was abandoned. The session
              // has no owner; discard it through the same API as explicit delete.
              if (get().selection.sessionId !== response.session.id) {
                try {
                  await getAppRpcClient(get().apiBase).request(
                    "session/delete",
                    {
                      sessionId: response.session.id,
                    },
                  )
                } catch (error) {
                  set({
                    message: `Could not remove abandoned conversation ${response.session.id}: ${errorMessage(error, "Request failed.")}`,
                  })
                }
              }
              return
            }
            if (
              project !== undefined &&
              sidebarStore.getState().collapsedProjects[project.id] === true
            ) {
              const collapsedProjects = {
                ...sidebarStore.getState().collapsedProjects,
              }
              delete collapsedProjects[project.id]
              sidebarStore.setState({ collapsedProjects })
              persistCollapsedProjects(collapsedProjects)
            }
            createdId = response.session.id
            unpublishedSessionIds.add(createdId)
            const draftModel = get().draftModelSelection
            if (draftModel !== undefined) {
              const modelSelections = {
                ...get().modelSelections,
                [createdId]: draftModel,
              }
              set({ modelSelections })
              persistModelSelections(modelSelections)
            }
            // Reads started before creation must not replace the new local row
            // with an earlier snapshot that cannot contain this session.
            const listKeys = new Set([
              sessionListKey(response.session.projectId),
              sessionListKey(undefined),
            ])
            for (const key of listKeys)
              sessionListRevisions[key] = (sessionListRevisions[key] ?? 0) + 1
            set((state) => {
              const projectKey = unsentProjectKey(response.session.projectId)
              const listKey = sessionListKey(response.session.projectId)
              const sessionsByProject = {
                ...sidebarStore.getState().sessionsByProject,
              }
              for (const key of listKeys) {
                const list = sessionsByProject[key]
                if (list === undefined && key !== listKey) continue
                const sessions = list?.sessions ?? []
                sessionsByProject[key] = {
                  ...(list ?? { initialPagePending: true }),
                  loading: false,
                  sessions: sessions.some(
                    (entry) => entry.id === response.session.id,
                  )
                    ? sessions
                    : [response.session, ...sessions],
                }
              }
              sidebarStore.setState({
                sessionsByProject,
              })
              return {
                newSessionPrompt: undefined,
                newSessionExcerpts: [],
                newSessionThreadId:
                  state.newSessionThreadId === threadId
                    ? createDraftThreadId()
                    : state.newSessionThreadId,
                unsentSessionByProject: {
                  ...state.unsentSessionByProject,
                  [projectKey]: response.session.id,
                },
                sessionThreadIds: {
                  ...state.sessionThreadIds,
                  [response.session.id]: threadId,
                },
              }
            })
            const draftAtCreation =
              get().selection.sessionId === undefined &&
              get().threadId === threadId
                ? get().promptDraft
                : undefined
            const excerptsAtCreation =
              get().selection.sessionId === undefined &&
              get().threadId === threadId
                ? get().promptExcerpts
                : []
            const parkedDrafts = stashSessionDraft(get())
            const selection = activateSession(response.session.id)
            set({
              selectedSession: response.session,
              historyBefore: undefined,
              execution: reduceExecutionView(createExecutionViewState(), {
                type: "durable",
                event: response.event,
              }),
              sessionSkills: [],
              ...takeSessionDraft(parkedDrafts, response.session.id),
              ...(draftAtCreation === undefined
                ? {}
                : { promptDraft: draftAtCreation }),
              promptExcerpts: excerptsAtCreation,
            })
            connectEvents(selection, response.event.seq)
            loadSessionSkills(response.session.id)
          },
          () => get().sessionSelectionIntentRevision === intentRevision,
          true,
          false,
        )
        pendingCreateIntents.delete(intentRevision)
        return createdId
      },

      resetSessionHistory: (sessionId, options) => {
        if (sessionId === undefined) {
          const state = get()
          const prefix = `${state.apiBase}\0`
          const sessions = new Set([
            ...Object.keys(state.sessionHistoryRevisions),
            ...Object.keys(state.sessionThreadIds),
            ...Object.keys(state.sessionDrafts),
            ...Object.keys(state.pendingSteers),
            ...Object.values(sidebarStore.getState().sessionsByProject).flatMap(
              (list) =>
                list.sessions.flatMap((session) =>
                  "engineId" in session ? [] : [session.id],
                ),
            ),
            ...summarySnapshots.keys(),
            ...summaryReadRevisions.keys(),
            ...[
              ...get().streamCache.executionViews.keys(),
              ...recoveredDrafts.keys(),
            ]
              .filter((key) => key.startsWith(prefix))
              .map((key) => key.slice(prefix.length)),
            ...inputRecoveryMemory
              .listAdmissionsForApiBase(state.apiBase)
              .map((admission) => admission.sessionId)
              .filter((id) => id !== firstInputDraftSessionId),
            ...(state.selection.sessionId === undefined
              ? []
              : [state.selection.sessionId]),
          ])
          // Reconnection is not evidence that a rollout changed. Replay from 0,
          // retaining submission ownership until its new snapshot identifies it.
          for (const id of sessions)
            get().resetSessionHistory(id, { preserveRecovery: true })
          return
        }
        const state = get()
        if (options?.preserveRecovery) {
          const key = executionViewKey(state.apiBase, sessionId)
          if (!recoveryRollouts.has(key))
            recoveryRollouts.set(
              key,
              (state.selectedSession?.id === sessionId
                ? state.selectedSession
                : (get().streamCache.executionViews.get(key)?.selectedSession ??
                  findSessionSummary(sidebarStore.getState(), sessionId))
              )?.rolloutId,
            )
        }
        invalidateSessionHistory(
          state.apiBase,
          sessionId,
          options?.preserveRecovery,
        )
        if (get().selection.sessionId !== sessionId) {
          // The reconnect page supplies background summaries. A targeted
          // history reset still needs its own read without reloading the page.
          if (options?.preserveRecovery) return
          if (
            findCachedSession(
              {
                ...sidebarStore.getState(),
                selectedSession: get().selectedSession,
              },
              sessionId,
            ) === undefined
          )
            return
          const apiBase = get().apiBase
          const historyAtRead = historyRevision(apiBase, sessionId)
          const revision = summaryReadRevisions.get(sessionId)
          const presentationRevision = revisions.sidebarReadRevision
          const isCurrent = () =>
            get().apiBase === apiBase &&
            historyRevision(apiBase, sessionId) === historyAtRead &&
            summaryReadRevisions.get(sessionId) === revision &&
            revisions.sidebarReadRevision === presentationRevision
          void runTask(
            async () => {
              const response = await getAppRpcClient(apiBase).request(
                "session/summary",
                { sessionId },
              )
              if (!isCurrent()) return
              const goal = goalSnapshots.get(sessionId)
              const summary =
                goal === undefined ? response : withGoal(response, goal.goal)
              summarySnapshots.set(sessionId, summary)
              sidebarStore.setState((sidebar) => ({
                sessionsByProject: replaceSessionSummaryInLists(
                  sidebar.sessionsByProject,
                  summary,
                ),
              }))
            },
            isCurrent,
            false,
            false,
            { preserveInputRecoveryNotice: true },
          )
          return
        }
        closeStream()
        set((state) => ({
          sessionSelectionIntentRevision:
            state.sessionSelectionIntentRevision + 1,
          execution: createExecutionViewState(),
          selectedSession: undefined,
          historyBefore: undefined,
          queuedItems: [],
          hydratingSessionId: sessionId,
          restoringModelSelectionFor: undefined,
        }))
        const selection = currentSelection()
        if (selection)
          connectEvents(
            selection,
            0,
            false,
            options?.preserveRecovery ? state.execution : undefined,
          )
      },

      revertSession: async (atInputId, reason, content) => {
        const current = currentSelection()
        if (!current) return
        const key = `revert:${current.sessionId}`
        if (get().inFlightActions.has(key)) return
        const intentRevision = get().sessionSelectionIntentRevision + 1
        const sourceSelection = { ...current, revision: intentRevision }
        const state = get()
        const sourceModelSelection = resolveEffectiveModel({
          sessionCurrent: state.modelSelections[sourceSelection.sessionId],
          userPreference: providersStore.getState().userPreference,
          defaultProvider: providersStore.getState().defaultProvider,
          defaultModel: providersStore.getState().defaultModel,
        })
        set((state) => ({
          inFlightActions: new Set(state.inFlightActions).add(key),
          sessionSelectionIntentRevision: intentRevision,
        }))

        const completed = await runTask(
          async () => {
            const response = await getAppRpcClient(current.apiBase).request(
              "session/revert",
              {
                sessionId: sourceSelection.sessionId,
                atInputId,
                reason,
                ...(content === undefined
                  ? {}
                  : {
                      content,
                    }),
                ...(reason !== "edit" || sourceModelSelection === undefined
                  ? {}
                  : { modelSelection: sourceModelSelection }),
              },
            )
            if (get().apiBase !== current.apiBase) return
            invalidateSessionHistory(current.apiBase, current.sessionId)
            const goal = goalSnapshots.get(current.sessionId)
            const session =
              goal === undefined
                ? response.session
                : withGoal(response.session, goal.goal)
            summarySnapshots.set(current.sessionId, session)
            sidebarStore.setState((sidebar) => ({
              sessionsByProject: replaceSessionSummaryInLists(
                sidebar.sessionsByProject,
                session,
              ),
            }))
            // Navigation may have parked the old transcript while the server
            // rewrote it. Invalidate it even when another session is now open.
            if (get().selection.sessionId !== current.sessionId) return
            closeStream()
            set((state) => ({
              sessionSelectionIntentRevision:
                state.sessionSelectionIntentRevision + 1,
              selectedSession: session,
              historyBefore: undefined,
              queuedItems: [],
              restoringModelSelectionFor: undefined,
              execution: createExecutionViewState(session),
              composerFocusRevision: state.composerFocusRevision + 1,
            }))
            const selection = currentSelection()
            if (!selection) return
            connectEvents(selection, session.seq)
            loadSessionSkills(current.sessionId)
          },
          () => get().sessionSelectionIntentRevision === intentRevision,
        )

        // The revert intent invalidated the old stream. A failed edit keeps the
        // source conversation open and catches up events received in the meantime.
        const historyWasReset = pendingHistoryResets.delete(current.sessionId)
        if (!completed) {
          if (historyWasReset) get().resetSessionHistory(current.sessionId)
          else if (isCurrentSelection(sourceSelection))
            connectEvents(sourceSelection, get().execution.lastSeq)
        }

        set((state) => {
          const inFlightActions = new Set(state.inFlightActions)
          inFlightActions.delete(key)
          return { inFlightActions }
        })
      },

      deleteSession: async (sessionId, scope) => {
        const key = `delete:${sessionId}`
        if (get().inFlightActions.has(key)) return
        set((state) => ({
          inFlightActions: new Set(state.inFlightActions).add(key),
        }))
        try {
          await sidebarStore
            .getState()
            .runSessionDelete(sessionId, async () => {
              await getAppRpcClient(get().apiBase).request("session/delete", {
                sessionId,
                ...(scope && { scope }),
              })
              const removedThreadId =
                get().sessionThreadIds[sessionId] ?? sessionId
              useWorkspaceStore.getState().removeSession(removedThreadId)
              removeThreadScope(removedThreadId)
              removeThreadScope(`${get().apiBase}:${removedThreadId}`)
              const viewKey = executionViewKey(get().apiBase, sessionId)
              get().streamCache.backgroundStreams.drop(viewKey)
              get().streamCache.executionViews.delete(viewKey)
              releaseUnsentSession(sessionId)
              unpublishedSessionIds.delete(sessionId)
              if (get().selection.sessionId === sessionId) {
                closeStream()
                set((state) => {
                  const sessionDrafts = { ...state.sessionDrafts }
                  delete sessionDrafts[sessionId]
                  return {
                    selection: {},
                    threadId: state.newSessionThreadId,
                    sessionThreadIds: Object.fromEntries(
                      Object.entries(state.sessionThreadIds).filter(
                        ([id]) => id !== sessionId,
                      ),
                    ),
                    sessionSelectionIntentRevision:
                      state.sessionSelectionIntentRevision + 1,
                    selectedSession: undefined,
                    execution: createExecutionViewState(),
                    queuedItems: [],
                    historyBefore: undefined,
                    promptDraft: state.newSessionPrompt,
                    promptExcerpts: state.newSessionExcerpts,
                    sessionSkills: [],
                    sessionDrafts,
                  }
                })
              } else if (
                get().sessionDrafts[sessionId] !== undefined ||
                get().sessionThreadIds[sessionId] !== undefined
              ) {
                set((state) => {
                  const sessionDrafts = { ...state.sessionDrafts }
                  delete sessionDrafts[sessionId]
                  return {
                    sessionDrafts,
                    sessionThreadIds: Object.fromEntries(
                      Object.entries(state.sessionThreadIds).filter(
                        ([id]) => id !== sessionId,
                      ),
                    ),
                  }
                })
              }
            })
        } finally {
          set((state) => {
            const inFlightActions = new Set(state.inFlightActions)
            inFlightActions.delete(key)
            return { inFlightActions }
          })
        }
      },

      selectSession: async (sessionId, suppliedSummary) => {
        if (
          get().selection.sessionId === sessionId &&
          (get().stream !== undefined || get().hydratingSessionId === sessionId)
        )
          return
        overlayStore.setState({
          settingsSection: undefined,
          commandPanel: undefined,
        })
        const summary =
          suppliedSummary ??
          findSessionSummary(sidebarStore.getState(), sessionId)
        if (suppliedSummary !== undefined) {
          const key = sessionListKey(suppliedSummary.projectId, {
            ...(suppliedSummary.sectionId === undefined
              ? {}
              : { sectionId: suppliedSummary.sectionId }),
            ...(suppliedSummary.archived ? { archived: true } : {}),
          })
          sidebarStore.setState((sidebar) => {
            const list = sidebar.sessionsByProject[key]
            const sessions = list?.sessions ?? []
            return {
              sessionsByProject: {
                ...sidebar.sessionsByProject,
                [key]: {
                  ...(list ?? { initialPagePending: true }),
                  sessions: sessions.some(
                    (entry) => entry.id === suppliedSummary.id,
                  )
                    ? sessions.map((entry) =>
                        entry.id === suppliedSummary.id
                          ? suppliedSummary
                          : entry,
                      )
                    : [suppliedSummary, ...sessions],
                },
              },
              collapsedProjects: Object.fromEntries(
                Object.entries(sidebar.collapsedProjects).filter(
                  ([id]) => id !== suppliedSummary.projectId,
                ),
              ),
            }
          })
          persistCollapsedProjects(sidebarStore.getState().collapsedProjects)
          if (suppliedSummary.sectionId && !suppliedSummary.archived)
            sidebarStore
              .getState()
              .setSectionOpen(suppliedSummary.sectionId, true)
        }
        if (get().selection.sessionId === undefined)
          set({
            newSessionPrompt: get().promptDraft,
            newSessionExcerpts: get().promptExcerpts,
            newSessionThreadId: get().threadId,
          })
        if (summary !== undefined) {
          sidebarStore.setState({ currentProject: summary.projectId })
          setClientState("activeProject", summary.projectId ?? "")
        }
        writeActiveSessionRecord({ kind: "native", sessionId })
        parkSelectedStream()
        const key = executionViewKey(get().apiBase, sessionId)
        const storedView = get().streamCache.executionViews.get(key)
        const isOutdated =
          storedView !== undefined &&
          summary !== undefined &&
          ((storedView.selectedSession !== undefined &&
            summary.rolloutId !== storedView.selectedSession.rolloutId) ||
            (summary.latestCompletionSeq ?? 0) > storedView.execution.lastSeq)
        const needsAdmissionHistory =
          storedView?.historyBefore !== undefined &&
          [
            ...inputRecoveryMemory.listAdmissionsForSession(
              get().apiBase,
              sessionId,
            ),
            ...inputRecoveryMemory.readSteers(get().apiBase, sessionId),
          ].some(
            ({ requestId }) =>
              !storedView.execution.admittedRequestIds[requestId],
          )
        const cached =
          storedView !== undefined &&
          // A background stream can reopen before its refreshed sidebar page.
          // Do not bypass snapshot reconciliation by activating it early.
          !recoveryRollouts.has(key) &&
          get().streamCache.backgroundStreams.get(key)?.ready() === true &&
          storedView.execution.lastSeq > 0 &&
          !isOutdated &&
          !needsAdmissionHistory
            ? storedView
            : undefined
        if (cached === undefined) get().streamCache.backgroundStreams.drop(key)
        const retained =
          cached === undefined
            ? undefined
            : get().streamCache.backgroundStreams.take(key)
        get().streamCache.executionViews.delete(key)
        queueReads.revision += 1
        const selection = {
          revision: get().sessionSelectionIntentRevision + 1,
          sessionId,
          apiBase: get().apiBase,
          historyRevision: historyRevision(get().apiBase, sessionId),
        }
        set((state) => ({
          sessionSelectionIntentRevision: selection.revision,
          selection: { sessionId },
          threadId: state.sessionThreadIds[sessionId] ?? sessionId,
          restoringModelSelectionFor:
            retained === undefined &&
            state.modelSelections[sessionId] === undefined
              ? sessionId
              : undefined,
          hydratingSessionId: cached ? undefined : sessionId,
          historyBefore: cached?.historyBefore,
          message: undefined,
          messageKind: undefined,
          execution: cached?.execution ?? createExecutionViewState(),
          selectedSession: retainedSessionDetail(
            cached?.selectedSession,
            summary,
          ),
          queuedItems: cached?.queuedItems ?? [],
          sessionSkills: [],
          ...takeSessionDraft(stashSessionDraft(state), sessionId),
        }))
        if (retained !== undefined) retained.activate(selection.revision)
        else connectEvents(selection, 0)
        void get().refreshQueuedInputs()
        loadSessionSkills(sessionId)
      },
    }
  })
  if (!sidebar) throw new Error("Session store did not initialize navigation.")
  subscribeClientState((changedKeys) => {
    if (changedKeys !== undefined && !changedKeys.has("modelSelections")) return
    const nextSelections = readSavedModelSelections()
    if (
      JSON.stringify(session.getState().modelSelections) !==
      JSON.stringify(nextSelections)
    ) {
      session.setState({ modelSelections: nextSelections })
    }
  })
  return { session, sidebar }
}
function retainedSessionDetail(
  detail: ApiSessionDetail | undefined,
  summary: ApiSessionSummary | undefined,
): ApiSessionDetail | undefined {
  if (detail === undefined || summary === undefined) return detail
  const {
    archived: _archived,
    sectionId: _sectionId,
    sectionPosition: _sectionPosition,
    title: _title,
    goal: _goal,
    ...base
  } = detail
  return {
    ...base,
    ...(summary.archived === undefined ? {} : { archived: summary.archived }),
    ...(summary.sectionId === undefined
      ? {}
      : { sectionId: summary.sectionId }),
    ...(summary.sectionPosition === undefined
      ? {}
      : { sectionPosition: summary.sectionPosition }),
    ...(summary.title === undefined ? {} : { title: summary.title }),
    ...(summary.goal === undefined ? {} : { goal: summary.goal }),
  }
}
