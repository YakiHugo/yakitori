import type { EventMetadata, ModelSelection } from "./event-primitives.ts"
import type { InputContent } from "./user-input.ts"

// Assigned by the host routing an independent thread, never by user text.
export type ThreadMessageProvenance = Readonly<{
  sourceThreadId: string
  sourceRequestId: string
}>

export function isThreadMessageProvenance(
  value: unknown,
): value is ThreadMessageProvenance {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false
  const source = value as Record<string, unknown>
  return (
    Object.keys(source).every((key) =>
      ["sourceThreadId", "sourceRequestId"].includes(key),
    ) &&
    typeof source.sourceThreadId === "string" &&
    source.sourceThreadId.trim().length > 0 &&
    typeof source.sourceRequestId === "string" &&
    source.sourceRequestId.trim().length > 0
  )
}

export type InputPurpose =
  | "message"
  | "task"
  | "question_answer"
  | "continuation"
export type InputSource = "human" | "agent" | "runtime"

export type NonInteractiveApprovalMode =
  | "noninteractive-deny"
  | "noninteractive-auto"

// Node schedules delays beyond the signed 32-bit range after just 1 ms.
export const MAX_EXEC_TIMEOUT_MS = 2_147_483_647

export type TurnExecutionPolicy = Readonly<{
  automationAccess?: import("./automation.ts").AutomationAccess
  approvalMode?: NonInteractiveApprovalMode
  timeoutMs?: number
}>

export type TurnInput = Readonly<{
  purpose?: InputPurpose
  source?: InputSource
  submissionId: string
  content: InputContent
  manualCompact?: boolean
  modelSelection?: ModelSelection
  metadata?: EventMetadata
  parentInputId?: string
  provenance?: ThreadMessageProvenance
  // Host-generated continuation, not a user message or user authorization.
  goalId?: string
  // Per-execution runtime policy (never persisted into SessionConfiguration).
  executionPolicy?: TurnExecutionPolicy
}>

export type QueuedInput = Readonly<{
  id: string
  sessionId: string
  input: TurnInput
  createdAt: string
}>
