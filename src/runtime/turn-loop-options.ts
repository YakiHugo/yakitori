import type { ResponseItemEnvelope, ThreadMetadata } from "../core/rollout.ts"
import type { TurnInput } from "../core/session-io.ts"
import type {
  JsonObject,
  ModelMessage,
  ModelSelection,
  ModelTransportPolicy,
} from "../kernel/index.ts"
import type { RolloutAssets } from "../core/rollout-assets.ts"
import type { AgentConfiguration } from "../protocol/configuration.ts"
import type { MateWorkMode } from "../protocol/mate-mode.ts"
import type { AgentControl } from "./agent-control.ts"
import type { AgentModelOverrides } from "./agent-model-selection.ts"
import type { HookRunner } from "./extensions/hooks.ts"
import type {
  MemoryAccessFilter,
  MemoryCapabilities,
  MemoryRuntimePort,
} from "./extensions/memory.ts"
import type {
  RunnerTimingPolicy,
  SessionExecutionPolicy,
} from "./limits.ts"
import type { ModelSystemSection, StreamFn } from "./models/model.ts"
import type { ModelClient } from "./models/model-provider.ts"
import type { PermissionGate } from "./permission-gate.ts"
import type { ApprovalPolicy } from "./session-configuration.ts"
import type { ThreadCollaboration } from "./thread-collaboration.ts"
import type { ToolRegistry } from "./tools/registry.ts"

export type PreparedStepContext = Readonly<{
  skillTool?: import("./tools/types.ts").RuntimeTool
  agents?: AgentConfiguration
  sections?: readonly import("./world-state.ts").WorldStateSection[]
  memoryCapabilities?: MemoryCapabilities
  memoryAccess?: MemoryAccessFilter
  // Only context that affects a prepared compaction belongs in this key.
  compactionKey?: import("../kernel/index.ts").JsonValue
  diagnostics?: readonly Readonly<{ path: string; message: string }>[]
  prepareInput?: (
    input: TurnInput,
    history: readonly ResponseItemEnvelope[],
    warn: (message: string) => void,
  ) => Promise<readonly Extract<ModelMessage, { role: "user" | "developer" }>[]>
}>

export type TurnLoopOptions = Readonly<{
  resolveModelRoute?(
    selection: ModelSelection,
    input: TurnInput,
    context: Readonly<{
      preferredAccount?: string
      requiresImages: boolean
      contextWindowTokens?: number
    }>,
  ): ModelSelection
  modelClient?: ModelClient
  stream?: StreamFn
  waitForConnection?: boolean
  toolRegistry: ToolRegistry
  // An unattended processor has a narrower registry than the conversation.
  // Preserve interactive defaults if it happens to run the first turn.
  sessionToolDefaults?: readonly string[]
  permissionGate?: PermissionGate
  onActiveToolCount?: (count: number) => void
  provider?: string
  model?: string
  executionPolicy?: SessionExecutionPolicy
  runtimeTiming?: RunnerTimingPolicy
  approvalPolicy?: ApprovalPolicy
  baseInstructions?: string
  // Host-scoped constraints are reattached after compaction and never inherited
  // from another Session's conversation history.
  additionalInstructions?: ModelSystemSection
  loadMateContext?: (
    metadata: ThreadMetadata,
  ) => Promise<
    Readonly<{ profile: ModelSystemSection; mode: MateWorkMode }> | undefined
  >
  modelContextWindowTokens?: number
  modelAutoCompactTokenLimit?: number
  modelAutoCompactTokenLimitScope?: import("../kernel/index.ts").AutoCompactTokenLimitScope
  readAgentModels?: (
    target: import("../kernel/events.ts").ModelSelection,
  ) => Promise<AgentModelOverrides>
  readAgentConfiguration?: () => Promise<AgentConfiguration | undefined>
  readModelTransport?: () => ModelTransportPolicy | undefined
  prepareStepContext?: (
    input: Readonly<{
      workingDirectory: string
      signal: AbortSignal
      previousWorldState?: JsonObject
    }>,
  ) => Promise<PreparedStepContext>
  memoryPort?: MemoryRuntimePort
  resolveShellName?: () => Promise<string>
  now?: () => Date
  assetUrl?: (
    source: import("../protocol/asset-types.ts").RolloutAssetReference,
  ) => string | undefined
  rolloutAssets?: RolloutAssets
  onOperationalFailure?: TurnLoopOperationalFailureReporter
  agentControl?: AgentControl
  threadCollaboration?: ThreadCollaboration
  hookRunner?: HookRunner
  sessionHookContext?: Readonly<{
    sessionId: string
    workspaceRoot: string
    source: "startup" | "resume"
    isSubagent: boolean
  }>
}>

export type TurnLoopOperationalFailure = Readonly<{
  operation:
    | "load-instructions"
    | "model-request"
    | "abort-model-stream"
    | "close-model-session"
    | "close-model-stream"
    | "compact"
    | "execute-hook"
    | "execute-tool"
  cause: unknown
}>

export type TurnLoopOperationalFailureReporter = (
  failure: TurnLoopOperationalFailure,
) => void | Promise<void>

export function reportOperationalFailure(
  callback: TurnLoopOperationalFailureReporter | undefined,
  failure: TurnLoopOperationalFailure,
): void {
  try {
    const result = callback?.(failure)
    if (result !== undefined) void Promise.resolve(result).catch(() => {})
  } catch {
    // Observability callbacks cannot break Turn lifecycle or cleanup.
  }
}
