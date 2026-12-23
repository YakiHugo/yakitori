import { ChevronRight, Info } from "lucide-react"
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
} from "react"
import type { ModelToolContentBlock } from "../../protocol/conversation.ts"
import { answerTextParts } from "../../protocol/model-output.ts"
import { parseUserQuestions } from "../../protocol/user-interaction.ts"
import { buildComputerAppContext } from "../computer-activity.ts"
import {
  groupConversationActivity,
  isComputerOnlyBatch,
  isComputerToolEntry,
} from "../conversation-activity.ts"
import {
  type ActiveModelRetry,
  type ExecutionEntry,
  executionEntryKey,
  type TurnActivityPage,
  type TurnTiming,
} from "../execution-view.ts"
import { translate, useTranslation } from "../i18n/use-translation.ts"
import { cn } from "../lib/utils.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import { useThreadScopeState } from "../store/thread-scope-store.ts"
import { useWorkspaceStore } from "../store/workspace-store.ts"
import { ActivityBatch } from "./activity-batch.tsx"
import { ComputerActivityCard } from "./computer-activity-card.tsx"
import { ComputerActivityContext } from "./computer-activity-context.ts"
import { AgentMessageCell } from "./cells/agent-message-cell.tsx"
import { AssistantMessageCell } from "./cells/assistant-message-cell.tsx"
import { HostedToolCell } from "./cells/hosted-tool-cell.tsx"
import { ImageOutputCell } from "./cells/image-output-cell.tsx"
import { PermissionCell } from "./cells/permission-cell.tsx"
import { ReasoningCell } from "./cells/reasoning-cell.tsx"
import {
  CompactionCell,
  PlanCell,
  QuestionAnswerCell,
} from "./cells/session-progress-cell.tsx"
import { ToolCell } from "./cells/tool-cell.tsx"
import { ToolResultParts } from "./cells/tool-result-parts.tsx"
import { TurnTerminalCell } from "./cells/turn-terminal-cell.tsx"
import { UserMessageCell } from "./cells/user-message-cell.tsx"
import {
  type ContextSourceNavigation,
  findContextSource,
  revealContextSourceEvent,
} from "./excerpt-source.tsx"
import { reasoningSections } from "./reasoning-trace.tsx"
import {
  QuestionRecord,
  type QuestionReply,
  useQuestionRecords,
} from "./question-choices.tsx"
import { ResponseActions } from "./response-actions.tsx"
import { TranscriptDisclosureContent } from "./transcript-disclosure.tsx"
import { TranscriptPresenterSlot } from "./transcript-presenters.tsx"
import { TurnActivityLabel } from "./turn-activity-label.tsx"
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.tsx"
import "./activity-timeline.css"

import type { ExecutionView } from "../execution-view.ts"
import {
  type ConversationCapabilities,
  ConversationScopeContext,
  useConversationScope,
} from "./conversation-scope.tsx"

type InputEntry = Extract<
  ExecutionEntry,
  { kind: "user_input" | "agent_input" }
>
type TurnEntries = { turnId: string; entries: ExecutionEntry[] }

function groupEntries(
  view: ExecutionView,
  inlineQuestions: boolean,
  replies: ReadonlyMap<string, readonly QuestionReply[]>,
) {
  const blocks: (InputEntry | TurnEntries)[] = []
  const turns = new Map<string, TurnEntries>()
  const turnsByInput = new Map<string, TurnEntries>()
  const questions = new Set<string>()
  const answerInputs = new Set<string>()
  const pending: InputEntry[] = []
  for (const entry of view.entries) {
    if (
      inlineQuestions &&
      entry.kind === "tool" &&
      entry.execution.name === "request_user_input_async" &&
      !entry.resultError &&
      parseUserQuestions(entry.output) !== undefined
    )
      questions.add(entry.toolCallId)
    if (entry.kind === "user_input" && entry.questionId) {
      if (questions.has(entry.questionId) && entry.steered) continue
      answerInputs.add(entry.inputId)
    }
    if (!("turnId" in entry)) {
      const optimistic =
        entry.kind === "user_input" &&
        entry.inputId === `pending_${entry.requestId}`
      if (
        optimistic &&
        view.activeTurnId &&
        view.activeTurnId !== entry.requestId
      ) {
        pending.push(entry)
        continue
      }
      // Preflight activity can precede admission of the prompt that opened
      // this turn. Keep that prompt in front even when replaying older pages.
      const started =
        optimistic && entry.requestId
          ? turns.get(entry.requestId)
          : turnsByInput.get(entry.inputId)
      if (started) blocks.splice(blocks.lastIndexOf(started), 0, entry)
      else blocks.push(entry)
      continue
    }
    let turn = turns.get(entry.turnId)
    if (!turn) {
      turn = { turnId: entry.turnId, entries: [] }
      turns.set(entry.turnId, turn)
      const inputId = view.turnTimings[entry.turnId]?.inputId
      if (inputId !== undefined) turnsByInput.set(inputId, turn)
      blocks.push(turn)
    }
    turn.entries.push(entry)
  }
  // Some turns have no visible items yet, or only unloaded history.
  const missing = new Set(replies.keys())
  for (const [turnId, page] of Object.entries(
    view.deferredTurnActivity ?? {},
  )) {
    if (page !== "loaded") missing.add(turnId)
  }
  if (view.activeTurnId) missing.add(view.activeTurnId)
  for (const turnId of missing) {
    if (turns.has(turnId)) continue
    const inputId = view.turnTimings[turnId]?.inputId
    const index = blocks.findIndex(
      (block) => "inputId" in block && block.inputId === inputId,
    )
    if (
      index < 0 &&
      turnId !== view.activeTurnId &&
      !view.deferredTurnActivity?.[turnId]
    )
      continue
    blocks.splice(index < 0 ? blocks.length : index + 1, 0, {
      turnId,
      entries: [],
    })
  }
  blocks.push(...pending)
  return { blocks, questions, answerInputs }
}

export function ConversationMessages({
  view,
  historyRevision = 0,
  onInputRef,
  capabilities,
}: Readonly<{
  view: ExecutionView
  historyRevision?: number
  onInputRef?: (inputId: string, node: HTMLDivElement | null) => void
  capabilities?: ConversationCapabilities
}>) {
  const scope = useConversationScope()
  const sessionId = scope.sessionId
  const inlineQuestions =
    scope.interactiveQuestions &&
    (capabilities ?? scope.capabilities).historyOwnership === "canonical"
  const [replies] = useQuestionRecords(scope.threadId, sessionId)
  const { blocks, questions, answerInputs } = groupEntries(
    view,
    inlineQuestions,
    replies,
  )
  const queued = new Set(view.queuedInputIds)
  const messages = (
    <>
      {blocks.map((block) => {
        if ("inputId" in block) {
          if (block.kind === "user_input" && block.questionId)
            return questions.has(block.questionId) ? null : (
              <QuestionAnswerCell key={block.inputId} reply={block} />
            )
          return (
            <div
              key={block.inputId}
              ref={(node) => onInputRef?.(block.inputId, node)}
            >
              <TranscriptPresenterSlot
                name="entry"
                context={{ entry: block }}
                fallback={
                  block.kind === "agent_input" ? (
                    <AgentMessageCell entry={block} sessionId={sessionId} />
                  ) : (
                    <UserMessageCell
                      entry={block}
                      queued={queued.has(block.inputId)}
                    />
                  )
                }
              />
            </div>
          )
        }
        const { turnId, entries } = block
        const active = turnId === view.activeTurnId
        const timing = view.turnTimings[turnId]
        const activityPage = view.deferredTurnActivity?.[turnId]
        // Prepending history can replace the scroll anchor. Loading a turn's
        // own deferred steps should instead keep its open controls mounted.
        const anchor =
          entries[0] && activityPage === undefined
            ? executionEntryKey(entries[0])
            : turnId
        return (
          <TurnBlock
            key={`${historyRevision}:${turnId}:${anchor}`}
            turnId={turnId}
            activityPage={activityPage}
            entries={entries}
            followsAnswer={
              timing?.inputId !== undefined && answerInputs.has(timing.inputId)
            }
            active={active}
            timing={timing}
            finalAnswerItemIds={view.finalAnswerItemIds?.[turnId]}
            retry={active ? view.activeRetry : undefined}
            replies={replies.get(turnId)}
          />
        )
      })}
    </>
  )
  return capabilities === undefined ? (
    messages
  ) : (
    <ConversationScopeContext.Provider value={{ ...scope, capabilities }}>
      {messages}
    </ConversationScopeContext.Provider>
  )
}

type AssistantEntry = Extract<ExecutionEntry, { kind: "assistant" }>
type FinalAnswer = Readonly<{
  itemIds: readonly string[]
  entry: AssistantEntry
}>

function completedAnswer(
  entries: readonly ExecutionEntry[],
  itemIds: readonly string[] | undefined,
): FinalAnswer | undefined {
  if (
    entries.some(
      (entry) =>
        entry.kind === "turn_terminal" &&
        ["failed", "cancelled", "interrupted"].includes(entry.state),
    )
  )
    return undefined
  if (itemIds === undefined) {
    const last = entries.findLast(
      (entry) =>
        entry.kind !== "permission" &&
        entry.kind !== "compaction" &&
        entry.kind !== "image_output" &&
        entry.kind !== "turn_terminal",
    )
    if (last?.kind !== "assistant") return undefined
    itemIds = [last.source?.itemId ?? last.itemId]
  }
  const messages = new Map<string, AssistantEntry[]>()
  for (const entry of entries) {
    if (entry.kind !== "assistant") continue
    const id = entry.source?.itemId ?? entry.itemId
    const pieces = messages.get(id)
    if (pieces) pieces.push(entry)
    else messages.set(id, [entry])
  }
  if (itemIds.some((id) => !messages.has(id))) return undefined
  return composeFinalAnswer(
    itemIds
      .flatMap((id) => answerTextParts(messages.get(id) ?? []))
      .filter((entry) => !entry.refusal),
  )
}

function composeFinalAnswer(
  pieces: readonly AssistantEntry[],
): FinalAnswer | undefined {
  const last = pieces.at(-1)
  if (last === undefined) return undefined
  if (pieces.length === 1) return { itemIds: [last.itemId], entry: last }
  let text = ""
  const incomplete = pieces.some((entry) => entry.incomplete)
  const sources = pieces.flatMap((piece) => {
    const offset = text.length
    text += piece.text
    return (piece.sources ?? []).map((source) => ({
      ...source,
      // Citation IDs are local to each recorded assistant item.
      id: JSON.stringify([piece.itemId, source.id]),
      ...(source.mentions === undefined || offset === 0
        ? {}
        : {
            mentions: source.mentions.map(({ responseSpan, ...mention }) => ({
              ...mention,
              responseSpan: {
                start: responseSpan.start + offset,
                end: responseSpan.end + offset,
              },
            })),
          }),
    }))
  })
  return {
    itemIds: pieces.map((piece) => piece.itemId),
    entry: { ...last, text, incomplete, sources },
  }
}

type ToolMedia = Readonly<{
  kind: "tool_media"
  toolCallId: string
  parts: readonly ModelToolContentBlock[]
}>

type TurnRun =
  | Readonly<{
      kind: "activity"
      id: string
      entries: readonly ExecutionEntry[]
    }>
  | Readonly<{
      kind: "activity_media"
      id: string
      entry: ToolMedia
    }>
  | Readonly<{ kind: "output"; id: string; entry: ExecutionEntry }>
  | Readonly<{ kind: "replies"; id: string }>

const TurnBlock = memo(
  function TurnBlock({
    turnId,
    activityPage,
    entries,
    followsAnswer,
    active,
    timing,
    finalAnswerItemIds,
    retry,
    replies,
  }: Readonly<{
    turnId: string
    activityPage: TurnActivityPage | undefined
    entries: readonly ExecutionEntry[]
    followsAnswer: boolean
    active: boolean
    timing: TurnTiming | undefined
    finalAnswerItemIds: readonly string[] | undefined
    retry: ActiveModelRetry | undefined
    replies: readonly QuestionReply[] | undefined
  }>) {
    const { t } = useTranslation()
    const {
      threadId,
      sessionId,
      apiBase,
      loadTurnActivity,
      focusItemId,
      renderTurnActions,
    } = useConversationScope()
    const focused =
      focusItemId !== undefined &&
      entries.some((entry) =>
        entry.kind === "tool"
          ? entry.execution.itemId === focusItemId
          : "itemId" in entry && entry.itemId === focusItemId,
      )
    const [liveActivityCollapsed, setLiveActivityCollapsed] =
      useThreadScopeState(threadId, `turn:${turnId}:live-collapsed`, false)
    const [activityExpanded, setActivityExpanded] = useThreadScopeState(
      threadId,
      `turn:${turnId}:activity-expanded`,
      focused,
    )
    const [sourceNavigation, setSourceNavigation] =
      useState<ContextSourceNavigation>()
    useEffect(() => {
      const revealSource = (event: Event) => {
        const navigation = (event as CustomEvent<ContextSourceNavigation>)
          .detail
        const { source } = navigation
        if (
          source.kind !== "message" ||
          source.sessionId !== sessionId ||
          !entries.some(
            (entry) =>
              entry.kind === "assistant" && entry.itemId === source.messageId,
          )
        )
          return
        setActivityExpanded(true)
        setLiveActivityCollapsed(false)
        setSourceNavigation(navigation)
      }
      window.addEventListener(revealContextSourceEvent, revealSource)
      return () =>
        window.removeEventListener(revealContextSourceEvent, revealSource)
    }, [entries, sessionId, setActivityExpanded, setLiveActivityCollapsed])
    useLayoutEffect(() => {
      // Navigation can only scroll after the collapsed source has mounted.
      if (sourceNavigation)
        findContextSource(sourceNavigation.source)?.scrollIntoView(
          sourceNavigation.options,
        )
    }, [sourceNavigation])
    const contentId = useId()
    const labelId = useId()
    const completed =
      !active &&
      (timing?.completedAt !== undefined || timing?.outcome !== undefined)
    const finalAnswer = useMemo(
      () =>
        completed
          ? completedAnswer(
              entries,
              finalAnswerItemIds ??
                (timing.outcome?.status === "completed"
                  ? timing.outcome.answerItemIds
                  : undefined),
            )
          : undefined,
      [completed, entries, finalAnswerItemIds, timing],
    )
    const livePieces = useMemo(() => {
      if (!active) return []
      const assistants = entries.filter(
        (entry): entry is AssistantEntry =>
          entry.kind === "assistant" &&
          !entry.refusal &&
          entry.purpose !== "commentary",
      )
      const explicit = assistants.filter(
        (entry) => entry.purpose === "final_answer",
      )
      return explicit.length > 0 || assistants.length !== entries.length
        ? explicit
        : assistants
    }, [entries, active])
    const firstLivePiece = livePieces[0]
    const unmarked =
      firstLivePiece !== undefined && firstLivePiece.purpose === undefined
        ? JSON.stringify([sessionId, firstLivePiece.itemId])
        : undefined
    const [settledUnmarked, setSettledUnmarked] = useState<string>()
    useEffect(() => {
      if (unmarked === undefined) return
      // Let adjacent tool and reasoning updates claim the process layout
      // before moving an unmarked reply. Text continues updating in place.
      const timer = setTimeout(() => setSettledUnmarked(unmarked), 120)
      return () => clearTimeout(timer)
    }, [unmarked])
    const answer = useMemo(
      () =>
        finalAnswer ??
        (unmarked === undefined || settledUnmarked === unmarked
          ? composeFinalAnswer(livePieces)
          : undefined),
      [finalAnswer, unmarked, settledUnmarked, livePieces],
    )
    const hasDeferredActivity =
      activityPage !== undefined && activityPage !== "loaded"
    const visibleAnswer = answer?.entry
    const { runs, reasoning } = useMemo(() => {
      const answerItemIds = new Set(answer?.itemIds)
      if (
        active &&
        settledUnmarked !== undefined &&
        unmarked !== settledUnmarked
      ) {
        // Keep an already visible opening in place when a later tool reveals
        // that an unmarked reply was a preamble. Completion seals the answer.
        let previewed = false
        for (const entry of entries) {
          if (
            entry.kind !== "assistant" ||
            entry.refusal ||
            entry.purpose !== undefined
          )
            break
          if (JSON.stringify([sessionId, entry.itemId]) === settledUnmarked)
            previewed = true
          if (previewed) answerItemIds.add(entry.itemId)
        }
      }
      const standaloneCompaction =
        !hasDeferredActivity &&
        entries.length > 0 &&
        entries.every((entry) => entry.kind === "compaction")
      let lastActivityIndex = -1
      for (let index = entries.length - 1; index >= 0; index--) {
        const entry = entries[index]
        if (entry === undefined) continue
        if (
          entry.kind === "image_output" ||
          entry.kind === "turn_terminal" ||
          (entry.kind === "assistant" &&
            (answerItemIds.has(entry.itemId) || entry.refusal)) ||
          (entry.kind === "reasoning" &&
            (entry.format === "redacted" ||
              (!entry.incomplete && entry.text.trim().length === 0)))
        )
          continue
        lastActivityIndex = index
        break
      }
      const runs: TurnRun[] = []
      // The approval already contains the command. A requested tool hasn't
      // started running while its corresponding permission is outstanding.
      const awaitingApproval = new Set(
        entries.flatMap((entry) =>
          entry.kind === "permission" && entry.state === "requested"
            ? [entry.toolCallId]
            : [],
        ),
      )
      let activity: ExecutionEntry[] = []
      let prose: AssistantEntry[] = []
      const flushActivity = () => {
        const first = activity[0]
        if (first === undefined) return
        runs.push({
          kind: "activity",
          id: `activity:${executionEntryKey(first)}`,
          entries: activity,
        })
        activity = []
      }
      const pushActivityMedia = (entry: ToolMedia) => {
        flushActivity()
        runs.push({
          kind: "activity_media",
          id: `media:${entry.toolCallId}`,
          entry,
        })
      }
      const pushOutput = (entry: ExecutionEntry) => {
        flushActivity()
        runs.push({
          kind: "output",
          id: executionEntryKey(entry),
          entry,
        })
      }
      const flushAnswer = () => {
        const part = composeFinalAnswer(prose)
        prose = []
        if (part !== undefined) pushOutput(part.entry)
      }
      for (const [index, entry] of entries.entries()) {
        if (entry.kind === "reasoning" && entry.format === "redacted") continue
        if (
          entry.kind === "tool" &&
          entry.state === "requested" &&
          awaitingApproval.has(entry.toolCallId)
        )
          continue
        if (entry.kind === "assistant" && answerItemIds.has(entry.itemId)) {
          flushActivity()
          prose.push(entry)
          continue
        }
        flushAnswer()
        const finalImage =
          entry.kind === "image_output" && index > lastActivityIndex
        const pinned =
          entry.kind === "user_input" ||
          entry.kind === "agent_input" ||
          entry.kind === "turn_terminal" ||
          (entry.kind === "compaction" && standaloneCompaction) ||
          finalImage ||
          (entry.kind === "assistant" && entry.refusal) ||
          (entry.kind === "permission" && entry.state !== "resolved") ||
          (entry.kind === "tool" &&
            entry.execution.name === "request_user_input_async" &&
            !entry.resultError &&
            parseUserQuestions(entry.output) !== undefined)
        if (pinned) pushOutput(entry)
        else if (
          entry.kind !== "reasoning" ||
          entry.incomplete ||
          entry.text.trim().length > 0
        )
          activity.push(entry)
        if (entry.kind === "tool") {
          const skipComputerImages = isComputerToolEntry(entry)
          const parts = entry.resultContent?.filter(
            (part) =>
              part.type !== "text" &&
              !(skipComputerImages && part.type === "image"),
          )
          if (parts !== undefined && parts.length > 0)
            pushActivityMedia({
              kind: "tool_media",
              toolCallId: entry.toolCallId,
              parts,
            })
        }
      }
      flushAnswer()
      flushActivity()
      const reasoning = entries.filter(
        (entry): entry is Extract<ExecutionEntry, { kind: "reasoning" }> =>
          entry.kind === "reasoning",
      )
      return { runs, reasoning }
    }, [
      entries,
      answer,
      hasDeferredActivity,
      active,
      settledUnmarked,
      unmarked,
      sessionId,
    ])
    const currentSummary = active
      ? reasoning
          .filter((entry) => entry.format === "summary")
          .flatMap((entry) =>
            reasoningSections(entry.text).map((section) => section.summary),
          )
          .findLast((summary) => summary !== undefined && summary !== "")
      : undefined
    // Live activity is visible, but completion starts with the process closed.
    const expanded = completed ? activityExpanded : !liveActivityCollapsed
    const firstActivity = runs.findIndex((run) => run.kind === "activity")
    const layout: readonly TurnRun[] =
      firstActivity < 0 && hasDeferredActivity
        ? [{ kind: "activity", id: "deferred", entries: [] }, ...runs]
        : runs
    let rows = layout
    if (replies) {
      const finalIndex = layout.findIndex(
        (run) => run.kind === "output" && run.entry === visibleAnswer,
      )
      rows = layout.toSpliced(
        finalIndex === -1 ? layout.length : finalIndex,
        0,
        {
          kind: "replies",
          id: "replies",
        },
      )
    }
    const activityIds = rows.flatMap((run, index) =>
      run.kind === "activity" || run.kind === "activity_media"
        ? [`${contentId}-${index}`]
        : [],
    )
    const firstActivityIndex = rows.findIndex((run) => run.kind === "activity")
    const hasDisclosure = activityIds.length > 0
    const [loadingActivity, setLoadingActivity] = useState(false)
    const [activityError, setActivityError] = useState<string>()
    const loadActivity = useCallback(async () => {
      setActivityError(undefined)
      setLoadingActivity(true)
      try {
        await (loadTurnActivity ?? useSessionStore.getState().loadTurnActivity)(
          turnId,
        )
      } catch (error) {
        setActivityError(
          error instanceof Error
            ? error.message
            : translate("Could not load activity."),
        )
      } finally {
        setLoadingActivity(false)
      }
    }, [turnId, loadTurnActivity])
    useEffect(() => {
      if (
        expanded &&
        activityPage === "unloaded" &&
        !loadingActivity &&
        activityError === undefined
      )
        void loadActivity()
    }, [expanded, activityPage, loadingActivity, activityError, loadActivity])
    const computerAppContext = useMemo(
      () => buildComputerAppContext(entries),
      [entries],
    )
    const showHeader =
      active || hasDisclosure || (entries.length > 0 && !followsAnswer)
    const activityLabel = (
      <TurnActivityLabel
        id={labelId}
        active={active}
        timing={timing}
        retry={retry}
      />
    )
    return (
      <ComputerActivityContext.Provider value={computerAppContext}>
        <section
          className="conversation-response"
          aria-label={active ? t("Current response") : t("Response")}
        >
          {showHeader ? (
            <div>
              <div className="turn-activity-header" data-completed={completed}>
                {hasDisclosure ? (
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-controls={activityIds.join(" ") || undefined}
                    aria-labelledby={labelId}
                    onClick={() =>
                      completed
                        ? setActivityExpanded(!activityExpanded)
                        : setLiveActivityCollapsed(!liveActivityCollapsed)
                    }
                    className="flex shrink-0 items-center gap-1.5 text-left hover:text-foreground"
                  >
                    {activityLabel}
                    <ChevronRight
                      className={cn(
                        "size-3.5 transition-transform duration-150",
                        expanded && "rotate-90",
                      )}
                    />
                  </button>
                ) : (
                  activityLabel
                )}
                {currentSummary && !expanded ? (
                  <span className="min-w-0 truncate" title={currentSummary}>
                    · {currentSummary}
                  </span>
                ) : null}
                {retry ? (
                  <Tooltip>
                    <TooltipTrigger
                      type="button"
                      aria-label={t("Retry details")}
                      className="inline-flex items-center hover:text-foreground"
                    >
                      <Info className="size-3.5" />
                    </TooltipTrigger>
                    <TooltipContent className="max-w-sm">
                      {retry.message}
                    </TooltipContent>
                  </Tooltip>
                ) : null}
              </div>
            </div>
          ) : null}
          {rows.map((run, index) => {
            if (run.kind === "replies")
              return replies?.map(({ id, question, answer }) => (
                <QuestionRecord
                  key={id}
                  status={answer === undefined ? t("Skipped") : t("Answered")}
                  preview={answer ?? question}
                >
                  <p className="text-muted-foreground">{question}</p>
                  {answer !== undefined && <p>{answer}</p>}
                </QuestionRecord>
              ))
            if (run.kind === "output") {
              const entry = run.entry
              return <EntryCell key={run.id} entry={entry} />
            }
            if (run.kind === "activity_media")
              return (
                <TranscriptDisclosureContent
                  key={run.id}
                  id={`${contentId}-${index}`}
                  open={expanded}
                  className="conversation-disclosure"
                  refreshWhenClosed={completed}
                >
                  <ToolResultParts
                    label={t("Tool attachments")}
                    parts={run.entry.parts}
                    toolCallId={run.entry.toolCallId}
                    apiBase={apiBase}
                  />
                </TranscriptDisclosureContent>
              )
            const activity = groupConversationActivity(run.entries)
            const firstDisclosure = index === firstActivityIndex
            return (
              <TranscriptDisclosureContent
                key={run.id}
                id={`${contentId}-${index}`}
                open={expanded}
                className="conversation-disclosure"
                refreshWhenClosed={completed}
              >
                {firstDisclosure && loadingActivity ? (
                  <p role="status">{t("Loading activity…")}</p>
                ) : null}
                {firstDisclosure && activityError ? (
                  <p role="alert">{activityError}</p>
                ) : null}
                {firstDisclosure &&
                hasDeferredActivity &&
                !loadingActivity &&
                (activityPage !== "unloaded" || activityError !== undefined) ? (
                  <button
                    className="text-caption text-muted-foreground"
                    type="button"
                    onClick={() => void loadActivity()}
                  >
                    {activityError === undefined
                      ? t("Load earlier activity")
                      : t("Retry")}
                  </button>
                ) : null}
                <TranscriptPresenterSlot
                  name="turn_activity"
                  context={{ entries: run.entries, active, turnId }}
                  fallback={
                    activity.length === 0 ? null : (
                      <ol
                        className="agent-timeline"
                        aria-label={t("Agent activity")}
                      >
                        {activity.map((item) => (
                          <li
                            key={
                              item.kind === "batch"
                                ? item.id
                                : executionEntryKey(item.entry)
                            }
                            className="agent-timeline-item"
                            data-kind={
                              item.kind === "batch" ? "batch" : item.entry.kind
                            }
                          >
                            {item.kind === "batch" ? (
                              isComputerOnlyBatch(item.entries) ? (
                                <ComputerActivityCard entries={item.entries}>
                                  {item.entries.map((entry) => (
                                    <EntryCell
                                      key={executionEntryKey(entry)}
                                      entry={entry}
                                      separateMedia={false}
                                    />
                                  ))}
                                </ComputerActivityCard>
                              ) : (
                                <ActivityBatch entries={item.entries}>
                                  {item.entries.map((entry) => (
                                    <EntryCell
                                      key={executionEntryKey(entry)}
                                      entry={entry}
                                    />
                                  ))}
                                </ActivityBatch>
                              )
                            ) : (
                              <EntryCell entry={item.entry} />
                            )}
                          </li>
                        ))}
                      </ol>
                    )
                  }
                />
              </TranscriptDisclosureContent>
            )
          })}
          {completed && visibleAnswer ? (
            <ResponseActions
              text={visibleAnswer.text}
              at={timing?.completedAt ?? visibleAnswer.at}
            >
              {renderTurnActions?.(turnId)}
            </ResponseActions>
          ) : null}
        </section>
      </ComputerActivityContext.Provider>
    )
  },
  (previous, next) =>
    previous.activityPage === next.activityPage &&
    previous.turnId === next.turnId &&
    previous.followsAnswer === next.followsAnswer &&
    previous.active === next.active &&
    previous.timing === next.timing &&
    previous.finalAnswerItemIds === next.finalAnswerItemIds &&
    previous.retry === next.retry &&
    previous.replies === next.replies &&
    // Grouping creates new arrays on each delta; the reducer preserves entries
    // outside the changed item. Keep completed turns out of the render path.
    previous.entries.length === next.entries.length &&
    previous.entries.every((entry, index) => entry === next.entries[index]),
)

const EntryCell = memo(function EntryCell({
  entry,
  separateMedia = true,
}: Readonly<{ entry: ExecutionEntry; separateMedia?: boolean }>) {
  const scope = useContext(ConversationScopeContext)
  if (entry.kind === "permission" && entry.state === "requested") {
    const prompt = scope?.renderApproval?.(entry)
    if (prompt != null) return prompt
  }
  return (
    <TranscriptPresenterSlot
      name="entry"
      context={{ entry }}
      fallback={
        <DefaultEntryCell entry={entry} separateMedia={separateMedia} />
      }
    />
  )
})

function DefaultEntryCell({
  entry,
  separateMedia = true,
}: Readonly<{ entry: ExecutionEntry; separateMedia?: boolean }>) {
  const { workspaceRoot, sessionId, apiBase } = useConversationScope()
  const openAgent = async (agentId: string) => {
    if (sessionId) useWorkspaceStore.getState().openAgents(sessionId, agentId)
  }
  switch (entry.kind) {
    case "agent_input":
      return <AgentMessageCell entry={entry} sessionId={sessionId} />
    case "assistant":
      return (
        <AssistantMessageCell
          entry={entry}
          workspaceRoot={workspaceRoot}
          sessionId={sessionId}
          apiBase={apiBase}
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
          workspaceRoot={workspaceRoot}
          onOpenSession={openAgent}
          apiBase={apiBase}
          separateMedia={separateMedia}
        />
      )
    case "hosted_tool":
      return <HostedToolCell entry={entry} />
    case "image_output":
      return (
        <ImageOutputCell
          image={entry.image}
          apiBase={apiBase}
          label={entry.label}
        />
      )
    case "permission":
      return <PermissionCell entry={entry} />
    case "turn_terminal":
      return <TurnTerminalCell entry={entry} />
    case "user_input":
      return entry.questionId ? (
        <QuestionAnswerCell reply={entry} />
      ) : (
        <UserMessageCell entry={entry} queued={false} />
      )
  }
}
