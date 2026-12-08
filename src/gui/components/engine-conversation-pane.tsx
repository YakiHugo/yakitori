import { type ComponentProps, type ReactNode, useRef, useState } from "react"
import { acpBypassMode } from "../../protocol/acp-config.ts"
import type {
  EngineDescriptor,
  EngineSessionSummary,
} from "../../protocol/engine.ts"
import type { projectEngineSession } from "../../shared/acp-execution-view.ts"
import { discardDraftAttachments } from "../composer-attachments.ts"
import { useChatInterrupt } from "../hooks/use-chat-interrupt.ts"
import { usePinnedScroll } from "../hooks/use-pinned-scroll.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { presentTool } from "../tool-presentation.ts"
import { ApprovalPrompt } from "./approval-prompt.tsx"
import { ToolDetailView, ToolFileLocations } from "./cells/tool-detail.tsx"
import type { ComposerCommand } from "./composer-suggestions.tsx"
import { ComposerSurface } from "./composer-surface.tsx"
import { ContextWindowIndicator } from "./context-window-indicator.tsx"
import { ConversationFind } from "./conversation-find.tsx"
import { ConversationScopeContext } from "./conversation-scope.tsx"
import { EngineModeControls } from "./engine-mode-controls.tsx"
import { ModelSelector } from "./model-selector.tsx"
import { SessionElicitation } from "./session-elicitation.tsx"
import { TranscriptSurface } from "./transcript-surface.tsx"

export function EngineConversationPane({
  apiBase,
  engineId,
  sessionId,
  threadId,
  session,
  descriptor,
  view,
  cwd,
  composer,
  attachmentTarget,
  onSubmit,
  onCancel,
  onConfigure,
  onRespondPermission,
  active = true,
  side = false,
  loading = false,
  sending = false,
  stopping = false,
  pendingRequestId,
  submissionBlocked = false,
  error,
  emptyState,
  emptyTranscript,
  beforeMessages,
  extraCommands = [],
  composerReplacement,
  footerNotice,
  scrollPosition,
}: Readonly<{
  apiBase: string
  engineId: string | undefined
  sessionId: string | undefined
  threadId: string | undefined
  session?: EngineSessionSummary | undefined
  descriptor?: EngineDescriptor | undefined
  view?: ReturnType<typeof projectEngineSession> | undefined
  cwd: string | undefined
  composer: Pick<
    ComponentProps<typeof ComposerSurface>,
    | "draft"
    | "excerpts"
    | "excerptOwnerId"
    | "focusRevision"
    | "isCurrentDraft"
    | "setPromptDraft"
    | "removePromptExcerpt"
    | "updatePromptExcerpt"
  >
  attachmentTarget(): { sessionId?: string | undefined } | undefined
  onSubmit: ComponentProps<typeof ComposerSurface>["onSubmit"]
  onCancel(turnId: string): void
  onConfigure(id: string, value: string): Promise<void>
  onRespondPermission(
    turnId: string,
    requestId: string,
    optionId: string,
  ): void | Promise<void>
  active?: boolean
  side?: boolean
  loading?: boolean
  sending?: boolean
  stopping?: boolean
  pendingRequestId?: string | undefined
  submissionBlocked?: boolean
  error?: string | undefined
  emptyState?: ReactNode
  emptyTranscript?: ReactNode
  beforeMessages?: ReactNode
  extraCommands?: readonly ComposerCommand[]
  composerReplacement?: ReactNode
  footerNotice?: ReactNode
  scrollPosition?: Omit<
    NonNullable<Parameters<typeof usePinnedScroll>[2]>,
    "active"
  >
}>) {
  const { t } = useTranslation()
  const [configuring, setConfiguring] = useState(false)
  const [readingAttachments, setReadingAttachments] = useState(false)
  const [attachmentError, setAttachmentError] = useState<string>()
  const containerRef = useRef<HTMLDivElement>(null)
  const prompt = view?.chrome.prompt ?? descriptor?.capabilities.prompt
  const bypass = acpBypassMode(view?.chrome.controls ?? [])
  const activeTurnId = view?.activeTurnId
  const awaitingAcknowledgement =
    view?.awaitingAcknowledgement || pendingRequestId !== undefined
  const busy =
    loading ||
    configuring ||
    awaitingAcknowledgement ||
    activeTurnId !== undefined
  const configurationDisabled = busy || sending
  const configure = (id: string, value: string) => {
    if (configurationDisabled) return
    setConfiguring(true)
    void onConfigure(id, value).finally(() => setConfiguring(false))
  }
  const cancel = () => {
    if (activeTurnId !== undefined) onCancel(activeTurnId)
  }
  const interrupt = useChatInterrupt({
    sessionId,
    turnId: active ? activeTurnId : undefined,
    stopping,
    onInterrupt: cancel,
  })
  const scroll = usePinnedScroll(threadId, 0, {
    ...scrollPosition,
    active: active && (!sessionId || view !== undefined),
  })
  const commands = [...extraCommands]
  const commandNames = new Set(commands.map(({ name }) => name.toLowerCase()))
  for (const command of view?.chrome.commands ?? []) {
    const name = command.name.toLowerCase()
    if (commandNames.has(name)) continue
    commandNames.add(name)
    commands.push({ ...command, completeOnly: true })
  }

  return (
    <div
      {...interrupt}
      className="engine-conversation flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <ConversationScopeContext.Provider
        value={{
          sessionId,
          engineId,
          threadId: threadId ?? "",
          apiBase,
          workspaceRoot: cwd,
          capabilities: {
            editable: false,
            supportsContextExcerpts: prompt?.embeddedContext === true,
            historyOwnership: "observed",
          },
          interactiveQuestions: false,
        }}
      >
        <TranscriptSurface
          containerRef={containerRef}
          scroll={scroll}
          view={view?.executionView}
          label={t(side ? "Side chat messages" : "Engine conversation")}
          active={active}
          hasNavigation={!side}
          loading={loading}
          overlay={
            sessionId && view && !loading ? (
              <ConversationFind
                key={sessionId}
                sessionId={sessionId}
                apiBase={apiBase}
                scopeId={threadId ?? `${apiBase}:${sessionId}`}
                side={side}
                enabled={active}
                containerRef={containerRef}
                contentRef={scroll.contentRef}
                onJump={scroll.jumpToFindMatch}
                entries={view.executionView.entries}
              />
            ) : null
          }
          emptyState={emptyState}
          emptyTranscript={emptyTranscript}
          beforeMessages={beforeMessages}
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
            {pendingRequestId !== undefined &&
              !view?.uncertain.some(
                (request) => request.requestId === pendingRequestId,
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
            {error && (
              <p
                role="alert"
                className="rounded-xl border bg-background p-3 text-sm text-destructive"
              >
                {error}
              </p>
            )}
            {footerNotice}
            {active && sessionId && (
              <div className="max-h-[45vh] overflow-y-auto">
                <SessionElicitation sessionId={sessionId} apiBase={apiBase} />
              </div>
            )}
            {view?.permissions.map((permission) => (
              <ApprovalPrompt
                key={JSON.stringify([sessionId, permission.requestId])}
                label={t("Permission · {0}", permission.description)}
                title={t("Permission · {0}", permission.description)}
                options={permission.options.map((option) => ({
                  ...option,
                  secondary: option.kind?.startsWith("reject") ?? false,
                }))}
                onChoose={(option) =>
                  onRespondPermission(
                    permission.turnId,
                    permission.requestId,
                    option,
                  )
                }
              >
                <p className="text-xs text-muted-foreground">
                  {permission.background
                    ? t("Background activity")
                    : t("Current turn")}
                </p>
                {permission.tool && (
                  <>
                    <ToolFileLocations
                      locations={permission.tool.locations}
                      workspaceRoot={cwd}
                    />
                    <ToolDetailView
                      detail={presentTool(permission.tool).detail}
                      workspaceRoot={cwd}
                    />
                  </>
                )}
              </ApprovalPrompt>
            ))}
          </div>
          {composerReplacement ?? (
            <ComposerSurface
              {...composer}
              sessionId={sessionId}
              editorKey={threadId}
              sessionSkills={[]}
              apiBase={apiBase}
              historyParts={
                view?.executionView.entries.flatMap((entry) =>
                  entry.kind === "user_input" ? [entry.content] : [],
                ) ?? []
              }
              onSubmit={(draft) => {
                if (
                  busy ||
                  sending ||
                  submissionBlocked ||
                  descriptor?.available === false
                )
                  return
                scroll.jumpToBottom()
                onSubmit(draft)
              }}
              onCancel={cancel}
              fullAccess={
                descriptor?.bypassPermissions ||
                (bypass !== undefined && bypass.control.value === bypass.value)
              }
              modeControls={
                view && (
                  <EngineModeControls
                    controls={view.chrome.controls}
                    disabled={configurationDisabled}
                    onConfigure={configure}
                  />
                )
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
                        selectedModel: session?.selectedModel,
                        disabled: configurationDisabled,
                        onConfigure: configure,
                      }}
                    />
                  ) : null}
                </>
              }
              importAttachments={async (prepare, validate) => {
                if (!prompt?.image && !prompt?.embeddedContext) return
                setReadingAttachments(true)
                try {
                  validate?.()
                  const prepared = await prepare()
                  if (!prepared) return
                  try {
                    const target = attachmentTarget()
                    if (!target) return
                    const attachments = await prepared.collect(target.sessionId)
                    if (!attachmentTarget()) {
                      await discardDraftAttachments(attachments, apiBase)
                      return
                    }
                    if (
                      attachments.some((file) =>
                        file.mediaType === "application/pdf"
                          ? !prompt.embeddedContext
                          : !prompt.image,
                      )
                    ) {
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
              attachmentError={attachmentError}
              onAttachmentError={setAttachmentError}
              commands={commands}
              fileSearchRoot={cwd}
              {...(side
                ? {
                    label: t("Message side chat"),
                    sendLabel: "Send side chat message",
                    stopLabel: "Stop side chat",
                  }
                : {
                    placeholder:
                      sessionId === undefined
                        ? t("Describe what you want to work on")
                        : activeTurnId !== undefined
                          ? t("The engine is working…")
                          : t("Ask anything"),
                  })}
              allowAttachments={
                prompt?.image === true || prompt?.embeddedContext === true
              }
              supportsImages={prompt?.image === true}
              busy={busy || descriptor?.available === false}
              submissionBlocked={submissionBlocked}
              sending={sending}
              editableWhileSending
              stopping={stopping}
              activeTurnId={activeTurnId}
            />
          )}
        </TranscriptSurface>
      </ConversationScopeContext.Provider>
    </div>
  )
}
