import { useMemo, useState } from "react"
import { acpBypassMode } from "../../protocol/acp-config.ts"
import { externalWorkbenchSession } from "../../protocol/workbench.ts"
import { inputContent, inputContentText } from "../../protocol/user-input.ts"
import { projectEngineSession } from "../../shared/acp-execution-view.ts"
import { discardDraftAttachments } from "../composer-attachments.ts"
import { useChatInterrupt } from "../hooks/use-chat-interrupt.ts"
import { usePinnedScroll } from "../hooks/use-pinned-scroll.ts"
import { useWorkspaceFileSearch } from "../hooks/use-workspace-file-search.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { sameInputDraft, textInputDraft } from "../input-draft.ts"
import {
  answerEnginePermission,
  cancelEngineTurn,
  configureEngineSession,
  sendEngineInput,
  useEngineStore,
} from "../store/engine-store.ts"
import {
  useSessionStore,
  useSidebarStore,
  useUiOverlayStore,
} from "../store/renderer-stores.ts"
import { useWorkspaceStore } from "../store/workspace-store.ts"
import { presentTool } from "../tool-presentation.ts"
import { ApprovalPrompt } from "./approval-prompt.tsx"
import { ArchivedConversationBar } from "./archived-conversation-bar.tsx"
import { ToolDetailView, ToolFileLocations } from "./cells/tool-detail.tsx"
import { NewSessionWelcome } from "./new-session-welcome.tsx"
import { ComposerSurface } from "./composer-surface.tsx"
import { ContextWindowIndicator } from "./context-window-indicator.tsx"
import {
  type ConversationCapabilities,
  ConversationScopeContext,
} from "./conversation-scope.tsx"
import { ExcerptSourceLayer } from "./excerpt-source.tsx"
import { ModelSelector } from "./model-selector.tsx"
import { SessionElicitation } from "./session-elicitation.tsx"
import { SessionStatus } from "./session-status.tsx"
import { SidebarNameDialog } from "./sidebar-name-dialog.tsx"
import { TranscriptSurface } from "./transcript-surface.tsx"

export function EngineSessionHeading() {
  const { t } = useTranslation()
  const state = useEngineStore()
  const descriptor = state.engines.find(
    (engine) => engine.id === state.engineId,
  )
  const session = state.sessions.find((entry) => entry.id === state.sessionId)
  const snapshot = state.snapshot?.session
  const summary =
    session && (session.revision ?? 0) >= (snapshot?.revision ?? 0)
      ? session
      : snapshot
  const title = useSidebarStore(
    (sidebar) =>
      state.sessionId && sidebar.sidebar.entries[state.sessionId]?.title,
  )
  return (
    <div className="window-session-heading">
      <h2 className="truncate text-sm font-semibold">
        {state.sessionId === undefined
          ? t("New session")
          : (title ?? summary?.title ?? t("Untitled session"))}
      </h2>
      {summary && <SessionStatus session={externalWorkbenchSession(summary)} />}
      <span className="window-engine-label">
        {descriptor?.label ?? state.engineId}
      </span>
    </div>
  )
}

export function EngineConversation() {
  const { t } = useTranslation()
  const state = useEngineStore()
  const apiBase = useSessionStore((app) => app.apiBase)
  const sidebarEntry = useSidebarStore((sidebar) =>
    state.sessionId === undefined
      ? undefined
      : sidebar.sidebar.entries[state.sessionId],
  )
  const sidebarPending = useSessionStore((app) =>
    app.inFlightActions.has("sidebar-update"),
  )
  const archived = sidebarEntry?.archived === true
  const summary =
    state.snapshot?.session ??
    state.sessions.find((session) => session.id === state.sessionId)
  const workbenchSession = summary && externalWorkbenchSession(summary)
  const cwd = summary?.cwd ?? state.draftCwd
  const searchFiles = useWorkspaceFileSearch(apiBase, cwd)
  const descriptor = state.engines.find(
    (engine) => engine.id === state.engineId,
  )
  const view = useMemo(
    () =>
      state.snapshot === undefined
        ? undefined
        : (state.view ?? projectEngineSession(state.snapshot)),
    [state.snapshot, state.view],
  )
  const [configuring, setConfiguring] = useState(false)
  const bypass = acpBypassMode(view?.chrome.controls ?? [])
  const [readingAttachments, setReadingAttachments] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const promptCapabilities =
    view?.chrome.prompt ?? descriptor?.capabilities.prompt
  const capabilities: ConversationCapabilities = {
    editable: false,
    supportsContextExcerpts: promptCapabilities?.embeddedContext === true,
    historyOwnership: "observed",
  }
  const excerpts = state.draft.references ?? []
  const threadId = state.threadId ?? state.sessionId
  const excerptOwnerId = `engine:${threadId}`
  const scroll = usePinnedScroll(threadId)
  const awaitingAcknowledgement =
    view?.awaitingAcknowledgement || state.pendingRequestId !== undefined
  const activeTurnId = view?.activeTurnId
  const inheritedSummary = summary?.inheritedContext?.summary
  const interrupt = useChatInterrupt({
    sessionId: state.sessionId,
    turnId: view?.activeTurnId,
    stopping: state.stopping,
    onInterrupt: () => {
      if (
        useEngineStore.getState().sessionId === state.sessionId &&
        view?.activeTurnId
      )
        void cancelEngineTurn(view.activeTurnId)
    },
  })
  return (
    <div
      {...interrupt}
      className="engine-conversation flex min-h-0 flex-1 flex-col"
    >
      <ConversationScopeContext.Provider
        value={{
          sessionId: state.sessionId,
          engineId: state.engineId,
          threadId: threadId ?? "",
          apiBase,
          workspaceRoot: cwd,
          capabilities,
          interactiveQuestions: false,
        }}
      >
        <TranscriptSurface
          scroll={scroll}
          view={view?.executionView}
          label={t("Engine conversation")}
          loading={state.loading}
          emptyState={
            state.sessionId === undefined ? <NewSessionWelcome /> : undefined
          }
          beforeMessages={
            inheritedSummary && (
              <details>
                <summary>{t("Show inherited conversation")}</summary>
                <p className="whitespace-pre-wrap">{inheritedSummary}</p>
              </details>
            )
          }
        >
          <div className="conversation-dock-notices">
            {view?.uncertain.map((request) => (
              <div
                key={request.requestId}
                role="alert"
                className="rounded-xl border border-amber-300 bg-background p-3 text-sm"
              >
                <p className="whitespace-pre-wrap">{request.input.text}</p>
                <p>
                  {request.status === "pending"
                    ? t("Waiting for the engine to acknowledge this input.")
                    : request.turnId !== undefined
                      ? t(
                          "The engine accepted this input. Its final outcome is unknown.",
                        )
                      : t(
                          "The engine's outcome is unknown. This input will not be sent again automatically.",
                        )}
                </p>
              </div>
            ))}
            {state.pendingRequestId !== undefined &&
              !view?.uncertain.some(
                (request) => request.requestId === state.pendingRequestId,
              ) && (
                <p
                  role="status"
                  className="rounded-xl border bg-background p-3 text-sm"
                >
                  {t(
                    "Input acknowledgement is pending. It will not be sent again automatically.",
                  )}
                </p>
              )}
            {state.error && (
              <p
                role="alert"
                className="rounded-xl border bg-background p-3 text-sm text-destructive"
              >
                {state.error}
              </p>
            )}
            {state.sessionId && (
              <div className="max-h-[45vh] overflow-y-auto">
                <SessionElicitation sessionId={state.sessionId} />
              </div>
            )}
            {view?.permissions.map((permission) => (
              <ApprovalPrompt
                key={JSON.stringify([state.sessionId, permission.requestId])}
                label={t("Permission · {0}", permission.description)}
                title={t("Permission · {0}", permission.description)}
                options={permission.options.map((option) => ({
                  ...option,
                  secondary: option.kind?.startsWith("reject") ?? false,
                }))}
                onChoose={(option) => {
                  if (useEngineStore.getState().sessionId === state.sessionId)
                    return answerEnginePermission(
                      permission.turnId,
                      permission.requestId,
                      option,
                    )
                }}
              >
                <p className="text-xs text-muted-foreground">
                  {permission.background
                    ? t("Background activity")
                    : t("Current turn")}
                </p>
                {permission.tool === undefined ? null : (
                  <>
                    <ToolFileLocations
                      locations={permission.tool.locations}
                      workspaceRoot={state.snapshot?.session.cwd}
                    />
                    <ToolDetailView
                      detail={presentTool(permission.tool).detail}
                      workspaceRoot={state.snapshot?.session.cwd}
                    />
                  </>
                )}
              </ApprovalPrompt>
            ))}
          </div>
          {capabilities.supportsContextExcerpts &&
          state.sessionId !== undefined ? (
            <ExcerptSourceLayer
              items={excerpts.map((excerpt, index) => ({
                excerpt,
                number: index + 1,
                ownerId: excerptOwnerId,
                conversation: t("engine conversation"),
              }))}
            />
          ) : null}
          {archived && state.sessionId ? (
            <ArchivedConversationBar
              restoring={sidebarPending || workbenchSession === undefined}
              stopping={state.stopping}
              onRestore={() =>
                workbenchSession &&
                void useSidebarStore.getState().changeSidebar(
                  {
                    type: "session",
                    sessionId: workbenchSession.id,
                    archived: false,
                  },
                  workbenchSession,
                )
              }
              onInterrupt={
                activeTurnId === undefined
                  ? undefined
                  : () => void cancelEngineTurn(activeTurnId)
              }
            />
          ) : (
            <ComposerSurface
              sessionId={state.sessionId}
              editorKey={threadId}
              draft={state.draft}
              excerptOwnerId={excerptOwnerId}
              excerpts={excerpts}
              sessionSkills={[]}
              apiBase={apiBase}
              focusRevision={state.composerFocusRevision}
              historyParts={
                view?.executionView.entries.flatMap((entry) =>
                  entry.kind === "user_input" ? [entry.content] : [],
                ) ?? []
              }
              isCurrentDraft={(expected) => {
                const current = useEngineStore.getState()
                return (
                  useSessionStore.getState().apiBase === apiBase &&
                  (current.threadId ?? current.sessionId) === threadId &&
                  sameInputDraft(current.draft, expected)
                )
              }}
              setPromptDraft={(draft) =>
                useEngineStore.setState((current) => ({
                  draft: inputContent(draft, current.draft.references),
                }))
              }
              removePromptExcerpt={(id) =>
                useEngineStore.setState(({ draft }) => ({
                  draft: inputContent(
                    draft,
                    draft.references?.filter((excerpt) => excerpt.id !== id),
                  ),
                }))
              }
              updatePromptExcerpt={(excerpt) =>
                useEngineStore.setState(({ draft }) => ({
                  draft: inputContent(
                    draft,
                    draft.references?.map((current) =>
                      current.id === excerpt.id ? excerpt : current,
                    ),
                  ),
                }))
              }
              onSubmit={(draft) => {
                const text = inputContentText(draft)
                if (!draft.attachments.length && !excerpts.length) {
                  if (text === "/usage") {
                    useUiOverlayStore.getState().openSettings("subscriptions")
                    useEngineStore.setState({ draft: textInputDraft("") })
                    return
                  }
                  if (
                    text === "/rename" ||
                    text === "/pin" ||
                    text === "/archive"
                  ) {
                    if (!workbenchSession) {
                      useEngineStore.setState({
                        error: t("Start a conversation first."),
                      })
                      return
                    }
                    if (text === "/rename") {
                      setRenaming(true)
                      useEngineStore.setState({ draft: textInputDraft("") })
                      return
                    }
                    const submitted = useEngineStore.getState().draft
                    void useSidebarStore
                      .getState()
                      .changeSidebar(
                        {
                          type: "session",
                          sessionId: workbenchSession.id,
                          ...(text === "/archive"
                            ? { archived: true }
                            : {
                                sectionId:
                                  sidebarEntry?.sectionId === "pinned"
                                    ? null
                                    : "pinned",
                              }),
                        },
                        workbenchSession,
                      )
                      .then((changed) => {
                        const current = useEngineStore.getState()
                        if (
                          changed &&
                          current.sessionId === workbenchSession.id &&
                          current.draft === submitted
                        )
                          useEngineStore.setState({ draft: textInputDraft("") })
                      })
                    return
                  }
                }
                if (
                  state.engineId &&
                  !draft.attachments.length &&
                  !excerpts.length &&
                  /^\/side(?:\s|$)/.test(text)
                ) {
                  const question = text.slice(5).trim()
                  const snapshot = state.snapshot
                  const parent =
                    snapshot?.session.id === state.sessionId
                      ? snapshot
                      : undefined
                  const projectId =
                    parent?.session.projectId ?? state.draftProjectId
                  const cwd = parent?.session.cwd ?? state.draftCwd
                  useWorkspaceStore.getState().addTab("chat", state.sessionId, {
                    engineId: state.engineId,
                    ...(parent
                      ? { throughSeq: parent.events.at(-1)?.seq ?? 0 }
                      : {}),
                    ...(cwd ? { cwd } : {}),
                    ...(projectId ? { projectId } : {}),
                    ...(question ? { question } : {}),
                  })
                  useEngineStore.setState({ draft: textInputDraft("") })
                  return
                }
                if (!view?.activeTurnId && !awaitingAcknowledgement) {
                  scroll.jumpToBottom()
                  const content = inputContent(
                    draft,
                    excerpts.length > 0 ? excerpts : undefined,
                  )
                  void sendEngineInput(
                    inputContentText(content),
                    content.attachments.length > 0 || excerpts.length > 0
                      ? content
                      : undefined,
                  )
                }
              }}
              onCancel={() => {
                if (view?.activeTurnId) void cancelEngineTurn(view.activeTurnId)
              }}
              fullAccess={
                descriptor?.bypassPermissions ||
                (bypass !== undefined && bypass.control.value === bypass.value)
              }
              modelControls={
                <>
                  {view?.chrome.usage && (
                    <ContextWindowIndicator
                      usedTokens={view.chrome.usage.used}
                      capacity={view.chrome.usage.size}
                    />
                  )}
                  {view?.chrome.controls.length ? (
                    <ModelSelector
                      engine={{
                        controls: view.chrome.controls,
                        selectedModel: summary?.selectedModel,
                        disabled:
                          state.loading ||
                          state.sending ||
                          configuring ||
                          awaitingAcknowledgement ||
                          activeTurnId !== undefined,
                        onConfigure: (id, value) => {
                          setConfiguring(true)
                          void configureEngineSession(id, value).finally(() =>
                            setConfiguring(false),
                          )
                        },
                      }}
                    />
                  ) : null}
                </>
              }
              importAttachments={async (prepare, validate) => {
                if (
                  !promptCapabilities?.image &&
                  !promptCapabilities?.embeddedContext
                )
                  return
                setReadingAttachments(true)
                try {
                  validate?.()
                  const prepared = await prepare()
                  if (prepared === undefined) return
                  try {
                    const current = useEngineStore.getState()
                    if (
                      (current.threadId ?? current.sessionId) !== threadId ||
                      useSessionStore.getState().apiBase !== apiBase
                    )
                      return
                    const attachments = await prepared.collect(
                      current.sessionId,
                    )
                    const unsupported = attachments.filter((attachment) =>
                      attachment.mediaType === "application/pdf"
                        ? !promptCapabilities.embeddedContext
                        : !promptCapabilities.image,
                    )
                    if (unsupported.length > 0) {
                      await discardDraftAttachments(attachments, apiBase)
                      throw new Error(
                        t("An attachment type is unavailable in this engine."),
                      )
                    }
                    return attachments
                  } finally {
                    await prepared.cleanup?.()
                  }
                } finally {
                  setReadingAttachments(false)
                }
              }}
              readingAttachments={readingAttachments}
              onAttachmentError={(error) => useEngineStore.setState({ error })}
              commandScope="workbench"
              engineCommands={view?.chrome.commands}
              searchFiles={searchFiles}
              fileSearchRoot={cwd}
              placeholder={
                state.sessionId === undefined
                  ? t("Describe what you want to work on")
                  : activeTurnId !== undefined
                    ? t("The engine is working…")
                    : t("Ask anything")
              }
              allowAttachments={
                promptCapabilities?.image === true ||
                promptCapabilities?.embeddedContext === true
              }
              supportsImages={promptCapabilities?.image === true}
              busy={
                state.loading ||
                configuring ||
                awaitingAcknowledgement ||
                descriptor?.available === false ||
                view?.activeTurnId !== undefined
              }
              sending={state.sending}
              editableWhileSending
              stopping={state.stopping}
              activeTurnId={view?.activeTurnId}
            />
          )}
        </TranscriptSurface>
      </ConversationScopeContext.Provider>
      {renaming && workbenchSession && (
        <SidebarNameDialog
          title={t("Rename conversation")}
          initialName={sidebarEntry?.title ?? workbenchSession.title ?? ""}
          onClose={() => setRenaming(false)}
          onSave={(title) =>
            useSidebarStore
              .getState()
              .changeSidebar(
                { type: "session", sessionId: workbenchSession.id, title },
                workbenchSession,
              )
          }
        />
      )}
    </div>
  )
}
