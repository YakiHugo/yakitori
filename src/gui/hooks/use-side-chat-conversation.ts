import { useEffect, useRef, useState } from "react"
import {
  acpModelDependencies,
  isAcpModelControl,
  resolveDraftControls,
  withClientBypassMode,
} from "../../protocol/acp-config.ts"
import type { ApiSkillSummary } from "../../protocol/application.ts"
import type { EngineConfigChoice } from "../../protocol/engine.ts"
import { projectEngineSession } from "../../shared/acp-execution-view.ts"
import type { ModelSelection } from "../../protocol/events.ts"
import type { InputContent, InputDraft } from "../../protocol/user-input.ts"
import type { VisualizationSelection } from "../visualization-selection.ts"
import {
  answerNativePermission,
  cancelConversationTurn,
  configureEngineSession,
  nativeQueue,
  respondToEnginePermission,
  revertNativeInput,
} from "../lib/conversation-actions.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import {
  editDraftEngineChoices,
  engineCreationChoices,
  enginePreferences,
  forgetRejectedEnginePreference,
  loadEnginePreferences,
  mergeEngineChoices,
  refreshDraftEngineCatalog,
  rememberDraftEnginePreferences,
  removeRejectedDraftChoice,
  useEngineStore,
} from "../store/engine-store.ts"
import { useProvidersStore, useSessionStore } from "../store/renderer-stores.ts"
import { resolveEffectiveModel } from "../store/session-state.ts"
import { useThreadScopeState } from "../store/thread-scope-store.ts"
import type { WorkspaceTab } from "../store/workspace-store.ts"
import { nativeRouteError, useInputRoutePreview } from "./use-composer-route.ts"
import { useVisibleSessionRead } from "./use-session-read.ts"
import { useSideChatSubmission } from "./use-side-chat-submission.ts"
import { useSideSession } from "./use-side-session.ts"

const emptySkills: readonly ApiSkillSummary[] = []

export function useSideChatConversation({
  tab,
  cwd,
  apiBase,
  active,
}: Readonly<{
  tab: Extract<WorkspaceTab, { kind: "chat" }>
  cwd: string | undefined
  apiBase: string
  active: boolean
}>) {
  const { t } = useTranslation()
  const client = getAppRpcClient(apiBase)
  const { sessionId, sourceSessionId } = tab
  const engineId = tab.origin?.engineId
  const projectId = tab.origin?.projectId
  const session = useSideSession(
    client,
    sourceSessionId ? sessionId : undefined,
    engineId,
  )
  const { native, external, engine, view, completionSeq } = session
  const [error, setError] = useState<string>()
  const [stopping, setStopping] = useState<string>()
  const [reverting, setReverting] = useState(false)
  const revertingRef = useRef(false)
  // The draft inherits its model when the tab opens, before the fork exists.
  const [selection, setSelection] = useState<ModelSelection | undefined>(() => {
    if (sessionId || engineId) return undefined
    const state = useSessionStore.getState()
    const { userPreference, defaultModel, defaultProvider } =
      useProvidersStore.getState()
    return resolveEffectiveModel({
      sessionCurrent: sourceSessionId
        ? state.modelSelections[sourceSessionId]
        : state.draftModelSelection,
      userPreference,
      defaultModel,
      defaultProvider,
    })
  })
  const sessionSkills = useSessionStore((state) =>
    engineId ? emptySkills : state.sessionSkills,
  )
  const selectedModel = selection ?? native?.currentModel
  const preview = useInputRoutePreview(
    engineId ? undefined : selectedModel,
    tab.draft.attachments.some((file) => file.mediaType !== "application/pdf"),
    engineId ? undefined : sessionId,
    completionSeq,
  )
  const descriptor = useEngineStore((state) =>
    state.engines.find((entry) => entry.id === engineId),
  )
  const draftLoading = useEngineStore(
    (state) => !!engineId && state.catalogRefreshing.has(engineId),
  )
  const preferences = useEngineStore((state) =>
    engineId && !sourceSessionId ? state.enginePreferences : undefined,
  )
  const [overrides, setOverrides] = useThreadScopeState<
    readonly EngineConfigChoice[]
  >(`${apiBase}:${tab.id}`, "engine.draftConfig", [])
  const [parentConfig, setParentConfig] = useState(() => {
    const state = useEngineStore.getState()
    return sourceSessionId && sourceSessionId === state.snapshot?.session.id
      ? {
          controls: (state.view ?? projectEngineSession(state.snapshot)).chrome
            .controls,
          permissionMode: state.snapshot.session.selectedPermissionMode,
        }
      : undefined
  })
  useEffect(() => {
    if (!engineId || sessionId) return
    if (!sourceSessionId) loadEnginePreferences(engineId, projectId)
    void refreshDraftEngineCatalog(engineId)
  }, [engineId, sessionId, projectId, sourceSessionId])
  useEffect(() => {
    if (!engineId || sessionId || !sourceSessionId || parentConfig) return
    let active = true
    void client
      .request("engineSession/read", { sessionId: sourceSessionId })
      .then(
        (snapshot) => {
          if (active)
            setParentConfig({
              controls: projectEngineSession(snapshot).chrome.controls,
              permissionMode: snapshot.session.selectedPermissionMode,
            })
        },
        (error: unknown) => {
          if (active) setError(String(error))
        },
      )
    return () => {
      active = false
    }
  }, [client, engineId, sessionId, sourceSessionId, parentConfig])
  const catalog = descriptor?.catalog
  const parentControls =
    parentConfig &&
    (descriptor?.clientPermissionModes
      ? withClientBypassMode(parentConfig.controls, parentConfig.permissionMode)
      : parentConfig.controls)
  const parentModel = parentControls?.find(isAcpModelControl)
  const draftCatalog = parentControls
    ? {
        controls: parentControls,
        modelOptions: {
          ...catalog?.modelOptions,
          ...(parentModel
            ? { [parentModel.value]: acpModelDependencies(parentControls) }
            : {}),
        },
      }
    : catalog
  const defaults =
    parentControls?.map(({ id, value }) => ({
      configId: id,
      value,
      explicit: false,
    })) ??
    (descriptor && preferences
      ? enginePreferences(descriptor, projectId, preferences)
      : [])
  const config = mergeEngineChoices(defaults, overrides)
  const activeTurnId = view?.activeTurnId
  const sideReadSeq = Math.max(
    completionSeq ?? 0,
    external?.session.sideActivity?.latestCompletionSeq ?? 0,
    external?.session.sideActivity?.latestFailureSeq ?? 0,
  )
  useVisibleSessionRead(
    sessionId,
    native?.rolloutId ?? external?.session.sideActivity?.rolloutId,
    sideReadSeq > 0 ? sideReadSeq : undefined,
    active,
  )
  const submission = useSideChatSubmission({
    tab,
    cwd,
    apiBase,
    rolloutId: native?.rolloutId,
    client,
    selectedModel,
    activeTurnId,
    routeError: nativeRouteError(preview, t),
    view,
    queued: session.queued,
    external,
    config: sourceSessionId
      ? config
      : engineCreationChoices(descriptor, config),
    onRejectedConfig: (cause) => {
      setOverrides((choices) => removeRejectedDraftChoice(choices, cause))
      if (engineId && !sourceSessionId)
        forgetRejectedEnginePreference(engineId, projectId, cause)
    },
  })
  const isStopping = !!activeTurnId && activeTurnId === stopping
  const onEditInput = async (atInputId: string, content: InputContent) => {
    if (!sessionId || engineId || revertingRef.current || submission.pending)
      return
    revertingRef.current = true
    setReverting(true)
    setError(undefined)
    try {
      const revised = await revertNativeInput(client, {
        sessionId,
        atInputId,
        reason: "edit",
        content,
        modelSelection: selectedModel,
      })
      if (session.latestRolloutId() !== revised.rolloutId) session.resync()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      revertingRef.current = false
      setReverting(false)
    }
  }
  const onCancel = async () => {
    if (!sessionId || !activeTurnId || isStopping) return
    setError(undefined)
    setStopping(activeTurnId)
    try {
      await cancelConversationTurn(
        client,
        engineId ? "engine" : "native",
        sessionId,
        activeTurnId,
      )
    } catch (cause) {
      setError(String(cause))
      setStopping(undefined)
    }
  }

  const queueAction = async (operation: Promise<unknown>) => {
    setError(undefined)
    try {
      await operation
      return true
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      return false
    }
  }
  const queue =
    !engineId && sessionId && session.queued[0]?.sessionId === sessionId
      ? nativeQueue(client, sessionId)
      : undefined
  const pane = engineId
    ? {
        kind: "engine" as const,
        engineId,
        session: external?.session,
        descriptor,
        view: engine,
        queue: external?.queue,
        draftControls:
          draftCatalog && resolveDraftControls(draftCatalog, config),
        draftCommands: catalog?.commands,
        draftLoading,
        onConfigure: async (configId: string, value: string) => {
          setError(undefined)
          if (!sessionId) {
            const change = { configId, value, explicit: true }
            const edited = editDraftEngineChoices(draftCatalog, config, change)
            setOverrides(edited.filter(({ explicit }) => explicit))
            if (!sourceSessionId && descriptor)
              rememberDraftEnginePreferences(
                descriptor,
                projectId,
                edited,
                change,
              )
            return
          }
          try {
            await configureEngineSession(client, { sessionId, configId, value })
          } catch (cause) {
            setError(String(cause))
          }
        },
        onRespondPermission: async (
          turnId: string,
          requestId: string,
          optionId: string,
        ) => {
          if (!sessionId) return
          setError(undefined)
          try {
            await respondToEnginePermission(client, {
              sessionId,
              turnId,
              requestId,
              optionId,
            })
          } catch (cause) {
            setError(String(cause))
          }
        },
        onAcknowledgeRequest: async (requestId: string) => {
          if (!sessionId) return
          setError(undefined)
          try {
            await client.request("engineSession/acknowledgeRequest", {
              sessionId,
              requestId,
            })
          } catch (cause) {
            setError(String(cause))
          }
        },
      }
    : {
        kind: "native" as const,
        queue: queue
          ? {
              queued: session.queued,
              cancelQueuedInput: (inputId: string) =>
                queueAction(queue.cancel(inputId)),
              startQueuedInput: (inputId: string) =>
                queueAction(queue.start(inputId)),
              reorderQueuedInputs: (inputIds: readonly string[]) =>
                queueAction(queue.reorder(inputIds)),
              updateQueuedInput: async (inputId: string, draft: InputDraft) => {
                const item = session.queued.find(
                  (entry) => entry.id === inputId,
                )
                if (!item) return false
                return queueAction(queue.update(item, draft))
              },
            }
          : undefined,
        historyRevision: session.historyRevision,
        rolloutId: native?.rolloutId,
        history: session.history,
        loadTurnActivity: session.loadTurnActivity,
        editBusy: submission.pending || reverting,
        onEditInput,
        model: selectedModel,
        preview,
        changeModel: setSelection,
        sessionSkills,
        isResolving: session.isResolving,
        onResolve: (
          _turnId: string,
          id: string,
          behavior: "allow" | "deny",
        ) => {
          setError(undefined)
          session.updateExecution({
            type: "permission_resolving",
            permissionRequestId: id,
            behavior,
          })
          try {
            answerNativePermission(client, id, behavior)
          } catch (cause) {
            setError(String(cause))
            session.updateExecution({
              type: "permission_retry",
              permissionRequestId: id,
              behavior,
            })
          }
        },
      }
  return {
    pane,
    view,
    workspaceRoot:
      native?.workingDirectory ??
      external?.session.cwd ??
      tab.origin?.cwd ??
      cwd,
    issue: error ?? submission.error ?? session.error,
    dismissIssue: () => {
      setError(undefined)
      submission.clearError()
      session.clearError()
    },
    anchorFailed: submission.anchorFailed,
    refreshAnchor: submission.refreshAnchor,
    pending: submission.pending,
    startingInput: submission.startingInput,
    submissionBlocked:
      submission.anchorFailed ||
      reverting ||
      (!!sourceSessionId && !!sessionId && !view),
    activeTurnId,
    isStopping,
    onSubmit: (
      parts: InputDraft,
      mode?: "auto" | "queue",
      visualization?: VisualizationSelection,
    ) => {
      setError(undefined)
      void submission.submit(parts, mode, visualization)
    },
    onCancel: () => void onCancel(),
  }
}
