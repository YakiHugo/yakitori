import { useState } from "react"
import type { ModelSelection } from "../../protocol/events.ts"
import type { InputDraft } from "../../protocol/user-input.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useEngineStore } from "../store/engine-store.ts"
import { useProvidersStore, useSessionStore } from "../store/renderer-stores.ts"
import { resolveEffectiveModel } from "../store/session-state.ts"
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
  const activeTurnId = view?.activeTurnId
  useVisibleSessionRead(
    apiBase,
    sessionId,
    native?.rolloutId ?? external?.session.sideActivity?.rolloutId,
    completionSeq ?? external?.session.sideActivity?.latestCompletionSeq,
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
    external,
  })
  const isStopping = !!activeTurnId && activeTurnId === stopping
  const onCancel = async () => {
    if (!sessionId || !activeTurnId || isStopping) return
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

  const pane = engineId
    ? {
        kind: "engine" as const,
        engineId,
        session: external?.session,
        descriptor,
        view: engine,
        onConfigure: async (configId: string, value: string) => {
          if (!sessionId) return
          setError(undefined)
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
      }
    : {
        kind: "native" as const,
        history: session.history,
        loadTurnActivity: session.loadTurnActivity,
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
    anchorFailed: submission.anchorFailed,
    refreshAnchor: submission.refreshAnchor,
    pending: submission.pending,
    submissionBlocked:
      submission.anchorFailed || (!!sourceSessionId && !!sessionId && !view),
    activeTurnId,
    isStopping,
    onSubmit: (parts: InputDraft) => void submission.submit(parts),
    onCancel: () => void onCancel(),
  }
}
