import { useEffect, useMemo, useRef, useState } from "react"
import { externalWorkbenchSession } from "../../protocol/workbench.ts"
import { inputContent, inputContentText } from "../../protocol/user-input.ts"
import { projectEngineSession } from "../../shared/acp-execution-view.ts"
import { discardDraftAttachments } from "../composer-attachments.ts"
import { useChatInterrupt } from "../hooks/use-chat-interrupt.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { sameInputDraft, textInputDraft } from "../input-draft.ts"
import {
  answerEnginePermission,
  cancelEngineTurn,
  configureEngineSession,
  sendEngineInput,
  useEngineStore,
} from "../store/engine-store.ts"
import { useSessionStore, useSidebarStore } from "../store/renderer-stores.ts"
import { useWorkspaceStore } from "../store/workspace-store.ts"
import { presentTool } from "../tool-presentation.ts"
import { ApprovalPrompt } from "./approval-prompt.tsx"
import { ToolDetailView, ToolFileLocations } from "./cells/tool-detail.tsx"
import { NewSessionWelcome } from "./new-session-welcome.tsx"
import { ComposerSurface } from "./composer-surface.tsx"
import { ConversationMessages } from "./conversation-messages.tsx"
import {
  type ConversationCapabilities,
  ConversationScopeContext,
} from "./conversation-scope.tsx"
import { ExcerptSourceLayer } from "./excerpt-source.tsx"
import { SessionElicitation } from "./session-elicitation.tsx"
import { SessionStatus } from "./session-status.tsx"
import { Select } from "./ui/select.tsx"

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
  const archived = useSidebarStore(
    (sidebar) =>
      state.sessionId !== undefined &&
      sidebar.sidebar.entries[state.sessionId]?.archived === true,
  )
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
  const promptCapabilities =
    view?.chrome.prompt ?? descriptor?.capabilities.prompt
  const capabilities: ConversationCapabilities = {
    editable: false,
    supportsContextExcerpts: promptCapabilities?.embeddedContext === true,
    historyOwnership: "observed",
  }
  const excerpts = state.draft.references ?? []
  const excerptOwnerId = `engine:${state.sessionId ?? state.engineId}`
  const scroll = useRef<HTMLElement>(null)
  const pinned = useRef(true)
  // biome-ignore lint/correctness/useExhaustiveDependencies: new observed output changes the scroll height.
  useEffect(() => {
    if (pinned.current && scroll.current)
      scroll.current.scrollTop = scroll.current.scrollHeight
  }, [state.snapshot])
  const awaitingAcknowledgement =
    view?.awaitingAcknowledgement || state.pendingRequestId !== undefined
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
      <section
        ref={scroll}
        onScroll={() => {
          const node = scroll.current
          if (node)
            pinned.current =
              node.scrollHeight - node.scrollTop - node.clientHeight < 64
        }}
        className="engine-transcript min-h-0 flex-1 overflow-y-auto px-5"
        aria-label={t("Engine conversation")}
      >
        {state.sessionId === undefined && <NewSessionWelcome />}
        <div className="mx-auto max-w-3xl space-y-5 py-5">
          <p className="text-xs text-muted-foreground">
            {t("Observed transcript. The engine owns its context.")}{" "}
            {descriptor?.capabilities.resume || descriptor?.capabilities.load
              ? t("Existing engine sessions can reconnect.")
              : t(
                  "This engine does not advertise reconnecting existing sessions.",
                )}
          </p>
          <EngineSessionChrome
            chrome={view?.chrome}
            label={descriptor?.label ?? state.engineId}
            selectedModel={state.snapshot?.session.selectedModel}
            disabled={
              configuring ||
              awaitingAcknowledgement ||
              view?.activeTurnId !== undefined
            }
            onConfigure={(id, value) => {
              setConfiguring(true)
              void configureEngineSession(id, value).finally(() =>
                setConfiguring(false),
              )
            }}
          />
          {state.loading && <p role="status">{t("Loading conversation…")}</p>}
          {state.snapshot?.session.inheritedContext?.summary && (
            <details>
              <summary>{t("Show inherited conversation")}</summary>
              <p className="whitespace-pre-wrap">
                {state.snapshot.session.inheritedContext.summary}
              </p>
            </details>
          )}
          {view === undefined ? null : (
            <ConversationScopeContext.Provider
              value={{
                sessionId: state.sessionId,
                engineId: state.engineId,
                threadId: state.sessionId ?? "",
                apiBase,
                workspaceRoot: state.snapshot?.session.cwd,
                capabilities,
                interactiveQuestions: false,
              }}
            >
              <ConversationMessages
                view={view.executionView}
                capabilities={capabilities}
              />
            </ConversationScopeContext.Provider>
          )}
          {view?.uncertain.map((request) => (
            <div
              key={request.requestId}
              role="alert"
              className="rounded-xl border border-amber-300 p-3 text-sm"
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
        </div>
      </section>
      {state.pendingRequestId !== undefined &&
        !view?.uncertain.some(
          (request) => request.requestId === state.pendingRequestId,
        ) && (
          <p role="status" className="px-5 py-2 text-sm">
            {t(
              "Input acknowledgement is pending. It will not be sent again automatically.",
            )}
          </p>
        )}
      {state.error && (
        <p role="alert" className="px-5 py-2 text-sm text-destructive">
          {state.error}
        </p>
      )}
      {state.sessionId && (
        <div className="mx-auto max-h-[45vh] w-full max-w-3xl overflow-y-auto px-5">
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
      {capabilities.supportsContextExcerpts && state.sessionId !== undefined ? (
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
        <div className="mx-auto flex items-center gap-3 rounded-xl border p-3 text-sm">
          <span>{t("This conversation is archived.")}</span>
          <button
            type="button"
            className="rounded-md border px-3 py-1.5"
            disabled={state.snapshot === undefined}
            onClick={() =>
              state.snapshot &&
              void useSidebarStore.getState().changeSidebar(
                {
                  type: "session",
                  sessionId: state.snapshot.session.id,
                  archived: false,
                },
                externalWorkbenchSession(state.snapshot.session),
              )
            }
          >
            {t("Restore conversation")}
          </button>
          {view?.activeTurnId && (
            <button
              type="button"
              className="rounded-md border px-3 py-1.5"
              disabled={state.stopping}
              onClick={() =>
                view.activeTurnId && void cancelEngineTurn(view.activeTurnId)
              }
            >
              {t("Interrupt")}
            </button>
          )}
        </div>
      ) : (
        <ComposerSurface
          sessionId={state.sessionId}
          editorKey={state.sessionId ?? state.engineId}
          draft={state.draft}
          excerptOwnerId={excerptOwnerId}
          excerpts={excerpts}
          sessionSkills={[]}
          apiBase={apiBase}
          historyParts={[]}
          isCurrentDraft={(expected) => {
            const current = useEngineStore.getState()
            return (
              useSessionStore.getState().apiBase === apiBase &&
              current.engineId === state.engineId &&
              current.sessionId === state.sessionId &&
              current.draftProjectId === state.draftProjectId &&
              current.draftCwd === state.draftCwd &&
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
            if (
              state.engineId &&
              !draft.attachments.length &&
              !excerpts.length &&
              /^\/side(?:\s|$)/.test(text)
            ) {
              const question = text.slice(5).trim()
              const snapshot = state.snapshot
              const parent =
                snapshot?.session.id === state.sessionId ? snapshot : undefined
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
          modelControls={null}
          importAttachments={async (prepare, validate) => {
            if (
              !promptCapabilities?.image &&
              !promptCapabilities?.embeddedContext
            )
              return
            validate?.()
            const prepared = await prepare()
            if (prepared === undefined) return
            try {
              const attachments = await prepared.collect(state.sessionId)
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
          }}
          readingAttachments={false}
          onAttachmentError={(error) => useEngineStore.setState({ error })}
          allowCommands={false}
          engineCommands={[
            { name: "/side", description: t("Start a side chat") },
            ...(view?.chrome.commands.filter(
              (command) => command.name !== "/side",
            ) ?? []),
          ]}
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
          stopping={state.stopping}
          activeTurnId={view?.activeTurnId}
        />
      )}
    </div>
  )
}

function EngineSessionChrome({
  chrome,
  label,
  selectedModel,
  disabled,
  onConfigure,
}: Readonly<{
  chrome: ReturnType<typeof projectEngineSession>["chrome"] | undefined
  label: string | undefined
  selectedModel: string | undefined
  disabled: boolean
  onConfigure(id: string, value: string): void
}>) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-wrap items-center gap-2">
      {chrome?.controls.length ? (
        chrome.controls.map((control) => {
          // After a failed restore, even selecting the engine's current default
          // must call configure so it can replace the saved model.
          let modelPlaceholder: string | undefined
          if (control.id === "model" && selectedModel !== undefined) {
            if (
              !control.options.some((option) => option.value === selectedModel)
            )
              modelPlaceholder = t("Choose another model")
            else if (selectedModel !== control.value)
              modelPlaceholder =
                control.options.find((option) => option.value === control.value)
                  ?.label ?? t("Choose another model")
          }
          return (
            <Select
              key={control.id}
              size="sm"
              variant="ghost"
              aria-label={control.label}
              value={modelPlaceholder === undefined ? control.value : undefined}
              {...(modelPlaceholder !== undefined && {
                placeholder: modelPlaceholder,
              })}
              options={control.options}
              disabled={disabled}
              onValueChange={(value) => onConfigure(control.id, value)}
            />
          )
        })
      ) : (
        <span className="text-xs text-muted-foreground">
          {label} {t("· Engine-managed model")}
        </span>
      )}
      {chrome?.usage === undefined ? null : (
        <span
          className="text-xs text-muted-foreground"
          title={t("Engine context usage")}
        >
          {chrome.usage.used.toLocaleString()} /{" "}
          {chrome.usage.size.toLocaleString()} tokens
        </span>
      )}
    </div>
  )
}
