import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react"
import type {
  EngineConfigChoice,
  EngineSessionSnapshot,
} from "../../protocol/engine.ts"
import type { ModelSelection } from "../../protocol/events.ts"
import type { ExecutionView } from "../../protocol/execution-view.ts"
import type { QueuedInput } from "../../protocol/input-queue.ts"
import {
  type InputContent,
  type InputDraft,
  inputContent,
  inputContentText,
} from "../../protocol/user-input.ts"
import {
  nativeInputRoute,
  submitEngineInput,
  submitNativeInput,
} from "../conversation-submission.ts"
import { translate } from "../i18n/use-translation.ts"
import { inputAttachmentOwnership } from "../input-attachment-ownership.ts"
import {
  hasInputDraft,
  sameInputDraft,
  textInputDraft,
  trimInputDraft,
} from "../input-draft.ts"
import {
  inputRecoveryMemory,
  type PendingAdmission,
} from "../input-recovery-memory.ts"
import { ApiRequestError, type AppRpcClient } from "../lib/rpc-client.ts"
import {
  ensureDraftApprovalMode,
  isRejectedDraftConfig,
  reloadEngineDescriptors,
  selectEngineSession,
} from "../store/engine-store.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import {
  selectWorkspacePresentation,
  useWorkspaceStore,
  type WorkspaceTab,
} from "../store/workspace-store.ts"
import {
  consumeVisualizationSelection,
  isCurrentVisualizationSelection,
  selectionReferences,
  type VisualizationSelection,
} from "../visualization-selection.ts"

type ChatTab = Extract<WorkspaceTab, { kind: "chat" }>

export function useSideChatSubmission({
  tab,
  cwd,
  apiBase,
  rolloutId,
  client,
  selectedModel,
  activeTurnId,
  routeError,
  view,
  queued,
  external,
  config,
  onRejectedConfig,
}: {
  tab: ChatTab
  cwd: string | undefined
  apiBase: string
  rolloutId: string | undefined
  client: AppRpcClient
  selectedModel: ModelSelection | undefined
  activeTurnId: string | undefined
  routeError: string | undefined
  view: ExecutionView | undefined
  queued: readonly QueuedInput[]
  external: EngineSessionSnapshot | undefined
  config?: readonly EngineConfigChoice[]
  onRejectedConfig?: (error: unknown) => void
}) {
  const [pending, setPending] = useState(false)
  const [awaitingTurn, setAwaitingTurn] = useState<string>()
  const [error, setError] = useState<string>()
  const [startingInput, setStartingInput] = useState<
    Readonly<{ content: InputContent; startedAt: string }> | undefined
  >()
  const { sessionId } = tab
  const engineId = tab.origin?.engineId
  const first = useRef({
    source: tab.sourceSessionId,
    sessionId,
    engineId,
    cwd: tab.origin?.cwd ?? cwd,
    projectId: tab.origin?.projectId,
    throughSeq: tab.origin?.throughSeq,
  })
  const observedAnchor = useRef<Promise<number> | undefined>(undefined)
  const captured = useRef<
    | (Pick<ChatTab, "draft" | "excerpts"> & {
        clearedOptimistically?: boolean
        visualization: VisualizationSelection | undefined
      })
    | undefined
  >(undefined)
  const draftId = useRef(`session_${tab.id.replace(/^workspace_/, "")}`)
  const anchor = useRef<
    Promise<{ rolloutId: string; throughSeq: number }> | undefined
  >(undefined)
  const submitting = useRef(false)
  const attempt = useRef<PendingAdmission | undefined>(undefined)
  const mounted = useRef(true)
  const [anchorFailed, setAnchorFailed] = useState(false)
  const captureAnchor = useCallback(() => {
    const source = first.current
    if (!source.source || source.sessionId) return
    const failed = (cause: unknown) => {
      if (mounted.current) {
        setAnchorFailed(true)
        setError(String(cause))
      }
    }
    if (!source.engineId) {
      anchor.current = client.request("session/sideAnchor", {
        sessionId: source.source,
      })
      void anchor.current.catch(failed)
    } else if (source.throughSeq === undefined) {
      observedAnchor.current = client
        .request("engineSession/read", { sessionId: source.source })
        .then((snapshot) => snapshot.events.at(-1)?.seq ?? 0)
      void observedAnchor.current.catch(failed)
    }
  }, [client])
  useEffect(() => {
    mounted.current = true
    if (!anchor.current && !observedAnchor.current) captureAnchor()
    return () => {
      mounted.current = false
      if (!submitting.current && attempt.current) {
        inputRecoveryMemory.acknowledgeAdmission(attempt.current)
        attempt.current = undefined
      }
    }
  }, [captureAnchor])
  const finish = (request: PendingAdmission) => {
    if (attempt.current !== request) return
    if (mounted.current) setAwaitingTurn(undefined)
    inputRecoveryMemory.acknowledgeAdmission(request)
    attempt.current = undefined
    const original = captured.current
    if (original?.visualization)
      consumeVisualizationSelection(original.visualization)
    const store = useWorkspaceStore.getState()
    const current = store.tabs.find((entry) => entry.id === tab.id)
    if (
      original &&
      !original.clearedOptimistically &&
      current?.kind === "chat"
    ) {
      const exact =
        sameInputDraft(current.draft, original.draft) &&
        current.excerpts === original.excerpts
      store.updateChatDraft(
        tab.id,
        exact
          ? textInputDraft("")
          : inputAttachmentOwnership.resolveDraft(apiBase, current.draft),
        exact ? [] : current.excerpts,
      )
    }
  }
  // A durable input can precede a lost RPC response. The pane keeps the same
  // request for an explicit retry until either confirmation arrives.
  const reconcile = useEffectEvent((waitingFor: string | undefined) => {
    const request = attempt.current
    if (!request) return
    const accepted = view?.entries.find(
      (entry) =>
        entry.kind === "user_input" && entry.requestId === request.requestId,
    )
    const recorded =
      accepted?.kind === "user_input"
        ? accepted.content
        : queued.find((item) => item.input.submissionId === request.requestId)
            ?.input.content
    const receipt = external?.requests.find(
      (entry) => entry.requestId === request.requestId,
    )
    if (
      recorded !== undefined ||
      receipt?.status === "accepted" ||
      receipt?.status === "terminal" ||
      receipt?.status === "queued"
    ) {
      if (!engineId && recorded)
        inputAttachmentOwnership.promote(apiBase, request.content, recorded)
      finish(request)
      setError(undefined)
    } else if (waitingFor && view && view.activeTurnId !== waitingFor) {
      // An interrupted turn may never record a steer. Keep the original
      // draft available for an explicit retry, never forward it automatically.
      setAwaitingTurn(undefined)
      setError(
        translate(
          "Input acknowledgement is pending. It will not be sent again automatically.",
        ),
      )
    }
  })
  useEffect(() => {
    if (view || external || queued.length) reconcile(awaitingTurn)
  }, [view, queued, external, awaitingTurn])
  useEffect(() => {
    if (
      startingInput &&
      ((view?.entries.length ?? 0) > 0 || activeTurnId !== undefined)
    )
      setStartingInput(undefined)
  }, [startingInput, view, activeTurnId])
  const submit = async (
    parts: InputDraft,
    mode?: "auto" | "queue",
    visualization?: VisualizationSelection,
  ) => {
    if (
      submitting.current ||
      awaitingTurn ||
      (visualization &&
        (engineId ||
          !isCurrentVisualizationSelection(
            { apiBase, threadId: tab.id, sessionId, rolloutId },
            visualization,
          ))) ||
      routeError ||
      (!hasInputDraft(parts) && !tab.excerpts.length)
    )
      return
    submitting.current = true
    setPending(true)
    setError(undefined)
    const content = inputContent(
      parts,
      selectionReferences(tab.excerpts, visualization),
    )
    const previousAttempt = attempt.current
    if (
      !attempt.current ||
      JSON.stringify(attempt.current.content) !== JSON.stringify(content) ||
      JSON.stringify(attempt.current.modelSelection) !==
        JSON.stringify(selectedModel)
    ) {
      if (attempt.current)
        inputRecoveryMemory.acknowledgeAdmission(attempt.current)
      attempt.current = inputRecoveryMemory.reserveAdmission({
        apiBase,
        sideTabId: tab.id,
        sessionId: sessionId ?? draftId.current,
        content,
        ...(selectedModel ? { modelSelection: selectedModel } : {}),
      })
    }
    const request = attempt.current
    const startedFromDraft = !sessionId && !!first.current.engineId
    const submittedDraft = tab.draft
    const submittedExcerpts = tab.excerpts
    const restoreOptimisticDraft = () => {
      if (mounted.current) setStartingInput(undefined)
      if (!startedFromDraft) return
      const store = useWorkspaceStore.getState()
      const current = store.tabs.find((entry) => entry.id === tab.id)
      if (
        current?.kind === "chat" &&
        !hasInputDraft(current.draft) &&
        !current.excerpts.length
      )
        store.updateChatDraft(tab.id, submittedDraft, submittedExcerpts)
    }
    captured.current = {
      draft: submittedDraft,
      excerpts: submittedExcerpts,
      clearedOptimistically: startedFromDraft,
      visualization,
    }
    if (startedFromDraft) {
      setStartingInput({ content, startedAt: new Date().toISOString() })
      useWorkspaceStore
        .getState()
        .updateChatDraft(tab.id, textInputDraft(""), [])
    }
    try {
      let id = sessionId
      if (!id) {
        const source = first.current
        const location = {
          ...(source.cwd ? { cwd: source.cwd } : {}),
          ...(source.projectId ? { projectId: source.projectId } : {}),
        }
        if (source.engineId) {
          const throughSeq = source.throughSeq ?? (await observedAnchor.current)
          const choices = config?.length ? { config } : {}
          const result = source.source
            ? await client.request("engineSession/createSideChat", {
                parentSessionId: source.source,
                requestId: draftId.current,
                ...(throughSeq === undefined ? {} : { throughSeq }),
                ...choices,
              })
            : await client.request("engineSession/create", {
                engineId: source.engineId,
                requestId: draftId.current,
                ...location,
                ...choices,
              })
          const created = await ensureDraftApprovalMode(client, result, config)
          id = created.session.id
        } else {
          const boundary = await anchor.current
          const result = await client.request("session/forkSide", {
            draftId: draftId.current,
            ...(source.source ? { sourceSessionId: source.source } : {}),
            ...(boundary ? { anchor: boundary } : {}),
            ...location,
          })
          id = result.sessionId
        }
        useWorkspaceStore.getState().bindSideChat(tab.id, id)
      }
      if (engineId) {
        const result = await submitEngineInput(client, {
          sessionId: id,
          requestId: request.requestId,
          text: inputContentText(request.content),
          content: request.content,
          ...(mode === undefined ? {} : { mode }),
        })
        if (result.status === "rejected") {
          inputRecoveryMemory.acknowledgeAdmission(request)
          attempt.current = undefined
          restoreOptimisticDraft()
          setError(result.reason)
          return
        }
      } else {
        const accepted = await submitNativeInput(
          client,
          id,
          request,
          nativeInputRoute(mode, activeTurnId, "current"),
        )
        if (!("inputId" in accepted)) {
          // Routing alone does not transfer ownership of draft attachments.
          if (attempt.current === request && mounted.current)
            setAwaitingTurn(accepted.turnId)
          return
        }
        inputAttachmentOwnership.promote(apiBase, content, accepted.content)
      }
      finish(request)
      if (!first.current.source) {
        const state = useWorkspaceStore.getState()
        const selected =
          state.tabs.some(
            (entry) =>
              entry.id === tab.id &&
              entry.workspaceSessionId === state.sessionId,
          ) && selectWorkspacePresentation(state).activeId === tab.id
        state.closeTab(tab.id)
        if (selected) {
          if (engineId)
            await selectEngineSession({
              id,
              engineId,
              ...(first.current.projectId
                ? { projectId: first.current.projectId }
                : {}),
            })
          else await useSessionStore.getState().selectSession(id)
        }
      }
    } catch (cause) {
      restoreOptimisticDraft()
      if (cause instanceof ApiRequestError && cause.overloaded) {
        if (attempt.current === request && previousAttempt !== request) {
          inputRecoveryMemory.acknowledgeAdmission(request)
          attempt.current = undefined
        }
        if (mounted.current)
          setError(translate("The server is busy. Try again in a moment."))
        return
      }
      if (isRejectedDraftConfig(cause)) {
        onRejectedConfig?.(cause)
        void reloadEngineDescriptors().catch(console.error)
      }
      if (attempt.current === request && mounted.current)
        setError(String(cause))
    } finally {
      submitting.current = false
      if (mounted.current) setPending(false)
      else if (attempt.current === request)
        inputRecoveryMemory.acknowledgeAdmission(request)
    }
  }
  const autoSubmit = useEffectEvent(() => {
    void submit(trimInputDraft(tab.draft))
  })
  const submittedCommand = useRef(false)
  useEffect(() => {
    if (tab.origin?.question && !submittedCommand.current && !sessionId) {
      submittedCommand.current = true
      autoSubmit()
    }
  }, [sessionId, tab.origin?.question])
  return {
    submit,
    pending: pending || awaitingTurn !== undefined,
    startingInput,
    error,
    clearError: useCallback(() => setError(undefined), []),
    anchorFailed,
    refreshAnchor() {
      setAnchorFailed(false)
      setError(undefined)
      captureAnchor()
    },
  }
}
