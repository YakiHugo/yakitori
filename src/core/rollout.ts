import type { RolloutAssetReference } from "../protocol/asset-types.ts"
import type {
  InputPurpose,
  InputSource,
  ThreadMessageProvenance,
  TurnInput,
} from "../protocol/input-queue.ts"
import type { GitInfo } from "../protocol/session-metadata.ts"

export type { GitInfo } from "../protocol/session-metadata.ts"

import type {
  CompletedExecutionItem,
  EventMetadata,
  JsonObject,
  KernelError,
  ModelMessage,
  ModelNativeItem,
  ModelResponseOrigin,
  ModelSelection,
  SessionConfigurationSnapshot,
  StartedExecutionItem,
  TokenUsage,
  TurnCompletion,
  TurnMetrics,
} from "../kernel/events.ts"
import type { InputContent } from "./user-input.ts"

export type HistoryPosition = Readonly<{
  rolloutId: string
  endSeqExclusive: number
}>

export type SideThreadSource = Readonly<{
  threadId: string
  rolloutId: string
  // Public completion sequence; zero captures a source with no completed turn.
  throughSeq: number
}>

export type SideChatOrigin = Readonly<{
  source?: SideThreadSource
  workingDirectory?: string
  projectId?: string
}>

export type ThreadMetadata = Readonly<{
  id: string
  rolloutId: string
  conversationId: string
  createdAt: string
  updatedAt: string
  title?: string
  workingDirectory?: string
  gitInfo?: GitInfo
  // Optional owning Project (C8-D2). The rollout is append-only, so deleting
  // a project cannot rewrite this field; the server read path treats a
  // projectId that no longer exists as absent (orphan-on-delete).
  projectId?: string
  mateId?: string
  mateRevisionId?: string
  parentThreadId?: string
  placement?: "side"
  inheritedThroughSeq?: number
  // Retained after promotion to recognize retries of the original draft.
  sideChatOrigin?: SideChatOrigin
  forkedFromTurnId?: string
  historyBase?: HistoryPosition
  // Full prior history for durable receipts, separate from the visible prefix.
  previousRolloutId?: string
  metadata?: EventMetadata
}>

export type HistoryOutputBudget = Readonly<{
  maxBytes: number
  maxLines: number
}>

export type ResponseItemEnvelope = Readonly<{
  id: string
  turnId: string
  createdAt: string
  item: ModelMessage
  // The side-chat projection uses the user role to quote parent data.
  frozenParent?: true
  // Local checkpoint provenance, never inferred from model-authored text.
  checkpointResources?: readonly RolloutAssetReference[]
  desktopFailureCodes?: readonly string[]
  historyOutputBudget?: HistoryOutputBudget
  // Hook context follows these blocks and does not establish file observations.
  toolContentBlockCount?: number
  providerMetadata?: JsonObject
  submissionMetadata?: Readonly<{
    source?: InputSource
    purpose?: InputPurpose
    // Preserve editor ranges and references; model blocks cannot reconstruct them.
    content?: InputContent
    modelSelection?: ModelSelection
    parentInputId?: string
    provenance?: ThreadMessageProvenance
    metadata?: EventMetadata
    // Admission identity belongs to the host, never model-visible content.
    requestFingerprint?: string
  }>
}>

export type TurnContextItem = Readonly<{
  turnId: string
  configuration: SessionConfigurationSnapshot
  selection: ModelSelection
  placement?: "side"
}>

export type ModelContextSettings = Readonly<{
  provider: string
  model: string
  compactionHash?: string
}>

// Milestones are monotonic offsets from this attempt's start. retryWaitMs
// precedes the attempt, retryDelayMs is the proposed wait after a failure.
export type ModelAttemptTiming = Readonly<{
  durationMs: number
  retryWaitMs?: number
  retryDelayMs?: number
  requestReadyMs?: number
  dispatchMs?: number
  headersMs?: number
  firstEventMs?: number
  firstOutputMs?: number
  terminalMs?: number
  // A credential refresh or encoding fallback may dispatch the same body
  // more than once. sentBytes counts all bodies handed to the transport.
  sendCount?: number
  requestBytes?: number
  sentBytes?: number
  compressionMs?: number
  requestedServiceTier?: string
  responseServiceTier?: string
}>

export type ModelAttemptRecord = Readonly<{
  origin: ModelResponseOrigin
  wireApi: string
  outcome: "completed" | "failed" | "retry" | "cancelled"
  timing?: ModelAttemptTiming
  providerResponseId?: string
  providerRequestId?: string
  responseMetadata?: ModelNativeItem
  stopReason?: string
  rawStopReason?: string
  lengthReason?: "output" | "context" | "unknown"
  incompleteToolCalls?: boolean
  usage?: Readonly<
    Partial<TokenUsage> & {
      activeContextTokens?: number
      rolloutBudgetUnits?: number
    }
  >
  error?: KernelError
}>

export type ThreadMessageAdmission = Readonly<{
  type: "thread_message_admitted"
  sourceThreadId: string
  sourceRequestId: string
  submissionId: string
  targetTurnId: string
  inputItemId: string
  requestFingerprint: string
  input: TurnInput
  delivery: "started" | "steered"
}>

export type ThreadMessageConsumption = Readonly<{
  type: "thread_message_consumed"
  sourceThreadId: string
  sourceRequestId: string
  submissionId: string
  targetTurnId: string
  inputItemId: string
}>

export type AuxiliaryUsageSource = "session_title" | "x_search" | "goal_review"

export type RolloutItem =
  | ThreadMessageAdmission
  | ThreadMessageConsumption
  | Readonly<{
      type: "model_attempt"
      turnId: string
      attempt: ModelAttemptRecord
    }>
  | { readonly type: "model_context"; readonly settings: ModelContextSettings }
  | { readonly type: "session_meta"; readonly metadata: ThreadMetadata }
  | { readonly type: "response_item"; readonly item: ResponseItemEnvelope }
  | Readonly<{
      type: "tool_result_projections"
      turnId: string
      items: readonly ResponseItemEnvelope[]
    }>
  | { readonly type: "turn_context"; readonly context: TurnContextItem }
  | Readonly<{
      type: "turn_started"
      turnId: string
      inputItemId?: string
      source?: InputSource
      purpose?: InputPurpose
      requestFingerprint?: string
    }>
  | Readonly<{
      type: "auxiliary_usage"
      source: AuxiliaryUsageSource
      occurredAt: string
      requestId: string
      provider: string
      model: string
      usage: TokenUsage
    }>
  | Readonly<{
      type: "turn_usage"
      turnId: string
      // Cumulative reported usage through the latest observed model attempt.
      // Later checkpoints and turn_completed replace this snapshot.
      usage: TokenUsage
    }>
  | {
      readonly type: "turn_completed"
      readonly turnId: string
      readonly outcome: "completed" | "failed" | "interrupted"
      readonly interruptionReason?: string
      readonly completion?: TurnCompletion
      /** Start of the last model stream invoked during this Turn, when known. */
      readonly lastRequestStartedAt?: string
      readonly usage?: TokenUsage
      readonly metrics?: TurnMetrics
      readonly error?: KernelError
    }
  | {
      readonly type: "agent_status"
      readonly status: "errored"
      readonly error: string
    }
  | {
      readonly type: "agent_message"
      readonly messageId: string
      readonly item: ResponseItemEnvelope
    }
  | {
      readonly type: "item_started"
      readonly turnId: string
      readonly item: StartedExecutionItem
    }
  | {
      readonly type: "item_completed"
      readonly turnId: string
      readonly item: CompletedExecutionItem
    }
  | {
      readonly type: "world_state"
      readonly turnId: string
      readonly full: boolean
      readonly state: JsonObject
    }
  | {
      readonly type: "token_count"
      readonly turnId: string
      readonly activeContextTokens: number
      readonly autoCompactPrefillTokens?: number
      readonly autoCompactPrefillEstimated?: boolean
      readonly historyAnchorItemId?: string
      readonly historyAnchorTokens?: number
      readonly provider?: string
      readonly model?: string
      readonly capacityTokens?: number
    }
  | {
      readonly type: "compacted"
      readonly turnId: string
      readonly replacement: readonly ResponseItemEnvelope[]
      readonly summary: string
    }

export type StoredRolloutItem = {
  readonly threadId: string
  readonly rolloutId: string
  readonly seq: number
  readonly createdAt: string
  readonly item: RolloutItem
}

export type StoredThread = {
  readonly metadata: ThreadMetadata
  readonly rollout: readonly StoredRolloutItem[]
}

export type ThreadSummary = ThreadMetadata &
  ThreadStatusProjection &
  Readonly<{
    seq: number
  }>

export type ThreadStatusProjection = Readonly<{
  // Latest user submission in this thread, or its creation time.
  sidebarAt?: string
  activeTurnId?: string
  displayCounts?: Readonly<{
    inputs: number
    turns: number
    items: number
    tools: number
  }>
  latestTurnOutcome?: "completed" | "failed" | "interrupted"
  // Uses the public event sequence (rollout seq + 1), for a local read watermark.
  latestCompletionSeq?: number
}>
