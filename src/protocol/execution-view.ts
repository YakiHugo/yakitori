import type {
  CitationRange,
  ModelImageBlock,
  ModelToolContentBlock,
} from "./conversation.ts"
import type {
  TokenUsage,
  ToolExecutionItem,
  TurnMetrics,
  TurnOutcome,
} from "./events.ts"
import type { ContextExcerpt } from "./input-context.ts"
import type { ModelFailureKind } from "./model-failure.ts"
import type { ModelOutputPresentation } from "./model-output.ts"
import type { InputDraft } from "./user-input.ts"
import type { SessionPlan } from "./user-interaction.ts"

export type CitationMention = Readonly<{
  // Half-open UTF-16 offsets in the associated assistant entry text.
  responseSpan: CitationRange
  citedText?: string
}>

export type CitationSource = Readonly<{
  id: string
  label: string
  url?: string
  location?: string
  citedTexts?: readonly string[]
  mentions?: readonly CitationMention[]
}>

export type ReplayedInputPart = Readonly<{ id: string }> &
  (
    | Readonly<{ type: "text"; text: string }>
    | Readonly<{ type: "image"; image: ModelImageBlock }>
    | Readonly<{ type: "resource"; source: CitationSource; text?: string }>
  )

export type ExecutionEntry =
  | Readonly<{
      kind: "image_output"
      itemId: string
      turnId: string
      image: ModelImageBlock
      label?: string
    }>
  | Readonly<{
      kind: "hosted_tool"
      itemId: string
      turnId: string
      provider?: string
      tool: HostedToolBlock
    }>
  | Readonly<{
      kind: "agent_input"
      inputId: string
      requestId: string
      sourceSessionId?: string
      steered?: boolean
      turnId?: string
      text: string
      at: string
    }>
  | {
      readonly kind: "user_input"
      readonly contextAttachments?: readonly ContextExcerpt[]
      readonly replayedParts?: readonly ReplayedInputPart[]
      readonly inputId: string
      readonly requestId?: string
      readonly questionId?: string
      readonly steered?: boolean
      // An input admitted during a turn belongs among its items. The request
      // ID still identifies the submission, not the turn that consumed it.
      readonly turnId?: string
      readonly text: string
      readonly content: InputDraft
      readonly at: string
    }
  | {
      readonly kind: "assistant"
      readonly source?: ModelOutputPresentation["source"]
      readonly purpose?: ModelOutputPresentation["purpose"]
      readonly refusal?: true
      readonly sources?: readonly CitationSource[]
      readonly itemId: string
      readonly turnId: string
      readonly text: string
      readonly status: "streaming" | "suspended" | "partial" | "completed"
      readonly streamId?: string
      readonly textOffset?: number
      readonly incomplete?: boolean
      readonly at: string
    }
  | {
      readonly kind: "reasoning"
      readonly source?: ModelOutputPresentation["source"]
      readonly format?: ModelOutputPresentation["format"]
      readonly startedAt?: string
      readonly completedAt?: string
      readonly durationMs?: number
      readonly itemId: string
      readonly turnId: string
      readonly text: string
      readonly status: "streaming" | "suspended" | "partial" | "completed"
      readonly streamId?: string
      readonly textOffset?: number
      readonly incomplete?: boolean
      readonly at: string
    }
  | {
      readonly kind: "tool"
      readonly origin?: "local" | "provider" | "engine"
      readonly toolCallId: string
      readonly turnId: string
      readonly execution: ToolExecutionItem
      readonly title?: string
      readonly state: string
      readonly output?: unknown
      readonly locations?: readonly Readonly<{ path: string; line?: number }>[]
      readonly streamOutput?: string
      readonly streamOutputOffset?: number
      readonly resultContent?: readonly ModelToolContentBlock[]
      readonly resultText?: string
      readonly resultError?: boolean
      readonly resultErrorMessage?: string
    }
  | Readonly<{
      kind: "plan"
      itemId: string
      turnId: string
      plan: SessionPlan
    }>
  | Readonly<{
      kind: "compaction"
      itemId: string
      turnId: string
      status: "completed" | "failed"
      errorMessage?: string
    }>
  | {
      readonly kind: "permission"
      readonly permissionRequestId: string
      readonly turnId: string
      readonly toolCallId: string
      readonly action: string
      readonly subject?: string
      readonly workingDirectory?: string
      readonly reason?: string
      readonly state: "requested" | "resolving" | "resolved"
      readonly behavior?: string
      readonly behaviorLabel?: string
    }
  | {
      readonly kind: "turn_terminal"
      readonly turnId: string
      readonly state:
        | "failed"
        | "cancelled"
        | "interrupted"
        | "truncated"
        | "refused"
      readonly message: string
    }

export type ToolDiff = { readonly text: string; readonly truncated: boolean }

export type SessionTelemetry = {
  readonly turns: number
  readonly steps: number
  readonly modelDurationMs: number
  readonly toolDurationMs: number
  readonly averageTimeToFirstTokenMs?: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadInputTokens: number
  readonly cacheWriteInputTokens: number
}

export type ActiveTurnActivity =
  | { readonly kind: "reasoning" }
  | { readonly kind: "responding" }
  | { readonly kind: "waiting_permission"; readonly action: string }
  | { readonly kind: "running_tool"; readonly name: string }
  | { readonly kind: "compacting" }

export type ActiveModelRetry = Readonly<{
  turnId: string
  kind: ModelFailureKind
  nextAttempt: number
  maxAttempts?: number
  delayMs: number
  message: string
}>

export type TurnTiming = Readonly<{
  inputId?: string
  /** Completion event in the external session's observed history. */
  completionSeq?: number
  startedAt?: string
  completedAt?: string
  outcome?: TurnOutcome
}>

// Latest model-reported context window sample. `capacityTokens` is the
// effective window of the model that produced the sample, so the pair stays
// consistent across model switches; pre-capacity records fall back to the
// selected model's catalog capacity when provider/model match.
export type ContextTokens = Readonly<{
  activeContextTokens: number
  capacityTokens?: number
  provider?: string
  model?: string
}>

export type TurnActivityPage = number | "unloaded" | "loaded"

export type ExecutionView = Readonly<{
  deferredTurnActivity?: Readonly<Record<string, TurnActivityPage>>
  turnTimings: Readonly<Record<string, TurnTiming>>
  finalAnswerItemIds?: Readonly<Record<string, readonly string[]>>
  entries: readonly ExecutionEntry[]
  activeTurnId?: string
  mateId?: string
  mateRevisionId?: string
  workingDirectory?: string
  queuedInputIds: readonly string[]
  pendingQuestionIds: readonly string[]
  lastModel?: { readonly provider: string; readonly model: string }
  lastTurnUsage?: TokenUsage
  lastTurnMetrics?: TurnMetrics
  contextTokens?: ContextTokens
  telemetry: SessionTelemetry
  activeTurnStartedAt?: string
  activeActivity?: ActiveTurnActivity
  activeRetry?: ActiveModelRetry
}>

import type { HostedToolBlock } from "./hosted-tool.ts"
