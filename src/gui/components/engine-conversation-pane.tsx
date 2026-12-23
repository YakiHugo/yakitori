import {
  type ComponentProps,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react"
import {
  type AcpConfigControl,
  type AcpSlashCommand,
  withClientBypassMode,
} from "../../protocol/acp-config.ts"
import type { ApiSkillSummary } from "../../protocol/application.ts"
import type {
  EngineDescriptor,
  EngineQueueAction,
  EngineSessionQueue,
  EngineSessionSummary,
} from "../../protocol/engine.ts"
import {
  type InputContent,
  inputContent,
  inputContentText,
} from "../../protocol/user-input.ts"
import type { projectEngineSession } from "../../shared/acp-execution-view.ts"
import { GitFork, MessageSquarePlus } from "lucide-react"
import { selectEngineSession, useEngineStore } from "../store/engine-store.ts"
import { useSidebarStore } from "../store/renderer-stores.ts"
import { discardDraftAttachments } from "../composer-attachments.ts"
import {
  createExecutionViewState,
  type ExecutionView,
  projectExecutionView,
} from "../execution-view.ts"
import { useChatInterrupt } from "../hooks/use-chat-interrupt.ts"
import { usePinnedScroll } from "../hooks/use-pinned-scroll.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { formatElapsed } from "../lib/format.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { textInputDraft } from "../input-draft.ts"
import { presentTool } from "../tool-presentation.ts"
import { ApprovalPrompt, ApprovalTarget } from "./approval-prompt.tsx"
import { ToolDetailView, ToolFileLocations } from "./cells/tool-detail.tsx"
import type { ComposerCommand } from "./composer-suggestions.tsx"
import { ComposerSurface } from "./composer-surface.tsx"
import { ContextWindowIndicator } from "./context-window-indicator.tsx"
import { ConversationPane } from "./conversation-pane.tsx"
import { sweepActivityLabel } from "./activity-motion.ts"
import { EngineModeControls } from "./engine-mode-controls.tsx"
import { ModelSelector } from "./model-selector.tsx"
import { ComposerNoticeTray, type NoticeItem } from "./notice-primitives.tsx"
import { QueuedInputsView } from "./queued-inputs.tsx"

export type EngineStartingInput = Readonly<{
  content: InputContent
  startedAt: string
}>

const emptyExecutionView = projectExecutionView(createExecutionViewState())

function EngineStartingStatus({
  label,
  startedAt,
}: Readonly<{
  label: string
  startedAt: string
}>) {
  const { t } = useTranslation()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const start = Date.parse(startedAt)
  const elapsed = Number.isNaN(start)
    ? undefined
    : formatElapsed(Math.max(0, Math.floor((now - start) / 1000)), t)
  return (
    <section
      className="conversation-response"
      aria-label={t("Current response")}
    >
      <div className="turn-activity-header">
        <span
          ref={sweepActivityLabel}
          className="tool-running-label"
          role="status"
        >
          {t("Starting {0}…", label)}
          {elapsed === undefined ? null : (
            <span className="tabular-nums" aria-live="off">
              {" "}
              {elapsed}
            </span>
          )}
        </span>
      </div>
    </section>
  )
}

export function EngineConversationPane({
  apiBase,
  engineId,
  sessionId,
  parentSessionId,
  threadId,
  session,
  descriptor,
  view,
  queue,
  draftControls,
  draftCommands,
  draftLoading,
  cwd,
  projectId,
  composer,
  attachmentTarget,
  onSubmit,
  onCancel,
  onConfigure,
  onRespondPermission,
  onAcknowledgeRequest,
  onDismissError,
  active = true,
  side = false,
  rememberMode,
  loading = false,
  sending = false,
  stopping = false,
  pendingRequestId,
  startingInput,
  submissionBlocked = false,
  error,
  notices,
  emptyState,
  emptyTranscript,
  beforeMessages,
  extraCommands = [],
  onOpenSideChat,
  commandPanel,
  dismissCommandPanel,
  composerReplacement,
  footerNotice,
  scrollPosition,
}: Readonly<{
  apiBase: string
  engineId: string | undefined
  sessionId: string | undefined
  parentSessionId?: string | undefined
  threadId: string | undefined
  session?: EngineSessionSummary | undefined
  descriptor?: EngineDescriptor | undefined
  view?: ReturnType<typeof projectEngineSession> | undefined
  queue?: EngineSessionQueue | undefined
  draftControls?: readonly AcpConfigControl[] | undefined
  draftCommands?: readonly AcpSlashCommand[] | undefined
  draftLoading?: boolean | undefined
  cwd: string | undefined
  projectId?: string | undefined
  composer: Pick<
    ComponentProps<typeof ComposerSurface>,
    | "draft"
    | "excerpts"
    | "sideChatTarget"
    | "excerptOwnerId"
    | "excerptTone"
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
  onAcknowledgeRequest?: (requestId: string) => unknown
  onDismissError?: () => void
  active?: boolean
  side?: boolean
  rememberMode: boolean
  loading?: boolean
  sending?: boolean
  stopping?: boolean
  pendingRequestId?: string | undefined
  startingInput?: EngineStartingInput | undefined
  submissionBlocked?: boolean
  error?: string | undefined
  notices?: readonly NoticeItem[] | undefined
  emptyState?: ReactNode
  emptyTranscript?: ReactNode
  beforeMessages?: ReactNode
  extraCommands?: readonly ComposerCommand[]
  onOpenSideChat?: ((throughSeq?: number) => void) | undefined
  commandPanel?: ReactNode
  dismissCommandPanel?: (() => void) | undefined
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
  const [queueError, setQueueError] = useState<string>()
  const [sessionSkills, setSessionSkills] = useState<
    readonly ApiSkillSummary[]
  >([])
  const [sessionSkillsError, setSessionSkillsError] = useState<string>()
  const [acknowledging, setAcknowledging] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const draftProjectId = sessionId ? undefined : projectId
  useEffect(() => {
    setSessionSkills([])
    setSessionSkillsError(undefined)
    const scope = sessionId
      ? { sessionId }
      : draftProjectId
        ? { projectId: draftProjectId }
        : undefined
    if (!scope) return
    let current = true
    void getAppRpcClient(apiBase)
      .request("session/skills", scope)
      .then(
        ({ skills }) => {
          if (current) setSessionSkills(skills)
        },
        (cause: unknown) => {
          if (current)
            setSessionSkillsError(
              cause instanceof Error ? cause.message : String(cause),
            )
        },
      )
    return () => {
      current = false
    }
  }, [apiBase, sessionId, draftProjectId])
  const prompt = view?.chrome.prompt ?? descriptor?.capabilities.prompt
  const controls =
    view?.chrome.controls ?? (sessionId ? [] : (draftControls ?? []))
  const warmed = useRef<string | undefined>(undefined)
  const warm = () => {
    if (
      !sessionId ||
      !active ||
      composerReplacement ||
      descriptor?.available === false ||
      warmed.current === sessionId
    )
      return
    warmed.current = sessionId
    void getAppRpcClient(apiBase)
      .request("engineSession/warm", { sessionId })
      .catch(() => {})
  }
  const warmForExcerpt = useEffectEvent(warm)
  const previousExcerpts = useRef({ sessionId, excerpts: composer.excerpts })
  useEffect(() => {
    const previous = previousExcerpts.current
    previousExcerpts.current = { sessionId, excerpts: composer.excerpts }
    if (
      previous.sessionId === sessionId &&
      composer.excerpts?.some(
        (excerpt) => !previous.excerpts?.some(({ id }) => id === excerpt.id),
      )
    )
      warmForExcerpt()
  }, [sessionId, composer.excerpts])
  const activeTurnId = view?.activeTurnId
  const [forking, setForking] = useState(false)
  const [forkError, setForkError] = useState<{
    sessionId: string
    message: string
  }>()
  async function fork(parentSessionId: string, throughSeq: number) {
    setForking(true)
    setForkError(undefined)
    const selected = useEngineStore.getState().sessionId
    try {
      const child = await getAppRpcClient(apiBase).request(
        "engineSession/fork",
        {
          parentSessionId,
          throughSeq,
          requestId: crypto.randomUUID(),
        },
      )
      useSidebarStore.getState().applyEngineSummary(child.session)
      if (useEngineStore.getState().sessionId === selected)
        await selectEngineSession(child.session)
    } catch (cause) {
      setForkError({
        sessionId: parentSessionId,
        message: cause instanceof Error ? cause.message : String(cause),
      })
    } finally {
      setForking(false)
    }
  }
  // Normal sends publish a pending receipt before the engine starts the turn.
  // Keep that progress on the send button even if the RPC and stream race.
  const unresolved = view?.uncertain ?? []
  const sendingInput =
    sending || unresolved.some((request) => request.status === "pending")
  const unknownOutcomes = unresolved.filter(
    (request) => request.status === "unknown",
  )
  const awaitingAcknowledgement =
    view?.awaitingAcknowledgement || pendingRequestId !== undefined
  const inputBlocked =
    loading ||
    configuring ||
    awaitingAcknowledgement ||
    descriptor?.available === false
  const configurationDisabled =
    loading ||
    configuring ||
    sending ||
    awaitingAcknowledgement ||
    activeTurnId !== undefined
  const queueAction = async (action: EngineQueueAction) => {
    if (!sessionId) return false
    try {
      setQueueError(undefined)
      const changed = await getAppRpcClient(apiBase).request(
        "engineSession/queue",
        { sessionId, ...action },
      )
      if (!changed) setQueueError(t("Could not update the queued message."))
      return changed
    } catch (error) {
      setQueueError(String(error))
      return false
    }
  }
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
  const hasTranscriptEntries =
    (view?.executionView.entries.length ?? 0) > 0 ||
    view?.activeTurnId !== undefined
  const showStarting = startingInput !== undefined && !hasTranscriptEntries
  const startingView = useMemo<ExecutionView | undefined>(() => {
    if (!showStarting || !startingInput) return undefined
    return {
      ...emptyExecutionView,
      entries: [
        {
          kind: "user_input",
          inputId: "engine-starting-input",
          text: inputContentText(startingInput.content),
          content: startingInput.content,
          ...(startingInput.content.references?.length
            ? { contextAttachments: startingInput.content.references }
            : {}),
          at: startingInput.startedAt,
        },
      ],
    }
  }, [showStarting, startingInput])
  const scroll = usePinnedScroll(threadId, 0, {
    ...scrollPosition,
    active: active && (showStarting || !sessionId || view !== undefined),
  })
  useEffect(() => {
    if (!queue?.items.length) setQueueError(undefined)
  }, [queue?.items.length])
  const acknowledge = (requestId: string) => {
    if (!onAcknowledgeRequest || acknowledging.has(requestId)) return
    setAcknowledging((current) => new Set(current).add(requestId))
    void Promise.resolve(onAcknowledgeRequest(requestId)).finally(() => {
      setAcknowledging((current) => {
        if (!current.has(requestId)) return current
        const next = new Set(current)
        next.delete(requestId)
        return next
      })
    })
  }
  const composerNotices: NoticeItem[] = [
    ...unknownOutcomes.map((request): NoticeItem => {
      const hasTurn = request.turnId !== undefined
      const detail = request.input.text.trim()
      return {
        id: `engine:unknown:${request.requestId}`,
        tone: "warning",
        role: "alert",
        ...(detail ? { detail } : {}),
        message: hasTurn
          ? t("The engine accepted this input. Its final outcome is unknown.")
          : t(
              "The engine's outcome is unknown. This input will not be sent again automatically.",
            ),
        ...(!hasTurn && onAcknowledgeRequest
          ? {
              action: {
                label: t("Continue typing"),
                kind: "button",
                disabled: acknowledging.has(request.requestId),
                onClick: () => acknowledge(request.requestId),
              },
            }
          : {}),
        ...(hasTurn && onAcknowledgeRequest
          ? {
              onDismiss: () => acknowledge(request.requestId),
            }
          : {}),
      }
    }),
    ...(!sendingInput &&
    !loading &&
    pendingRequestId !== undefined &&
    !unknownOutcomes.some((request) => request.requestId === pendingRequestId)
      ? [
          {
            id: `engine:pending:${pendingRequestId}`,
            tone: "neutral" as const,
            role: "status" as const,
            message: t(
              "Input acknowledgement is pending. It will not be sent again automatically.",
            ),
          },
        ]
      : []),
    ...(error
      ? [
          {
            id: "engine:error",
            tone: "error" as const,
            role: "alert" as const,
            message: error,
            ...(onDismissError ? { onDismiss: onDismissError } : {}),
          },
        ]
      : []),
    ...(forkError && forkError.sessionId === sessionId
      ? [
          {
            id: "engine:fork-error",
            tone: "error" as const,
            role: "alert" as const,
            message: forkError.message,
            onDismiss: () => setForkError(undefined),
          },
        ]
      : []),
    ...(queue?.failure?.reason || queueError
      ? [
          {
            id: "engine:queue-error",
            tone: "error" as const,
            role: "alert" as const,
            message: queue?.failure?.reason ?? (queueError as string),
            ...(!queue?.failure?.reason
              ? { onDismiss: () => setQueueError(undefined) }
              : {}),
          },
        ]
      : []),
    ...(notices ?? []),
  ]
  const commands = [...extraCommands]
  const commandNames = new Set(commands.map(({ name }) => name.toLowerCase()))
  for (const command of view?.chrome.commands ??
    (sessionId ? [] : (draftCommands ?? []))) {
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
      <ConversationPane
        scope={{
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
          renderTurnActions: (turnId) => {
            if (
              !sessionId ||
              !descriptor?.available ||
              !descriptor.capabilities.forkAtTurn
            )
              return null
            const seq = view?.executionView.turnTimings[turnId]?.completionSeq
            if (!seq) return null
            const disabled =
              forking ||
              configurationDisabled ||
              !!unresolved.length ||
              !!queue?.items.length
            const style =
              "rounded-md p-1 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            return (
              <>
                <button
                  type="button"
                  className={style}
                  disabled={disabled}
                  aria-label={t("Fork from here")}
                  title={t("Fork from here")}
                  onClick={() => void fork(sessionId, seq)}
                >
                  <GitFork className="size-4" />
                </button>
                {!side && onOpenSideChat && (
                  <button
                    type="button"
                    className={style}
                    disabled={disabled}
                    aria-label={t("Start a side chat from here")}
                    title={t("Start a side chat from here")}
                    onClick={() => onOpenSideChat(seq)}
                  >
                    <MessageSquarePlus className="size-4" />
                  </button>
                )}
              </>
            )
          },
          renderApproval: (entry) => {
            const permission = view?.permissions.find(
              (pending) =>
                pending.requestId === entry.permissionRequestId &&
                pending.turnId === entry.turnId,
            )
            if (!permission) return null
            const detail =
              permission.tool && presentTool(permission.tool, t).detail
            return (
              <ApprovalPrompt
                owner={[t(side ? "Side chat" : "Main chat"), session?.title]
                  .filter(Boolean)
                  .join(" · ")}
                key={JSON.stringify([sessionId, permission.requestId])}
                label={t("Permission · {0}", permission.description)}
                activity={
                  permission.background
                    ? t("Background activity")
                    : t("Current turn")
                }
                title={permission.description}
                options={permission.options}
                onChoose={(option) =>
                  onRespondPermission(
                    permission.turnId,
                    permission.requestId,
                    option,
                  )
                }
              >
                {permission.tool && (
                  <>
                    <ToolFileLocations
                      locations={permission.tool.locations}
                      workspaceRoot={cwd}
                    />
                    {detail?.kind === "command" &&
                    !detail.resultText &&
                    !detail.errorMessage ? (
                      <ApprovalTarget
                        entry={{
                          ...entry,
                          action: "command_execution",
                          subject: entry.subject ?? detail.command,
                        }}
                      />
                    ) : (
                      <>
                        {entry.workingDirectory && (
                          <ApprovalTarget
                            entry={{
                              action: entry.action,
                              workingDirectory: entry.workingDirectory,
                            }}
                          />
                        )}
                        <ToolDetailView detail={detail} workspaceRoot={cwd} />
                      </>
                    )}
                  </>
                )}
              </ApprovalPrompt>
            )
          },
        }}
        side={side}
        interactive
        scroll={scroll}
        view={startingView ?? view?.executionView}
        label={t(side ? "Side chat messages" : "Engine conversation")}
        active={active}
        loading={loading}
        find={
          sessionId && view
            ? {
                scopeId: threadId ?? `${apiBase}:${sessionId}`,
                entries: view.executionView.entries,
              }
            : undefined
        }
        emptyState={showStarting ? undefined : emptyState}
        emptyTranscript={emptyTranscript}
        beforeMessages={beforeMessages}
        afterMessages={
          showStarting &&
          startingInput && (
            <EngineStartingStatus
              label={descriptor?.label ?? engineId ?? t("Engine")}
              startedAt={startingInput.startedAt}
            />
          )
        }
        footerNotice={
          <>
            {composerReplacement && composerNotices.length > 0 ? (
              <ComposerNoticeTray items={composerNotices} detached />
            ) : null}
            {footerNotice}
          </>
        }
      >
        {composerReplacement ?? (
          <ComposerSurface
            {...composer}
            notices={composerNotices}
            queuedTray={
              queue?.items.length ? (
                <QueuedInputsView
                  key={sessionId}
                  apiBase={apiBase}
                  embedded
                  queued={queue.items.map(({ id, content, text }) => ({
                    id,
                    input: { content: content ?? textInputDraft(text) },
                  }))}
                  paused={queue.paused}
                  startDisabled={
                    inputBlocked ||
                    sending ||
                    !!activeTurnId ||
                    !!view?.permissions.length
                  }
                  updateQueuedInput={(queueId, draft) => {
                    const content = inputContent(
                      draft,
                      queue.items.find(({ id }) => id === queueId)?.content
                        ?.references,
                    )
                    return queueAction({
                      action: "update",
                      queueId,
                      text: inputContentText(content),
                      content,
                    })
                  }}
                  reorderQueuedInputs={(queueIds) =>
                    queueAction({ action: "reorder", queueIds })
                  }
                  cancelQueuedInput={(queueId) =>
                    queueAction({ action: "cancel", queueId })
                  }
                  startQueuedInput={(queueId) =>
                    queueAction({ action: "start", queueId })
                  }
                />
              ) : undefined
            }
            setPromptDraft={(draft) => {
              if (draft.text.length || draft.attachments.length) warm()
              composer.setPromptDraft(draft)
            }}
            sessionId={sessionId}
            parentSessionId={parentSessionId}
            engineId={engineId}
            editorKey={threadId}
            onOpenSideChat={onOpenSideChat}
            sessionSkills={sessionSkills}
            sessionSkillsError={sessionSkillsError}
            commandPanel={commandPanel}
            {...(dismissCommandPanel ? { dismissCommandPanel } : {})}
            apiBase={apiBase}
            inFlightAttachments={startingInput?.content.attachments}
            historyParts={
              view?.executionView.entries.flatMap((entry) =>
                entry.kind === "user_input" ? [entry.content] : [],
              ) ?? []
            }
            onSubmit={(draft, mode) => {
              if (inputBlocked || sending || submissionBlocked) return
              setQueueError(undefined)
              scroll.jumpToBottom()
              onSubmit(draft, mode)
            }}
            onCancel={cancel}
            modeControls={
              <EngineModeControls
                controls={
                  sessionId && descriptor?.clientPermissionModes
                    ? withClientBypassMode(
                        controls,
                        session?.selectedPermissionMode,
                      )
                    : controls
                }
                clientPermissionModes={descriptor?.clientPermissionModes}
                rememberMode={rememberMode}
                iconOnly={side}
                disabled={configurationDisabled}
                onConfigure={configure}
              />
            }
            modelControls={
              <>
                {view?.chrome.usage && (
                  <ContextWindowIndicator
                    usedTokens={view.chrome.usage.used}
                    capacity={view.chrome.usage.size}
                  />
                )}
                {controls.length ? (
                  <ModelSelector
                    engine={{
                      controls,
                      selectedModel: session?.selectedModel,
                      disabled: configurationDisabled,
                      onConfigure: configure,
                    }}
                  />
                ) : !sessionId && draftLoading ? (
                  <span role="status">{t("Loading settings…")}</span>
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
              : {})}
            canSteer={descriptor?.capabilities.steer === true}
            allowAttachments={
              prompt?.image === true || prompt?.embeddedContext === true
            }
            supportsImages={prompt?.image === true}
            busy={inputBlocked}
            submissionBlocked={submissionBlocked}
            sending={sendingInput}
            editableWhileSending
            stopping={stopping}
            activeTurnId={activeTurnId}
          />
        )}
      </ConversationPane>
    </div>
  )
}
