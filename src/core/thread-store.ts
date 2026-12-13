import type { HistoryLocation } from "../protocol/application.ts"
import type { ContextTokens } from "../protocol/execution-view.ts"
import type { ModelSelection } from "../protocol/events.ts"
import type { SessionCacheExpiry } from "../protocol/session-cache-expiry.ts"
import type { SessionTurnOutline } from "../protocol/session-turns.ts"
import type {
  VisualizationAddress,
  VisualizationDocument,
  VisualizationState,
  VisualizationUpdateResult,
} from "../protocol/visualization.ts"
import type { DisplayWindowRead } from "./display-window.ts"
import type {
  HistoryPosition,
  SideThreadSource,
  RolloutItem,
  StoredRolloutItem,
  StoredThread,
  ThreadMetadata,
  ThreadSummary,
} from "./rollout.ts"
import type { ThreadSearchOccurrence } from "./thread-search.ts"

export type { DisplayWindowRead } from "./display-window.ts"

export const PersistContext = {
  Standard: "standard",
  TurnStart: "turn_start",
  GoalSet: "goal_set",
} as const

export type PersistContext =
  (typeof PersistContext)[keyof typeof PersistContext]

export type ForkBoundary =
  | { readonly type: "latest" }
  | (Readonly<{ type: "completed_snapshot" }> &
      Pick<SideThreadSource, "rolloutId" | "throughSeq">)
  | { readonly type: "before_turn"; readonly turnId: string }
  | { readonly type: "through_turn"; readonly turnId: string }

export type PrepareForkInput = {
  readonly sourceThreadId: string
  readonly boundary: ForkBoundary
}

export type PreparedFork = {
  readonly reservationId: string
  readonly sourceThreadId: string
  readonly historyPosition?: HistoryPosition
  readonly modelContext: readonly import("./rollout.ts").ResponseItemEnvelope[]
}

export type CreateThreadMetadata = Omit<
  ThreadMetadata,
  "rolloutId" | "historyBase" | "previousRolloutId"
>

export type CreateForkInput = {
  readonly prepared: PreparedFork
  readonly target: CreateThreadMetadata
}

export type ThreadStoreForkResult = {
  readonly thread: StoredThread
  readonly historyEndSeqExclusive?: number
}

export type RevertThreadInput = Readonly<{
  threadId: string
  beforeTurnId: string
  expectedRolloutId: string
}>

export type RevertThreadResult = Readonly<{
  thread: StoredThread
  historyEndSeqExclusive?: number
}>

export type ThreadStoreListInput = Readonly<{
  cursor?: string
  limit?: number
  workingDirectory?: string
  projectId?: string
}>

export type ThreadStoreListResult = {
  readonly threads: readonly ThreadSummary[]
  readonly nextCursor?: string
}

export type ThreadStoreSearchInput = Readonly<{
  threadIds?: readonly string[]
  titles?: Readonly<Record<string, string>>
  searchTerm: string
  toolActivity?: boolean
  cursor?: string
  limit: number
}>

export type ThreadStoreSearchResult = Readonly<{
  matches: readonly Readonly<{
    summary: ThreadSummary
    snippet: string
    location?: HistoryLocation
  }>[]
  nextCursor?: string
  unavailableThreadCount?: number
}>

export type ThreadStoreOccurrenceSearchInput = Readonly<{
  threadId: string
  searchTerm: string
  toolActivity?: boolean
  cursor?: string
  limit: number
}>

export type ThreadStoreOccurrenceSearchResult = Readonly<{
  occurrences: readonly ThreadSearchOccurrence[]
  nextCursor?: string
}>

export type RolloutAppend = Readonly<{
  // Exclusive rollout sequence reached by this append, including staged items.
  throughSeq: number
  records: readonly StoredRolloutItem[]
}>

export type TranscriptItemRead = Readonly<{
  metadata: ThreadMetadata
  record: StoredRolloutItem
  itemCount: number
  anchor: Readonly<{ rolloutId: string; seq: number }>
}>

export type ThreadEventRead = Readonly<{
  metadata: ThreadMetadata
  records: readonly StoredRolloutItem[]
  // All cursors are canonical rollout sequences (public event seq is seq + 1).
  endSeq: number
  nextAfter: number
  hasMore: boolean
}>

export type ThreadInputAdmissionsRead = Readonly<{
  metadata: ThreadMetadata
  records: readonly StoredRolloutItem[]
  endSeq: number
}>

export type CompletedTurnsQuery = Readonly<{
  view: "outline" | "summary"
  limit: number
  before?: number
  after?: number
  through?: number
  activeTurnId?: string
  aroundTurnId?: string
  rolloutId?: string
}>

export type CompletedTurnsRead = Readonly<{
  rolloutId: string
  seq: number
  turns: readonly (SessionTurnOutline &
    Readonly<{ records?: readonly StoredRolloutItem[] }>)[]
  nextBefore?: number
  nextAfter?: number
  latestCompletionSeq?: number
  currentModel?: ModelSelection
  contextTokens?: ContextTokens
  cacheExpiry?: SessionCacheExpiry
}>

export type ThreadDisplayActivity = Readonly<{
  records: readonly StoredRolloutItem[]
  nextBefore?: number
}>

// Storage-neutral rollout boundary. Implementations own their live single
// writer, retry buffer, reference-backed fork positions, and projections.
export type ThreadStore = {
  close(): Promise<void>
  retainEphemeralRolloutAssets?(rolloutId: string): () => void
  createThread(metadata: CreateThreadMetadata): Promise<StoredThread>
  resumeThread(threadId: string): Promise<StoredThread | undefined>
  appendItems(
    threadId: string,
    items: readonly RolloutItem[],
  ): Promise<RolloutAppend>
  persistThread(threadId: string, context: PersistContext): Promise<void>
  flushThread(threadId: string): Promise<void>
  shutdownThread(threadId: string): Promise<void>
  discardThread(threadId: string): Promise<void>
  prepareFork(input: PrepareForkInput): Promise<PreparedFork>
  createFork(input: CreateForkInput): Promise<ThreadStoreForkResult>
  // The previous writer must be shut down. Success owns a new live writer for
  // the same Thread, with only the history before the selected turn retained.
  revertThread(input: RevertThreadInput): Promise<RevertThreadResult>
  promoteSideThread(threadId: string): Promise<void>
  releasePreparedFork(prepared: PreparedFork): Promise<void>
  readThreadMetadata(threadId: string): Promise<ThreadMetadata | undefined>
  readThread(threadId: string): Promise<StoredThread | undefined>
  readTranscriptItem?(
    threadId: string,
    itemId: string,
    snapshot?: Readonly<{ rolloutId: string; through: number }>,
  ): Promise<TranscriptItemRead | undefined>
  // Current history first, followed by retained versions of this same Thread.
  readThreadVersions(threadId: string): Promise<readonly StoredThread[]>
  readThreadSummary(threadId: string): Promise<ThreadSummary | undefined>
  readCompletedTurns?(
    threadId: string,
    query: CompletedTurnsQuery,
  ): Promise<CompletedTurnsRead | undefined>
  readProjectedThreadSummary(
    threadId: string,
  ): Promise<ThreadSummary | undefined>
  // Bounded recent display records plus supplemental Turn/model/cache state.
  readDisplayWindow(
    threadId: string,
    beforeSeqExclusive?: number,
    transcript?: boolean,
  ): Promise<DisplayWindowRead | undefined>
  readDisplayLocation?(
    threadId: string,
    location: HistoryLocation,
    page: Readonly<{ before?: number; after?: number }>,
  ): Promise<(DisplayWindowRead & { historyAfter?: number }) | undefined>
  readDisplayActivity(
    threadId: string,
    rolloutId: string,
    turnId: string,
    page: number | Readonly<{ aroundItemId: string }>,
  ): Promise<ThreadDisplayActivity | undefined>
  readVisualization(
    address: VisualizationAddress,
  ): Promise<VisualizationDocument | undefined>
  updateVisualization(
    input: VisualizationAddress & VisualizationState,
  ): Promise<VisualizationUpdateResult | undefined>
  // Ascending display-eligible records; after is exclusive, through inclusive.
  // nextAfter advances to through/endSeq across excluded metadata when exhausted.
  readThreadEvents(
    threadId: string,
    input: Readonly<{ after: number; through?: number; limit: number }>,
  ): Promise<ThreadEventRead | undefined>
  // Absence is established through endSeq after selected projection catchup.
  readInputAdmissions(
    threadId: string,
    requestIds: readonly string[],
  ): Promise<ThreadInputAdmissionsRead | undefined>
  listThreadIds(): Promise<readonly string[]>
  listThreadMetadata(): Promise<{
    durable: readonly ThreadMetadata[]
    staged: readonly ThreadMetadata[]
  }>
  listSideThreadSummaries(
    parentThreadIds: readonly string[],
  ): Promise<readonly ThreadSummary[]>
  listThreadSummaries(): Promise<readonly ThreadSummary[]>
  listThreads(input?: ThreadStoreListInput): Promise<ThreadStoreListResult>
  searchThreads(input: ThreadStoreSearchInput): Promise<ThreadStoreSearchResult>
  searchThreadOccurrences(
    input: ThreadStoreOccurrenceSearchInput,
  ): Promise<ThreadStoreOccurrenceSearchResult | undefined>
  readRawUsageRecords(): Promise<
    import("./thread-usage.ts").RawThreadUsageRecords
  >
  deleteThread(threadId: string): Promise<void>
}

// Session execution needs only its rollout writer. Ephemeral sessions keep
// this writer in memory without exposing durable navigation or fork APIs.
export type SessionRolloutStore = Pick<
  ThreadStore,
  | "appendItems"
  | "persistThread"
  | "flushThread"
  | "readThread"
  | "shutdownThread"
>
