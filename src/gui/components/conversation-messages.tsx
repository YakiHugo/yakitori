import { ChevronRight, Info } from "lucide-react"
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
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
import { CompactionCell, PlanCell } from "./cells/session-progress-cell.tsx"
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

// Keep admission order, including queued/steering inputs between turn items.
// Only adjacent items of the same turn share a disclosure.
type TranscriptBlock = {
  key: string
  turnId: string | undefined
  entries: readonly ExecutionEntry[]
}

function groupEntries(
  entries: readonly ExecutionEntry[],
  previous: readonly TranscriptBlock[],
  deferred: ExecutionView["deferredTurnActivity"],
): TranscriptBlock[] {
  const blocks: {
    key: string
    turnId: string | undefined
    entries: ExecutionEntry[]
  }[] = []
  const usedKeys = new Map<string, number>()
  let anchor = ""
  for (const entry of entries) {
    const turnId = "turnId" in entry ? entry.turnId : undefined
    if (turnId === undefined) anchor = executionEntryKey(entry)
    const last = blocks.at(-1)
    if (turnId !== undefined && last?.turnId === turnId)
      last.entries.push(entry)
    else {
      // Deferred activity may insert entries before the first reply.
      const base =
        turnId !== undefined && deferred?.[turnId] !== undefined
          ? JSON.stringify([turnId, anchor])
          : executionEntryKey(entry)
      const occurrence = usedKeys.get(base) ?? 0
      usedKeys.set(base, occurrence + 1)
      blocks.push({
        key: occurrence === 0 ? base : JSON.stringify([base, occurrence]),
        turnId,
        entries: [entry],
      })
    }
  }
  const previousByKey = new Map(previous.map((block) => [block.key, block]))
  return blocks.map((block) => {
    const stable = previousByKey.get(block.key)
    return stable !== undefined &&
      stable.turnId === block.turnId &&
      stable.entries.length === block.entries.length &&
      block.entries.every((entry, index) => entry === stable.entries[index])
      ? stable
      : block
  })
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
  const [replies] = useQuestionRecords(scope.threadId, sessionId)
  const previousBlocks = useRef<readonly TranscriptBlock[]>([])
  const previousScope = useRef({ sessionId, historyRevision })
  const previousAnswers = useRef(new Map<string, FinalAnswer>())
  const blocks = useMemo(() => {
    if (
      previousScope.current.sessionId !== sessionId ||
      previousScope.current.historyRevision !== historyRevision
    ) {
      previousBlocks.current = []
      previousAnswers.current.clear()
      previousScope.current = { sessionId, historyRevision }
    }
    const next = groupEntries(
      view.entries,
      previousBlocks.current,
      view.deferredTurnActivity,
    )
    previousBlocks.current = next
    const blocks = [...next]
    const responded = new Set(blocks.map(({ turnId }) => turnId))
    // A successful ACP turn can end after the answer without emitting text.
    const missing = new Set(replies.keys())
    for (const [turnId, page] of Object.entries(
      view.deferredTurnActivity ?? {},
    )) {
      if (page !== "loaded") missing.add(turnId)
    }
    for (const turnId of missing) {
      if (responded.has(turnId)) continue
      const inputId = view.turnTimings[turnId]?.inputId
      const index = blocks.findIndex(
        ({ entries: [entry] }) =>
          (entry?.kind === "user_input" || entry?.kind === "agent_input") &&
          entry.inputId === inputId,
      )
      if (index < 0 && !view.deferredTurnActivity?.[turnId]) continue
      blocks.splice(index < 0 ? blocks.length : index + 1, 0, {
        key: JSON.stringify([turnId, blocks[index]?.key ?? ""]),
        turnId,
        entries: [],
      })
    }
    return blocks
  }, [
    sessionId,
    historyRevision,
    replies,
    view.entries,
    view.deferredTurnActivity,
    view.turnTimings,
  ])
  // Steering inputs can split a turn into several blocks. Its current retry
  // belongs only to the latest block, even when earlier activity is expanded.
  const activeBlockIndex =
    view.activeTurnId === undefined
      ? -1
      : blocks.reduce(
          (last, block, index) =>
            block.turnId === view.activeTurnId ? index : last,
          -1,
        )
  const canPreviewUnmarkedAnswer =
    activeBlockIndex !== -1 &&
    blocks.every(
      (block) =>
        block.turnId !== view.activeTurnId ||
        block.entries.every(
          (entry) =>
            entry.kind === "assistant" &&
            !entry.refusal &&
            entry.purpose !== "commentary",
        ),
    )
  const finalAnswers = useMemo(() => {
    const turns = new Map<
      string,
      { last: ExecutionEntry | undefined; failed: boolean }
    >()
    const assistants = new Map<
      string,
      Extract<ExecutionEntry, { kind: "assistant" }>[]
    >()
    for (const entry of view.entries) {
      if (!("turnId" in entry)) continue
      const turn = turns.get(entry.turnId) ?? { last: undefined, failed: false }
      if (entry.kind === "turn_terminal") {
        turn.failed = ["failed", "cancelled", "interrupted"].includes(
          entry.state,
        )
      } else if (
        view.finalAnswerItemIds?.[entry.turnId] === undefined &&
        entry.kind !== "permission" &&
        entry.kind !== "compaction" &&
        entry.kind !== "image_output"
      )
        turn.last = entry
      if (entry.kind === "assistant") {
        const id = entry.source?.itemId ?? entry.itemId
        assistants.set(id, [...(assistants.get(id) ?? []), entry])
      }
      turns.set(entry.turnId, turn)
    }
    const answers = new Map<string, FinalAnswer>()
    for (const [turnId, turn] of turns) {
      const timing = view.turnTimings[turnId]
      if (
        (timing?.completedAt === undefined && timing?.outcome === undefined) ||
        view.activeTurnId === turnId ||
        turn.failed
      )
        continue
      const itemIds =
        view.finalAnswerItemIds?.[turnId] ??
        (timing.outcome?.status === "completed" &&
        timing.outcome.answerItemIds !== undefined
          ? timing.outcome.answerItemIds
          : turn.last?.kind === "assistant"
            ? [turn.last.source?.itemId ?? turn.last.itemId]
            : [])
      if (itemIds.some((id) => !assistants.has(id))) continue
      const pieces = itemIds
        .flatMap((id) => answerTextParts(assistants.get(id) ?? []))
        .filter((entry) => entry.turnId === turnId && !entry.refusal)
      if (pieces.length === 0) continue
      const previous = previousAnswers.current.get(turnId)
      const answer =
        previous?.pieces.length === pieces.length &&
        previous.pieces.every((entry, index) => entry === pieces[index])
          ? previous
          : composeFinalAnswer(pieces)
      if (answer !== undefined) answers.set(turnId, answer)
    }
    previousAnswers.current = answers
    return answers
  }, [
    view.entries,
    view.turnTimings,
    view.activeTurnId,
    view.finalAnswerItemIds,
  ])
  const queued = new Set(view.queuedInputIds)
  const lastBlock = new Map<string, number>()
  if (replies.size)
    blocks.forEach(({ turnId }, index) => {
      if (turnId && replies.has(turnId)) lastBlock.set(turnId, index)
    })
  const messages = (
    <>
      {blocks.map((block, index) => {
        const first = block.entries[0]
        if (first?.kind === "user_input" || first?.kind === "agent_input")
          return (
            <div
              key={block.key}
              ref={(node) => onInputRef?.(first.inputId, node)}
            >
              <TranscriptPresenterSlot
                name="entry"
                context={{ entry: first }}
                fallback={
                  first.kind === "agent_input" ? (
                    <AgentMessageCell entry={first} sessionId={sessionId} />
                  ) : (
                    <UserMessageCell
                      entry={first}
                      queued={queued.has(first.inputId)}
                    />
                  )
                }
              />
            </div>
          )
        return block.turnId ? (
          <TurnBlock
            key={`${historyRevision}:${block.key}`}
            blockKey={block.key}
            turnId={block.turnId}
            activityPage={view.deferredTurnActivity?.[block.turnId]}
            entries={block.entries}
            active={view.activeTurnId === block.turnId}
            timing={view.turnTimings[block.turnId]}
            finalAnswer={finalAnswers.get(block.turnId)}
            presentLiveAnswer={index === activeBlockIndex}
            canPreviewUnmarkedAnswer={
              index === activeBlockIndex && canPreviewUnmarkedAnswer
            }
            retry={index === activeBlockIndex ? view.activeRetry : undefined}
            replies={
              lastBlock.get(block.turnId) === index
                ? replies.get(block.turnId)
                : undefined
            }
          />
        ) : (
          block.entries.map((entry) => (
            <EntryCell key={executionEntryKey(entry)} entry={entry} />
          ))
        )
      })}
      {view.activeTurnId !== undefined && activeBlockIndex === -1 ? (
        <TurnBlock
          key={`${historyRevision}:${view.activeTurnId}`}
          blockKey={view.activeTurnId}
          turnId={view.activeTurnId}
          activityPage={undefined}
          entries={[]}
          active
          timing={view.turnTimings[view.activeTurnId]}
          finalAnswer={undefined}
          presentLiveAnswer={false}
          canPreviewUnmarkedAnswer={false}
          retry={view.activeRetry}
          replies={replies.get(view.activeTurnId)}
        />
      ) : null}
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

type FinalAnswer = Readonly<{
  pieces: readonly Extract<ExecutionEntry, { kind: "assistant" }>[]
  itemIds: readonly string[]
  entry: Extract<ExecutionEntry, { kind: "assistant" }>
}>

function composeFinalAnswer(
  pieces: FinalAnswer["pieces"],
): FinalAnswer | undefined {
  const last = pieces.at(-1)
  if (last === undefined) return undefined
  if (pieces.length === 1)
    return { pieces, itemIds: [last.itemId], entry: last }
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
    pieces,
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
    blockKey,
    turnId,
    activityPage,
    entries,
    active,
    timing,
    finalAnswer,
    presentLiveAnswer,
    canPreviewUnmarkedAnswer,
    retry,
    replies,
  }: Readonly<{
    blockKey: string
    turnId: string
    activityPage: TurnActivityPage | undefined
    entries: readonly ExecutionEntry[]
    active: boolean
    timing: TurnTiming | undefined
    finalAnswer: FinalAnswer | undefined
    presentLiveAnswer: boolean
    canPreviewUnmarkedAnswer: boolean
    retry: ActiveModelRetry | undefined
    replies: readonly QuestionReply[] | undefined
  }>) {
    const { t } = useTranslation()
    const { threadId, sessionId, apiBase, loadTurnActivity, focusItemId } =
      useConversationScope()
    const focused =
      focusItemId !== undefined &&
      entries.some((entry) =>
        entry.kind === "tool"
          ? entry.execution.itemId === focusItemId
          : "itemId" in entry && entry.itemId === focusItemId,
      )
    const [liveActivityCollapsed, setLiveActivityCollapsed] =
      useThreadScopeState(threadId, `turn:${blockKey}:live-collapsed`, false)
    const [activityExpanded, setActivityExpanded] = useThreadScopeState(
      threadId,
      `turn:${blockKey}:activity-expanded`,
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
    const livePieces = useMemo(() => {
      if (!presentLiveAnswer) return []
      const assistants = entries.filter(
        (entry): entry is FinalAnswer["pieces"][number] =>
          entry.kind === "assistant" &&
          !entry.refusal &&
          entry.purpose !== "commentary",
      )
      const explicit = assistants.filter(
        (entry) => entry.purpose === "final_answer",
      )
      return explicit.length > 0 || !canPreviewUnmarkedAnswer
        ? explicit
        : assistants
    }, [entries, presentLiveAnswer, canPreviewUnmarkedAnswer])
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
    const { visibleAnswer, runs, reasoning } = useMemo(() => {
      const answerInBlock = entries.some(
        (entry) =>
          entry.kind === "assistant" && entry.itemId === answer?.entry.itemId,
      )
      const visibleAnswer = answerInBlock ? answer?.entry : undefined
      const answerItemIds = new Set(answer?.itemIds)
      if (
        active &&
        presentLiveAnswer &&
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
      let prose: FinalAnswer["pieces"][number][] = []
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
          entry.kind === "image_output" &&
          (finalAnswer === undefined || answerInBlock) &&
          index > lastActivityIndex
        const pinned =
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
      return { visibleAnswer, runs, reasoning }
    }, [
      entries,
      answer,
      finalAnswer,
      hasDeferredActivity,
      active,
      presentLiveAnswer,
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
        {entries.length > 0 || active || hasDisclosure ? (
          <div>
            <div className="turn-activity-header" data-completed={completed}>
              {hasDisclosure ? (
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-controls={activityIds.join(" ")}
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
          />
        ) : null}
        </section>
      </ComputerActivityContext.Provider>
    )
  },
  (previous, next) =>
    previous.activityPage === next.activityPage &&
    previous.blockKey === next.blockKey &&
    previous.active === next.active &&
    previous.timing === next.timing &&
    previous.finalAnswer === next.finalAnswer &&
    previous.presentLiveAnswer === next.presentLiveAnswer &&
    previous.canPreviewUnmarkedAnswer === next.canPreviewUnmarkedAnswer &&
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
      return <UserMessageCell entry={entry} queued={false} />
  }
}
