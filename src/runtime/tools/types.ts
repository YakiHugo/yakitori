import type { RolloutAssets } from "../../core/rollout-assets.ts"
import type { RolloutAssetReference } from "../../protocol/asset-types.ts"
import type {
  JsonObject,
  JsonValue,
  ModelToolResultMessage,
  ToolExecutionDescriptor,
} from "../../kernel/index.ts"
import type { BoundAgentControl } from "../agent-control.ts"
import type { MemoryRuntimePort } from "../extensions/memory.ts"
import type { ModelToolInputFormat } from "../models/model.ts"
import type { BoundThreadCollaboration } from "../thread-collaboration.ts"
import type { ToolName } from "./tool-name.ts"
import type { VisibleFileObservations } from "./visible-file-observations.ts"

export type ToolEffect = "observe" | "mutate" | "opaque"

export type ToolExposure = "direct" | "deferred" | "hidden"

export type ToolSearchMetadata = Readonly<{
  searchText?: string
  source?: string
}>

export type ToolApprovalAction =
  | "file_change"
  | "command_execution"
  | "network_fetch"
  | "browser_action"
  | "browser_file_upload"
  | "model_source_change"
  | "create_thread"
  | "manage_task"
  | "send_message_to_thread"
  | "computer_control"
  | "mcp_tool"
  | "memory_change"

export type ToolApprovalRequirement =
  | Readonly<{ kind: "none" }>
  | Readonly<{
      kind: "approval"
      action: ToolApprovalAction
      subject?: string
      workingDirectory?: string
      reason?: string
    }>

export type ToolExecutionContext = Readonly<{
  workspaceRoot: string
  // Unique per prepared call, including nested calls that reuse one input.
  invocationKey?: object
  threadId?: string
  rolloutId?: string
  toolCallId?: string
  parentToolCallId?: string
  turnId?: string
  rolloutAssets?: RolloutAssets
  signal?: AbortSignal
  onOutput?: (delta: string) => void
  visibleFileObservations?: VisibleFileObservations
  agentControl?: BoundAgentControl
  threadCollaboration?: BoundThreadCollaboration
  memory?: MemoryRuntimePort
  documentReading?: Readonly<{ nativePdf: boolean; images: boolean }>
  toolCalls?: Readonly<{
    execute(
      name: string,
      input: JsonValue,
      signal?: AbortSignal,
    ): Promise<ComposedToolResult>
  }>
}>

export type ComposedToolResult = Pick<ToolModelContent, "content" | "recoveryFiles"> &
  Readonly<{
    toolCallId: string
    invocation: Readonly<{
      name: string
      input: JsonValue
      effect: ToolEffect | undefined
    }>
    result: ToolExecutionResult
  }>

export type ToolReadinessContext = Readonly<{
  workspaceRoot: string
  signal?: AbortSignal
}>

export type ToolPermissionRequest = Readonly<{
  kind: "tool"
  action: ToolApprovalAction
  subject?: string
  workingDirectory?: string
  reason?: string
}>

export type ToolPermissionContext = ToolReadinessContext &
  Pick<ToolExecutionContext, "threadId" | "turnId" | "invocationKey">

export type ToolOutputBudget = Readonly<{ maxBytes: number; maxLines: number }>
export type ToolModelContent = Pick<ModelToolResultMessage, "content"> &
  Readonly<{
    // Projection-only metadata; hook additions do not change body completeness.
    // Whole recovery addresses are indivisible when a preview budget is smaller
    // than the address itself. These exact text blocks may exceed that budget.
    recoveryControls?: readonly string[]
    // Owned files referenced by this preview, independent of its formatting.
    recoveryFiles?: readonly RolloutAssetReference[]
    retainedReadText?: boolean
    toolContentTruncated?: boolean
    toolContentBlockCount?: number
  }>
export type ToolResultPresentation = Readonly<{
  // The result owns its model projection; the Session never switches on tool names.
  toModelContent(
    budget: ToolOutputBudget,
  ): ToolModelContent | Promise<ToolModelContent>
}>

export type ToolSuccess = Readonly<{
  ok: true
  output: JsonValue
  content: string
  presentation?: ToolResultPresentation
  // A mixed-effect tool can report a read-only result. Pending observations
  // can still change externally even when several polls return the same data.
  observationState?: "pending" | "settled"
  // Host-only equivalent of the public output and media for repeat detection.
  // Use content identities for snapshots whose addresses change on every call.
  stableObservation?: JsonValue
}>

export type ToolFailure = Readonly<{
  ok: false
  code: string
  message: string
  content: string
  presentation?: ToolResultPresentation
  output?: JsonValue
}>

export type ToolExecutionResult = (ToolSuccess | ToolFailure) &
  Readonly<{
    // Diagnosed by the workspace browser or managed native computer helper.
    desktopFailureCodes?: readonly string[]
    // A large opaque output can live in a rollout asset when the UI uses the
    // model preview. Scripts may receive a separate, public structured value.
    receipt?: Readonly<{ storage: "spillable"; scriptOutput?: JsonValue }>
  }>

export type RuntimeTool = Readonly<{
  toolName: ToolName
  exposure?: ToolExposure
  search?: ToolSearchMetadata
  supportsParallelToolCalls?: boolean
  // Composition holds an exclusive parent barrier while its own child gate
  // schedules calls; child completion is part of parent settlement.
  composesTools?: boolean
  description: string
  inputSchema: JsonObject
  // Narrow the definition and search terms while keeping execution and permissions.
  textOnlyDefinition?(): Pick<RuntimeTool, "description" | "inputSchema" | "search">
  customInputFormat?: ModelToolInputFormat
  customInputFallbackKey?: string
  effect: ToolEffect
  approvalRequirement:
    | ToolApprovalRequirement
    | ((
        input: unknown,
        context: ToolPermissionContext,
      ) => ToolApprovalRequirement | Promise<ToolApprovalRequirement>)
  describeExecution?: (input: JsonValue) => ToolExecutionDescriptor
  completeExecution?: (
    started: ToolExecutionDescriptor,
    output: JsonValue,
    succeeded: boolean,
  ) => ToolExecutionDescriptor
  waitUntilReady?(context: ToolReadinessContext): void | Promise<void>
  execute(
    input: unknown,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResult>
  dispose?(): void | Promise<void>
}>
