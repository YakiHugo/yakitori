import { useEffect, useRef, useState } from "react"
import {
  acpModelDependencies,
  isAcpModelControl,
  resolveDraftControls,
  withClientBypassMode,
} from "../../protocol/acp-config.ts"
import type { EngineConfigChoice } from "../../protocol/engine.ts"
import { projectEngineSession } from "../../shared/acp-execution-view.ts"
import type { ModelSelection } from "../../protocol/events.ts"
import { createRequestId } from "../../protocol/request-id.ts"
import {
  type InputContent,
  type InputDraft,
  inputContent,
} from "../../protocol/user-input.ts"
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

export function useSideChatConversation({
  tab,
  cwd,
  apiBase,
  active,
  expanded,
  revealInherited,
}: Readonly<{
  tab: Extract<WorkspaceTab, { kind: "chat" }>
  cwd: string | undefined
  apiBase: string
  active: boolean
  expanded: boolean
  revealInherited(): void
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
    expanded,
    revealInherited,
  )
  const { native, external, engine, view, completionSeq } = session
  const [error, setError] = useState<string>()
  const [stopping, setStopping] = useState<string>()
  const [resolving, setResolving] = useState<string>()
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
  const [sessionSkills] = useState(() =>
    engineId ? [] : useSessionStore.getState().sessionSkills,
  )
  const selectedModel = selection ?? native?.currentModel
  const preview = useInputRoutePreview(
    engineId ? undefined : selectedModel,
    tab.draft.attachments.some((file) => file.mediaType.startsWith("image/")),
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
      const response = await client.request("session/revert", {
        sessionId,
        atInputId,
        reason: "edit",
        content,
        ...(selectedModel ? { modelSelection: selectedModel } : {}),
      })
      if (session.latestRolloutId() !== response.session.rolloutId)
        session.resync()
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
      await client.request(
        engineId ? "engineSession/cancel" : "session/turn/cancel",
        { sessionId, turnId: activeTurnId },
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
            if (
              !(await client.request("engineSession/configure", {
                sessionId,
                configId,
                value,
              }))
            )
              throw new Error("The engine did not accept this setting.")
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
            if (
              !(await client.request("engineSession/respondPermission", {
                sessionId,
                turnId,
                requestId,
                optionId,
              }))
            )
              throw new Error("The permission request is no longer pending.")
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
        queue:
          sessionId && session.queued[0]?.sessionId === sessionId
            ? {
                queued: session.queued,
                cancelQueuedInput: (inputId: string) =>
                  queueAction(
                    client.request("session/input/cancel", {
                      sessionId,
                      inputId,
                      reason: "user_cancel",
                    }),
                  ),
                startQueuedInput: (inputId: string) =>
                  queueAction(
                    client.request("session/queue/start", {
                      sessionId,
                      inputId,
                    }),
                  ),
                reorderQueuedInputs: (inputIds: readonly string[]) =>
                  queueAction(
                    client.request("session/queue/reorder", {
                      sessionId,
                      inputIds,
                    }),
                  ),
                updateQueuedInput: async (
                  inputId: string,
                  draft: InputDraft,
                ) => {
                  const item = session.queued.find(
                    (entry) => entry.id === inputId,
                  )
                  if (!item) return false
                  return queueAction(
                    client.request("session/queue/update", {
                      sessionId,
                      inputId,
                      requestId: createRequestId(),
                      content: inputContent(
                        draft,
                        item.input.content.references,
                      ),
                    }),
                  )
                },
              }
            : undefined,
        historyRevision: session.historyRevision,
        history: session.history,
        loadTurnActivity: session.loadTurnActivity,
        canEditInput: (inputId: string) => session.ownInputIds.has(inputId),
        editBusy: submission.pending || reverting,
        onEditInput,
        model: selectedModel,
        preview,
        changeModel: setSelection,
        sessionSkills,
        isResolving: (id: string) => resolving === id,
        onResolve: (
          _turnId: string,
          id: string,
          behavior: "allow" | "deny",
        ) => {
          setError(undefined)
          try {
            setResolving(id)
            client.answerPermission(id, {
              behavior,
              reason: {
                kind: behavior === "allow" ? "user_allowed" : "user_denied",
              },
            })
          } catch (cause) {
            setError(String(cause))
            setResolving(undefined)
          }
        },
      }
  const inheritedSummary = external?.session.inheritedContext?.summary
  return {
    pane,
    view,
    workspaceRoot:
      native?.workingDirectory ??
      external?.session.cwd ??
      tab.origin?.cwd ??
      cwd,
    inheritedSummary,
    hasInheritedHistory: session.hasInheritedHistory || !!inheritedSummary,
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
    onSubmit: (parts: InputDraft, mode?: "auto" | "queue") => {
      setError(undefined)
      void submission.submit(parts, mode)
    },
    onCancel: () => void onCancel(),
  }
}
