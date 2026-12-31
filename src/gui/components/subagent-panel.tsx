import { useTranslation } from "../i18n/use-translation.ts"
import { ArrowDown, ArrowLeft, ChevronRight } from "lucide-react"
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import type { ApiSessionDetail } from "../../protocol/application.ts"
import { answerTextParts } from "../../protocol/model-output.ts"
import { attachmentUrl } from "../composer-attachments.ts"
import { contextSourceAttributes } from "../conversation-context.ts"
import {
  appendTurnActivityPage,
  createExecutionViewState,
  type ExecutionEntry,
  type ExecutionViewAction,
  executionEntryKey,
  projectExecutionView,
} from "../../shared/execution-view.ts"
import { usePinnedScroll } from "../hooks/use-pinned-scroll.ts"
import { inputDisplayParts } from "../input-draft.ts"
import {
  hydrateSessionExecution,
  prependSessionTurns,
  reduceSessionExecution,
  readEarlierTurns,
  readTurnActivity,
} from "../lib/session-turn-history.ts"
import { answerNativePermission } from "../lib/conversation-actions.ts"
import { openUrlTarget } from "../lib/open-resource.ts"
import { type AppRpcClient, createAppRpcClient } from "../lib/rpc-client.ts"
import { ApprovalRequests } from "./approval-bar.tsx"
import { ConversationFind } from "./conversation-find.tsx"
import { AgentMessageCell } from "./cells/agent-message-cell.tsx"
import { AssistantMessageCell } from "./cells/assistant-message-cell.tsx"
import { HostedToolCell } from "./cells/hosted-tool-cell.tsx"
import { ImageOutputCell } from "./cells/image-output-cell.tsx"
import { PermissionCell } from "./cells/permission-cell.tsx"
import { ReasoningCell } from "./cells/reasoning-cell.tsx"
import { CompactionCell, PlanCell } from "./cells/session-progress-cell.tsx"
import { ToolCell } from "./cells/tool-cell.tsx"
import { TurnTerminalCell } from "./cells/turn-terminal-cell.tsx"
import { PdfAttachmentCard } from "./pdf-attachment.tsx"
import { VideoAttachmentCard } from "./video-attachment.tsx"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/collapsible.tsx"
import { ScrollArea } from "./ui/scroll-area.tsx"
import "./activity-timeline.css"
import "./subagent-panel.css"

export type SubagentPanelProps = Readonly<{
  sessionId: string
  apiBase: string
  active: boolean
  onBack(): void
  onOpenAgent(sessionId: string): void
}>

export function SubagentPanel(props: SubagentPanelProps) {
  // Reset the complete local lifetime even when a caller changes the child
  // without keying the workspace panel.
  return <ChildTrace key={`${props.apiBase}:${props.sessionId}`} {...props} />
}

function ChildTrace({
  sessionId,
  apiBase,
  active,
  onBack,
  onOpenAgent,
}: SubagentPanelProps) {
  const { t } = useTranslation()
  const [execution, setExecution] = useState(createExecutionViewState)
  const [session, setSession] = useState<ApiSessionDetail>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>()
  const [permissionError, setPermissionError] = useState<string>()
  const [attempt, setAttempt] = useState(0)
  const [historyRevision, setHistoryRevision] = useState(0)
  const [historyBefore, setHistoryBefore] = useState<number>()
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [historyError, setHistoryError] = useState<string>()
  const clientRef = useRef<AppRpcClient | undefined>(undefined)
  const executionRef = useRef(execution)
  const historyEpoch = useRef(0)
  const activityLoads = useRef(new Set<string>())
  // A snapshot watermark can precede undelivered history. Only received
  // durable events advance the cursor used when replacing the connection.
  const lastReceivedEventSeq = useRef(0)
  const containerRef = useRef<HTMLDivElement>(null)
  const scroll = usePinnedScroll(sessionId, historyRevision, { active })
  const view = useMemo(() => projectExecutionView(execution), [execution])
  const dispatch = useCallback((action: ExecutionViewAction) => {
    executionRef.current = reduceSessionExecution(executionRef.current, action)
    setExecution(executionRef.current)
  }, [])

  useEffect(() => {
    // Retrying a terminal subscription error opens a fresh connection.
    void attempt
    // RPC clients support concurrent sessions, but one observer per session.
    // A private connection keeps this trace independent of the main selection.
    const client = createAppRpcClient({ apiBase })
    clientRef.current = client
    let disposed = false
    setLoading(true)
    setLoadingEarlier(false)
    setError(undefined)
    const onStreamUnavailable = (cause: unknown) => {
      if (disposed) return
      dispatch({ type: "stream_unavailable" })
      setLoading(false)
      setError(cause instanceof Error ? cause.message : String(cause))
    }
    const stream = client.openSessionStream(
      sessionId,
      lastReceivedEventSeq.current,
      {
        onHistoryReset: () => {
          if (disposed) return
          historyEpoch.current++
          lastReceivedEventSeq.current = 0
          executionRef.current = createExecutionViewState()
          setExecution(executionRef.current)
          setHistoryRevision((revision) => revision + 1)
          setHistoryBefore(undefined)
          setLoadingEarlier(false)
          setHistoryError(undefined)
          setLoading(true)
          setError(undefined)
          setPermissionError(undefined)
        },
        onSnapshot: (response) => {
          if (disposed) return
          const snapshot = response.session
          setSession(snapshot)
          setHistoryBefore(response.historyBefore)
          lastReceivedEventSeq.current = snapshot.seq
          executionRef.current = hydrateSessionExecution(response)
          setExecution(executionRef.current)
          setLoading(false)
        },
        onEvent: (event) => {
          if (
            disposed ||
            event.sessionId !== sessionId ||
            event.seq <= lastReceivedEventSeq.current
          )
            return
          lastReceivedEventSeq.current = event.seq
          dispatch({ type: "durable", event })
        },
        onTransient: (event) => {
          if (disposed || event.sessionId !== sessionId) return
          dispatch({ type: "transient", event })
        },
        onReady: () => {
          if (disposed) return
          setError(undefined)
          setLoading(false)
        },
        onDisconnected: onStreamUnavailable,
        onError: onStreamUnavailable,
      },
    )
    return () => {
      disposed = true
      clientRef.current = undefined
      stream.close()
      client.close()
    }
  }, [apiBase, sessionId, attempt, dispatch])

  const loadEarlier = async (): Promise<void> => {
    const client = clientRef.current
    const rolloutId = session?.rolloutId
    if (
      client === undefined ||
      rolloutId === undefined ||
      historyBefore === undefined ||
      loadingEarlier
    )
      return
    const epoch = historyEpoch.current
    const isCurrent = () =>
      clientRef.current === client && historyEpoch.current === epoch
    setLoadingEarlier(true)
    setHistoryError(undefined)
    try {
      const page = await readEarlierTurns(client, {
        sessionId,
        rolloutId,
        before: historyBefore,
      })
      if (!isCurrent()) return
      executionRef.current = prependSessionTurns(
        executionRef.current,
        page.turns,
      )
      setExecution(executionRef.current)
      setHistoryBefore(page.historyBefore)
    } catch (cause) {
      if (isCurrent())
        setHistoryError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (isCurrent()) setLoadingEarlier(false)
    }
  }

  const loadActivity = async (turnId: string): Promise<void> => {
    const client = clientRef.current
    const rolloutId = session?.rolloutId
    const before = executionRef.current.deferredTurnActivity[turnId]
    if (!client || !rolloutId || before === undefined || before === "loaded")
      return
    const epoch = historyEpoch.current
    const key = `${epoch}:${turnId}`
    if (activityLoads.current.has(key)) return
    activityLoads.current.add(key)
    const isCurrent = () =>
      clientRef.current === client && historyEpoch.current === epoch
    setHistoryError(undefined)
    try {
      const page = await readTurnActivity(client, {
        sessionId,
        rolloutId,
        turnId,
        before,
      })
      if (
        !isCurrent() ||
        executionRef.current.deferredTurnActivity[turnId] !== before
      )
        return
      executionRef.current = appendTurnActivityPage(
        executionRef.current,
        turnId,
        page.events,
        page.nextBefore,
      )
      setExecution(executionRef.current)
    } catch (cause) {
      if (isCurrent())
        setHistoryError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      activityLoads.current.delete(key)
    }
  }

  useLayoutEffect(() => {
    if (active) scroll.onLayoutChange()
  }, [active, scroll.onLayoutChange])

  const pending = view.entries.filter(
    (entry): entry is Extract<ExecutionEntry, { kind: "permission" }> =>
      entry.kind === "permission" && entry.state !== "resolved",
  )
  const reversedEntries = [...view.entries].reverse()
  const latestTurn = reversedEntries.find((entry) => "turnId" in entry)
  const latestTerminal =
    latestTurn && "turnId" in latestTurn
      ? reversedEntries.find(
          (entry) =>
            entry.kind === "turn_terminal" &&
            entry.turnId === latestTurn.turnId,
        )
      : undefined
  const status = error
    ? "unavailable"
    : loading
      ? "loading"
      : pending.length > 0
        ? "waiting"
        : view.activeTurnId
          ? view.activeRetry
            ? "retrying"
            : "running"
          : latestTerminal?.kind === "turn_terminal"
            ? latestTerminal.state
            : Object.values(view.turnTimings).some((turn) => turn.completedAt)
              ? "completed"
              : "idle"
  const statusLabel = {
    unavailable: "Unavailable",
    loading: "Loading trace",
    waiting: "Awaiting approval",
    retrying: "Retrying",
    running: "Working",
    failed: "Failed",
    cancelled: "Cancelled",
    truncated: "Completed · truncated",
    refused: "Completed · refused",
    interrupted: "Interrupted",
    completed: "Completed",
    idle: "Idle",
  } as const
  const blocks = useMemo(() => {
    const assistants = new Map<
      string,
      Extract<ExecutionEntry, { kind: "assistant" }>[]
    >()
    for (const entry of view.entries) {
      if (entry.kind !== "assistant") continue
      const id = entry.source?.itemId ?? entry.itemId
      assistants.set(id, [...(assistants.get(id) ?? []), entry])
    }
    const answers = new Map<
      string,
      {
        itemIds: readonly string[]
        entry: Extract<ExecutionEntry, { kind: "assistant" }>
      }
    >()
    for (const [turnId, timing] of Object.entries(view.turnTimings)) {
      if (
        timing.completedAt === undefined ||
        timing.outcome?.status !== "completed" ||
        timing.outcome.answerItemIds === undefined ||
        view.activeTurnId === turnId
      )
        continue
      const itemIds = timing.outcome.answerItemIds
      if (itemIds.some((id) => !assistants.has(id))) continue
      const pieces = itemIds
        .flatMap((id) => answerTextParts(assistants.get(id) ?? []))
        .filter((entry) => entry.turnId === turnId)
      const last = pieces.at(-1)
      if (last === undefined) continue
      answers.set(turnId, {
        itemIds: pieces.map((piece) => piece.itemId),
        entry: {
          ...last,
          text: pieces.map((entry) => entry.text).join(""),
          incomplete: pieces.some((entry) => entry.incomplete),
          sources: pieces.flatMap((piece) =>
            (piece.sources ?? []).map((source) => ({
              ...source,
              id: JSON.stringify([piece.itemId, source.id]),
            })),
          ),
        },
      })
    }
    const entries = view.entries.flatMap<ExecutionEntry>((entry) => {
      if (entry.kind !== "assistant") return [entry]
      const answer = answers.get(entry.turnId)
      if (answer === undefined || !answer.itemIds.includes(entry.itemId))
        return [entry]
      return entry.itemId === answer.entry.itemId ? [answer.entry] : []
    })
    type Block = {
      key: string
      activity: boolean
      entries: ExecutionEntry[]
      turnId?: string
    }
    const result: Block[] = []
    const deferred = new Map<string, Block>()
    const turnsByInput = new Map(
      Object.entries(view.turnTimings).map(([turnId, timing]) => [
        timing.inputId,
        turnId,
      ]),
    )
    for (const entry of entries) {
      const input = entry.kind === "user_input" || entry.kind === "agent_input"
      const turnId = input ? turnsByInput.get(entry.inputId) : entry.turnId
      let turnActivity = turnId === undefined ? undefined : deferred.get(turnId)
      if (
        turnId !== undefined &&
        turnActivity === undefined &&
        view.deferredTurnActivity?.[turnId] !== undefined
      ) {
        turnActivity = {
          key: `activity:${turnId}`,
          activity: true,
          entries: [],
          turnId,
        }
        deferred.set(turnId, turnActivity)
        if (input)
          result.push({
            key: executionEntryKey(entry),
            activity: false,
            entries: [entry],
          })
        result.push(turnActivity)
        if (input) continue
      }
      if (entry.kind === "reasoning" && entry.format === "redacted") continue
      const activity =
        (entry.kind === "tool" &&
          entry.execution.type !== "collaboration_tool_call" &&
          entry.state !== "failed" &&
          entry.state !== "interrupted") ||
        entry.kind === "reasoning" ||
        (entry.kind === "permission" && entry.state === "resolved")
      const previous = result.at(-1)
      if (activity && turnActivity !== undefined)
        turnActivity.entries.push(entry)
      else if (activity && previous?.activity && previous.turnId === undefined)
        previous.entries.push(entry)
      else
        result.push({
          key: executionEntryKey(entry),
          activity,
          entries: [entry],
        })
    }
    return result.filter(
      (block) =>
        block.entries.length > 0 ||
        (block.turnId !== undefined &&
          view.deferredTurnActivity?.[block.turnId] !== "loaded"),
    )
  }, [
    view.entries,
    view.turnTimings,
    view.activeTurnId,
    view.deferredTurnActivity,
  ])
  const renderEntry = (entry: ExecutionEntry) => (
    <TraceEntry
      key={executionEntryKey(entry)}
      entry={entry}
      sessionId={sessionId}
      apiBase={apiBase}
      workspaceRoot={view.workingDirectory}
      onOpenAgent={onOpenAgent}
    />
  )

  return (
    <section className="subagent-panel" aria-label={t("Child agent execution")}>
      <header className="subagent-panel-header">
        <button
          type="button"
          onClick={onBack}
          className="subagent-back"
          aria-label={t("Back to agents")}
        >
          <ArrowLeft size={15} />
        </button>
        <div className="subagent-heading">
          <h2 title={session?.title ?? sessionId}>
            {session?.title ?? sessionId}
          </h2>
        </div>
        <span className="subagent-status" data-status={status} role="status">
          <span data-running={Boolean(view.activeTurnId)} />
          {t(statusLabel[status])}
        </span>
      </header>
      <div
        ref={containerRef}
        className="subagent-trace-surface"
        data-conversation-pane=""
      >
        {!loading ? (
          <ConversationFind
            key={sessionId}
            sessionId={sessionId}
            apiBase={apiBase}
            scopeId={`subagent:${apiBase}:${sessionId}`}
            side
            enabled={active}
            containerRef={containerRef}
            contentRef={scroll.contentRef}
            onJump={scroll.jumpToFindMatch}
            entries={view.entries}
            history={{
              rolloutId: session?.rolloutId,
              inputCount: session?.counts.inputs,
              activeTurnId: view.activeTurnId,
              completionSeq: session?.latestCompletionSeq,
              before: historyBefore,
              loading: loadingEarlier,
              onHistoricalMatch: () => {
                if (historyBefore !== undefined) void loadEarlier()
              },
            }}
          />
        ) : null}
        <ScrollArea
          className="min-h-0 min-w-0 flex-1"
          viewportRef={scroll.viewportRef}
          onScroll={scroll.onScroll}
        >
          <div ref={scroll.contentRef} className="subagent-trace">
            {historyBefore !== undefined ? (
              <button
                type="button"
                className="subagent-activity-trigger"
                disabled={loadingEarlier}
                onClick={() => void loadEarlier()}
              >
                {loadingEarlier
                  ? t("Loading conversation history…")
                  : t("Earlier")}
              </button>
            ) : null}
            {historyError === undefined ? null : (
              <p role="alert" className="subagent-error">
                {historyError}
              </p>
            )}
            {blocks.length === 0 ? (
              <p className="subagent-empty">
                {loading
                  ? t("Loading child execution…")
                  : t("No execution yet.")}
              </p>
            ) : (
              blocks.map((block) =>
                block.activity ? (
                  <Collapsible
                    key={block.key}
                    className="subagent-activity"
                    onOpenChange={(open) => {
                      if (
                        open &&
                        block.turnId !== undefined &&
                        view.deferredTurnActivity?.[block.turnId] === "unloaded"
                      )
                        void loadActivity(block.turnId)
                    }}
                  >
                    <CollapsibleTrigger className="subagent-activity-trigger">
                      <ChevronRight size={14} />
                      {t("Activity")}
                      {block.entries.length === 0 ? null : (
                        <span>
                          {block.entries.length}{" "}
                          {block.entries.length === 1 ? "step" : "steps"}
                        </span>
                      )}
                    </CollapsibleTrigger>
                    <CollapsibleContent className="subagent-activity-content">
                      {block.turnId !== undefined &&
                      view.deferredTurnActivity?.[block.turnId] !== "loaded" ? (
                        <button
                          type="button"
                          onClick={() => void loadActivity(block.turnId ?? "")}
                        >
                          {t("Load earlier activity")}
                        </button>
                      ) : null}
                      <ol
                        className="agent-timeline"
                        aria-label={t("Subagent activity")}
                      >
                        {block.entries.map((entry) => (
                          <li
                            key={executionEntryKey(entry)}
                            className="agent-timeline-item"
                            data-kind={entry.kind}
                          >
                            {renderEntry(entry)}
                          </li>
                        ))}
                      </ol>
                    </CollapsibleContent>
                  </Collapsible>
                ) : (
                  <div key={block.key}>{block.entries.map(renderEntry)}</div>
                ),
              )
            )}
            {view.activeRetry ? (
              <p role="status" className="subagent-notice">
                {view.activeRetry.maxAttempts === undefined
                  ? t("Waiting for network.")
                  : t(
                      "Retrying · attempt {0} of {1}.",
                      view.activeRetry.nextAttempt,
                      view.activeRetry.maxAttempts,
                    )}
                {view.activeRetry.message}
              </p>
            ) : null}
          </div>
        </ScrollArea>
        {!scroll.atBottom ? (
          <button
            type="button"
            className="subagent-jump"
            aria-label={t("Jump to latest child output")}
            onClick={scroll.jumpToBottom}
          >
            <ArrowDown size={15} />
            {t("Latest")}
          </button>
        ) : null}
      </div>
      {error ? (
        <div className="subagent-error" role="alert">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setAttempt((value) => value + 1)}
          >
            {t("Retry")}
          </button>
        </div>
      ) : null}
      {permissionError ? (
        <p className="subagent-error" role="alert">
          {permissionError}
        </p>
      ) : null}
      <ApprovalRequests
        owner={`${t("Subagent")} · ${session?.title ?? sessionId}`}
        pending={pending}
        isResolving={(id) =>
          pending.some(
            (entry) =>
              entry.permissionRequestId === id && entry.state === "resolving",
          )
        }
        onResolve={(_turnId, permissionRequestId, behavior) => {
          const client = clientRef.current
          if (!client) return
          dispatch({
            type: "permission_resolving",
            permissionRequestId,
            behavior,
          })
          setPermissionError(undefined)
          try {
            answerNativePermission(client, permissionRequestId, behavior)
          } catch (cause) {
            dispatch({
              type: "permission_retry",
              permissionRequestId,
              behavior,
            })
            setPermissionError(
              cause instanceof Error ? cause.message : String(cause),
            )
          }
        }}
      />
    </section>
  )
}

function TraceEntry({
  entry,
  sessionId,
  apiBase,
  workspaceRoot,
  onOpenAgent,
}: Readonly<{
  entry: ExecutionEntry
  sessionId: string
  apiBase: string
  workspaceRoot: string | undefined
  onOpenAgent(sessionId: string): void
}>) {
  const { t } = useTranslation()
  const [openError, setOpenError] = useState<string>()
  switch (entry.kind) {
    case "agent_input":
      return <AgentMessageCell entry={entry} sessionId={sessionId} />
    case "user_input":
      return (
        <article
          className="subagent-task"
          {...contextSourceAttributes({
            kind: "message",
            label: t("Task"),
            sessionId,
            messageId: entry.inputId,
          })}
        >
          <h3 data-find-ignore="">{t("Task")}</h3>
          {inputDisplayParts(entry.content).map((part, index) =>
            part.type === "text" ? (
              <p // biome-ignore lint/suspicious/noArrayIndexKey: Admitted user parts are immutable within this input ID.
                key={`${entry.inputId}:${index}`}
              >
                {part.text}
              </p>
            ) : part.type === "video" ? (
              <VideoAttachmentCard
                // biome-ignore lint/suspicious/noArrayIndexKey: Repeated immutable attachment slots.
                key={`${entry.inputId}:${index}`}
                attachment={part}
                apiBase={apiBase}
              />
            ) : part.type === "document" ? (
              <PdfAttachmentCard
                // biome-ignore lint/suspicious/noArrayIndexKey: Part slots distinguish repeated references to the same asset.
                key={`${entry.inputId}:${index}`}
                attachment={part}
                apiBase={apiBase}
              />
            ) : (
              <a
                // biome-ignore lint/suspicious/noArrayIndexKey: Admitted user parts are immutable within this input ID.
                key={`${entry.inputId}:${index}`}
                href={attachmentUrl(part, apiBase)}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => {
                  event.preventDefault()
                  setOpenError(undefined)
                  void openUrlTarget({
                    kind: "url",
                    url: attachmentUrl(part, apiBase),
                  }).catch((error: unknown) =>
                    setOpenError(
                      error instanceof Error
                        ? error.message
                        : t("Could not open image"),
                    ),
                  )
                }}
              >
                <img
                  src={attachmentUrl(part, apiBase)}
                  alt={part.name}
                  loading="lazy"
                />
              </a>
            ),
          )}
          {openError === undefined ? null : (
            <p role="alert" data-find-ignore="">
              {openError}
            </p>
          )}
          {entry.contextAttachments?.map((excerpt) => (
            <blockquote key={excerpt.id} data-find-ignore="">
              <cite>{excerpt.source.label}</cite>
              <p>{excerpt.text}</p>
              {excerpt.comment ? <p>{excerpt.comment}</p> : null}
            </blockquote>
          ))}
        </article>
      )
    case "assistant":
      return (
        <AssistantMessageCell
          entry={entry}
          sessionId={sessionId}
          apiBase={apiBase}
          workspaceRoot={workspaceRoot}
          className="markdown-compact"
          sourceLabel="Child agent answer"
        />
      )
    case "reasoning":
      return (
        <ReasoningCell
          entry={entry}
          workspaceRoot={workspaceRoot}
          apiBase={apiBase}
        />
      )
    case "plan":
      return <PlanCell plan={entry.plan} />
    case "compaction":
      return <CompactionCell entry={entry} />
    case "tool":
      return (
        <ToolCell
          entry={entry}
          apiBase={apiBase}
          workspaceRoot={workspaceRoot}
          onOpenSession={async (id) => onOpenAgent(id)}
        />
      )
    case "hosted_tool":
      return <HostedToolCell entry={entry} />
    case "image_output":
      return <ImageOutputCell image={entry.image} apiBase={apiBase} />
    case "permission":
      return <PermissionCell entry={entry} />
    case "turn_terminal":
      return <TurnTerminalCell entry={entry} />
  }
}
