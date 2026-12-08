import { MessageCirclePlus } from "lucide-react"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { acpBypassMode } from "../../protocol/acp-config.ts"
import type { ModelSelection } from "../../protocol/events.ts"
import { discardDraftAttachments } from "../composer-attachments.ts"
import { useChatInterrupt } from "../hooks/use-chat-interrupt.ts"
import { useModelRoutePreview } from "../hooks/use-model-route-preview.ts"
import { useSideChatSubmission } from "../hooks/use-side-chat-submission.ts"
import { useSideSession } from "../hooks/use-side-session.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { sameInputDraft } from "../input-draft.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useEngineStore } from "../store/engine-store.ts"
import { useProvidersStore, useSessionStore } from "../store/renderer-stores.ts"
import { useVisibleSessionRead } from "../hooks/use-session-read.ts"
import { resolveEffectiveModel } from "../store/session-state.ts"
import { removeThreadScope } from "../store/thread-scope-store.ts"
import {
  useWorkspaceStore,
  type WorkspaceTab,
} from "../store/workspace-store.ts"
import { ApprovalRequests } from "./approval-bar.tsx"
import { ApprovalPrompt } from "./approval-prompt.tsx"
import {
  type ComposerAttachmentImport,
  ComposerSurface,
} from "./composer-surface.tsx"
import { ContextWindowIndicator } from "./context-window-indicator.tsx"
import { ConversationMessages } from "./conversation-messages.tsx"
import { ConversationScopeContext } from "./conversation-scope.tsx"
import { EngineModeControls } from "./engine-mode-controls.tsx"
import { ModelSelector } from "./model-selector.tsx"
import { SessionElicitation } from "./session-elicitation.tsx"

type ChatTab = Extract<WorkspaceTab, { kind: "chat" }>
type ReadingPosition = { expanded: boolean; top: number; follow: boolean }

function readPosition(key: string): ReadingPosition {
  const saved = localStorage.getItem(key)
  if (saved) {
    try {
      const value: unknown = JSON.parse(saved)
      if (
        value &&
        typeof value === "object" &&
        "top" in value &&
        typeof value.top === "number" &&
        "follow" in value &&
        typeof value.follow === "boolean" &&
        "expanded" in value &&
        typeof value.expanded === "boolean"
      )
        return {
          top: value.top,
          follow: value.follow,
          expanded: value.expanded,
        }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
  }
  return { expanded: false, top: 0, follow: true }
}

export function SideChatPanel({
  tab,
  cwd,
  apiBase,
  active,
}: Readonly<{
  tab: ChatTab
  cwd?: string | undefined
  apiBase: string
  active: boolean
}>) {
  const { t } = useTranslation()
  const client = getAppRpcClient(apiBase)
  const sessionId = tab.sessionId
  const engineId = tab.origin?.engineId
  const storageKey = `yakitori.sideReading:${JSON.stringify([apiBase, sessionId ?? tab.id])}`
  const [position, setPosition] = useState(() => readPosition(storageKey))
  const positionRef = useRef(position)
  const viewport = useRef<HTMLDivElement>(null)
  const {
    native,
    external,
    engine,
    view,
    loadEarlier,
    loadTurnActivity,
    loading,
    error: streamError,
  } = useSideSession(
    client,
    tab.sourceSessionId ? sessionId : undefined,
    engineId,
    position.expanded,
  )
  const [error, setError] = useState<string>()
  const [configuring, setConfiguring] = useState(false)
  const [attachmentError, setAttachmentError] = useState<string>()
  const [reading, setReading] = useState(false)
  const [stopping, setStopping] = useState<string>()
  const [resolving, setResolving] = useState<string>()
  const providers = useProvidersStore((state) => state.providers)
  const [selection, setSelection] = useState<ModelSelection | undefined>(() => {
    if (sessionId || engineId) return undefined
    const state = useSessionStore.getState()
    const preferences = useProvidersStore.getState()
    return resolveEffectiveModel({
      sessionCurrent: tab.sourceSessionId
        ? state.modelSelections[tab.sourceSessionId]
        : state.draftModelSelection,
      userPreference: preferences.userPreference,
      defaultModel: preferences.defaultModel,
      defaultProvider: preferences.defaultProvider,
    })
  })
  const selectedModel = selection ?? native?.session.currentModel
  const hasImages = tab.draft.attachments.some((file) =>
    file.mediaType.startsWith("image/"),
  )
  const route = useModelRoutePreview(
    engineId ? undefined : selectedModel,
    hasImages ? { inputModalities: ["image"] } : {},
    engineId ? undefined : sessionId,
    native?.completionSeq,
  )
  const routeError =
    !engineId && route?.preview?.available === false
      ? (route.preview.rejections[0]?.message ??
        t("No connected account can run this model selection."))
      : undefined
  const engineCapabilities = useEngineStore(
    (state) =>
      state.engines.find((entry) => entry.id === engineId)?.capabilities.prompt,
  )
  const bypassPermissions = useEngineStore(
    (state) =>
      state.engines.find((entry) => entry.id === engineId)?.bypassPermissions,
  )
  const bypass = acpBypassMode(engine?.chrome.controls ?? [])
  const prompt = engine?.chrome.prompt ?? engineCapabilities
  const model = providers
    .find((provider) => provider.name === selectedModel?.provider)
    ?.models.find((model) => model.id === selectedModel?.model)
  const activeTurnId = view?.activeTurnId
  const lastDraft = useRef(tab.draft)
  lastDraft.current = tab.draft
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(
    () => () => {
      if (
        useWorkspaceStore
          .getState()
          .tabs.some((current) => current.id === tab.id)
      )
        return
      removeThreadScope(`${apiBase}:${tab.id}`)
      if (lastDraft.current.attachments.length)
        void discardDraftAttachments(
          lastDraft.current.attachments,
          apiBase,
        ).catch((cause) =>
          console.error("Could not release the closed side chat draft.", cause),
        )
    },
    [apiBase, tab.id],
  )
  const currentChat = () => {
    const current = useWorkspaceStore
      .getState()
      .tabs.find((entry) => entry.id === tab.id)
    return current?.kind === "chat" ? current : undefined
  }
  const hasMessages = (view?.entries.length ?? 0) > 0
  useEffect(() => {
    if (!sessionId) return
    return () => removeThreadScope(`side:${sessionId}`)
  }, [sessionId])
  const readSeq =
    native?.completionSeq ?? external?.session.sideActivity?.latestCompletionSeq
  const rolloutId =
    native?.session.rolloutId ?? external?.session.sideActivity?.rolloutId
  useVisibleSessionRead(apiBase, sessionId, rolloutId, readSeq, active)
  const shown = view !== undefined
  useLayoutEffect(() => {
    const element = viewport.current
    if (!active || !view || !element) return
    element.scrollTop = positionRef.current.follow
      ? element.scrollHeight
      : positionRef.current.top
  }, [active, view])
  const savePosition = (next: ReadingPosition) => {
    positionRef.current = next
    if (sessionId) localStorage.setItem(storageKey, JSON.stringify(next))
  }
  const {
    submit,
    pending,
    error: submissionError,
    anchorFailed,
    refreshAnchor,
  } = useSideChatSubmission({
    tab,
    cwd,
    apiBase,
    client,
    selectedModel,
    activeTurnId,
    routeError,
    view,
    external,
  })
  useEffect(() => {
    if (pending || shown || !sessionId)
      useWorkspaceStore
        .getState()
        .setChatRunning(tab.id, pending || !!activeTurnId)
  }, [pending, shown, sessionId, tab.id, activeTurnId])
  const configurationDisabled =
    !!activeTurnId || configuring || loading || pending
  const configure = async (configId: string, value: string) => {
    if (!sessionId || configurationDisabled) return
    setConfiguring(true)
    setError(undefined)
    try {
      const accepted = await client.request("engineSession/configure", {
        sessionId,
        configId,
        value,
      })
      if (!accepted) throw new Error("The engine did not accept this setting.")
    } catch (cause) {
      setError(String(cause))
    } finally {
      setConfiguring(false)
    }
  }
  const cancel = async () => {
    if (!sessionId || !activeTurnId || stopping === activeTurnId) return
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
  const interrupt = useChatInterrupt({
    sessionId,
    turnId: active ? activeTurnId : undefined,
    stopping: !!activeTurnId && stopping === activeTurnId,
    onInterrupt: () => void cancel(),
  })
  const importAttachments: ComposerAttachmentImport = async (
    prepare,
    validate,
  ) => {
    setReading(true)
    let release: (() => Promise<void>) | undefined
    try {
      validate?.()
      const prepared = await prepare()
      if (!prepared) return
      release = prepared.cleanup
      const attachments = await prepared.collect(sessionId)
      if (
        !mounted.current ||
        (engineId &&
          attachments.some((file) =>
            file.mediaType === "application/pdf"
              ? !prompt?.embeddedContext
              : !prompt?.image,
          ))
      ) {
        await discardDraftAttachments(attachments, apiBase)
        if (mounted.current)
          throw new Error(
            t("An attachment type is unavailable in this engine."),
          )
        return
      }
      return attachments
    } catch (cause) {
      if (mounted.current) setAttachmentError(String(cause))
    } finally {
      try {
        await release?.()
      } finally {
        if (mounted.current) setReading(false)
      }
    }
  }
  const focus = active ? (tab.composerFocusRevision ?? 0) : 0
  useEffect(() => {
    if (focus) useWorkspaceStore.getState().consumeChatFocus(tab.id, focus)
  }, [tab.id, focus])
  const inherited =
    (native?.session.inheritedThroughSeq ?? 0) > 0 ||
    !!external?.session.inheritedContext?.summary
  const [sessionSkills] = useState(() =>
    engineId ? [] : useSessionStore.getState().sessionSkills,
  )
  return (
    <div {...interrupt} className="side-chat-panel" data-side-chat-id={tab.id}>
      <div
        ref={viewport}
        role="log"
        className="side-chat-transcript"
        aria-label={t("Side chat messages")}
        onScroll={() => {
          const element = viewport.current
          if (element && active && shown)
            savePosition({
              ...positionRef.current,
              top: element.scrollTop,
              follow:
                element.scrollHeight -
                  element.scrollTop -
                  element.clientHeight <
                48,
            })
        }}
      >
        {inherited && (
          <button
            type="button"
            aria-expanded={position.expanded}
            onClick={() => {
              const next = {
                ...positionRef.current,
                expanded: !position.expanded,
              }
              savePosition(next)
              setPosition(next)
            }}
          >
            {t(
              position.expanded
                ? "Hide inherited conversation"
                : "Show inherited conversation",
            )}
          </button>
        )}
        {position.expanded && external?.session.inheritedContext?.summary && (
          <p className="whitespace-pre-wrap">
            {external.session.inheritedContext.summary}
          </p>
        )}
        {native?.before !== undefined &&
          (position.expanded ||
            native.before > (native.session.inheritedThroughSeq ?? 0)) && (
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadEarlier()}
            >
              {t("Load earlier messages")}
            </button>
          )}
        {view && hasMessages ? (
          <ConversationScopeContext.Provider
            value={{
              sessionId,
              engineId,
              threadId: `side:${sessionId}`,
              apiBase,
              workspaceRoot:
                native?.session.workingDirectory ??
                external?.session.cwd ??
                tab.origin?.cwd ??
                cwd,
              capabilities: {
                editable: false,
                supportsContextExcerpts: true,
                historyOwnership: engineId ? "observed" : "canonical",
              },
              interactiveQuestions: false,
              loadTurnActivity,
            }}
          >
            <ConversationMessages view={view} />
          </ConversationScopeContext.Provider>
        ) : (
          <div className="workspace-empty side-chat-empty">
            <MessageCirclePlus size={34} strokeWidth={1.5} />
            <h3>{t("Side chat")}</h3>
          </div>
        )}
      </div>
      {(error || submissionError || streamError) && (
        <p role="alert" className="mx-4 mb-2 text-xs text-destructive">
          {error ?? submissionError ?? streamError}
          {anchorFailed && (
            <button
              type="button"
              className="ml-2 underline"
              onClick={refreshAnchor}
            >
              {t("Capture current parent history")}
            </button>
          )}
        </p>
      )}
      <ApprovalRequests
        pending={
          view?.entries.flatMap((entry) =>
            entry.kind === "permission" &&
            entry.state === "requested" &&
            !engineId
              ? [entry]
              : [],
          ) ?? []
        }
        isResolving={(id) => resolving === id}
        onResolve={(_turn, id, behavior) => {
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
        }}
      />
      {engine?.uncertain.map((receipt) => (
        <p key={receipt.requestId} role="status" className="px-4 py-2 text-sm">
          {receipt.status === "unknown"
            ? t(
                "The engine's outcome is unknown. This input will not be sent again automatically.",
              )
            : t("Waiting for the engine to acknowledge this input.")}
        </p>
      ))}
      {engineId && sessionId && <SessionElicitation sessionId={sessionId} />}
      {engine?.permissions.map((permission) => (
        <ApprovalPrompt
          key={JSON.stringify([sessionId, permission.requestId])}
          label={t("Permission · {0}", permission.description)}
          title={t("Permission · {0}", permission.description)}
          options={permission.options.map((option) => ({
            ...option,
            secondary: option.kind?.startsWith("reject") ?? false,
          }))}
          onChoose={async (optionId) => {
            if (!sessionId) return
            try {
              if (
                !(await client.request("engineSession/respondPermission", {
                  sessionId,
                  turnId: permission.turnId,
                  requestId: permission.requestId,
                  optionId,
                }))
              )
                throw new Error("The permission request is no longer pending.")
            } catch (cause) {
              setError(String(cause))
            }
          }}
        />
      ))}
      <ComposerSurface
        sessionId={sessionId}
        editorKey={tab.id}
        excerptOwnerId={`side:${tab.id}`}
        draft={tab.draft}
        excerpts={tab.excerpts}
        sessionSkills={sessionSkills}
        apiBase={apiBase}
        focusRevision={focus}
        sending={pending}
        busy={!!activeTurnId}
        activeTurnId={activeTurnId}
        stopping={!!activeTurnId && activeTurnId === stopping}
        supportsImages={
          engineId
            ? !!prompt?.image
            : ((
                route?.preview?.inputModalities ?? model?.inputModalities
              )?.includes("image") ?? true)
        }
        allowAttachments={
          !engineId || !!(prompt?.image || prompt?.embeddedContext)
        }
        historyParts={
          view?.entries.flatMap((entry) =>
            entry.kind === "user_input" ? [entry.content] : [],
          ) ?? []
        }
        isCurrentDraft={(expected) => {
          const current = currentChat()
          return (
            !!current &&
            useSessionStore.getState().apiBase === apiBase &&
            sameInputDraft(current.draft, expected)
          )
        }}
        setPromptDraft={(draft) => {
          const current = currentChat()
          if (current)
            useWorkspaceStore
              .getState()
              .updateChatDraft(current.id, draft, current.excerpts)
        }}
        removePromptExcerpt={(id) =>
          useWorkspaceStore.getState().removeChatExcerpt(tab.id, id)
        }
        updatePromptExcerpt={(excerpt) =>
          useWorkspaceStore.getState().updateChatExcerpt(tab.id, excerpt)
        }
        onSubmit={(parts) => void submit(parts)}
        onCancel={() => void cancel()}
        importAttachments={importAttachments}
        readingAttachments={reading}
        submissionBlocked={
          anchorFailed ||
          !!routeError ||
          configuring ||
          !!engine?.uncertain.length ||
          (!!tab.sourceSessionId && !!sessionId && !view)
        }
        attachmentError={attachmentError ?? routeError}
        onAttachmentError={setAttachmentError}
        label={t("Message side chat")}
        sendLabel="Send side chat message"
        stopLabel="Stop side chat"
        className="side-chat-composer"
        fullAccess={
          bypassPermissions ||
          (bypass !== undefined && bypass.control.value === bypass.value)
        }
        modeControls={
          sessionId && external?.session.id === sessionId && engine ? (
            <EngineModeControls
              controls={engine.chrome.controls}
              disabled={configurationDisabled}
              onConfigure={(configId, value) => void configure(configId, value)}
            />
          ) : null
        }
        modelControls={
          engineId ? (
            <>
              {engine?.chrome.usage && (
                <ContextWindowIndicator
                  usedTokens={engine.chrome.usage.used}
                  capacity={engine.chrome.usage.size}
                />
              )}
              {sessionId &&
              external?.session.id === sessionId &&
              engine?.chrome.controls.length ? (
                <ModelSelector
                  engine={{
                    controls: engine.chrome.controls,
                    selectedModel: external.session.selectedModel,
                    disabled: configurationDisabled,
                    onConfigure: (configId, value) =>
                      void configure(configId, value),
                  }}
                />
              ) : null}
            </>
          ) : (
            <ModelSelector
              selection={selectedModel}
              routePreview={{ value: route?.preview }}
              onChange={setSelection}
            />
          )
        }
      />
    </div>
  )
}
