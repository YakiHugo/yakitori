import type { EventMetadata, ModelSelection } from "../../protocol/events.ts"
import type {
  DirectEngineProtocol,
  EngineCatalog,
  EngineHistoryAccess,
  EnginePromptCapabilities,
  EngineTurnUsageEvent,
} from "../../protocol/engine.ts"
import type { InputContent } from "../../protocol/user-input.ts"
import type { UserAttachment } from "../../protocol/asset-types.ts"
import type { AcpConfigControl } from "../../protocol/acp-config.ts"

export type EngineCatalogProbeResult = Omit<
  EngineCatalog,
  "status" | "updatedAt" | "commands"
> & {
  commands?: EngineCatalog["commands"]
}

export type EngineCatalogObservation = Omit<
  EngineCatalogProbeResult,
  "controls"
> & {
  // Omitted until config arrives. An empty list explicitly clears the controls.
  controls?: EngineCatalog["controls"]
}

// An engine owns the complete agent loop and its context. Model providers are
// internal to an engine; changing a provider does not change this binding.
export type EngineBinding = Readonly<{
  protocol?: DirectEngineProtocol
  engineId: string
  appSessionId: string
  engineSessionId: string
  cwd: string
  forked?: true
}>

export type EngineHistorySession = Readonly<{
  engineSessionId: string
  cwd: string
  title?: string
  updatedAt?: string
}>

export type EngineParentHistory = Readonly<{
  readItem(itemId: string | undefined, offset: number): string
  readAttachment(
    attachmentId: string,
    maxBytes: number,
  ): Promise<
    | { mediaType: UserAttachment["mediaType"]; bytes: Buffer }
    | { error: string }
  >
}>

export type EngineHistoryPage = Readonly<{
  historyAccess: EngineHistoryAccess
  sessions: readonly EngineHistorySession[]
  nextCursor?: string
}>

export type EngineCapabilities = Readonly<{
  resume: boolean
  load: boolean
  list: boolean
  fork: boolean
  forkAtTurn?: true
  steer: boolean
  steeringAdvertised?: true
  queue: boolean
  subagents: boolean
  prompt?: EnginePromptCapabilities
}>

export type EngineInput = Readonly<{
  // Host-owned context sent to the engine separately from the authored input.
  sidePromptPrefix?: string
  purpose?: "question_answer"
  requestId: string
  text: string
  content?: InputContent
  modelSelection?: ModelSelection
  metadata?: EventMetadata
  parentInputId?: string
}>

export type EngineSendResult =
  | Readonly<{
      status: "accepted"
      turnId: string
      inputId?: string
      replayed?: boolean
      steered?: true
    }>
  | Readonly<{ status: "rejected"; reason: string }>

export type EngineEvent =
  | EngineTurnUsageEvent
  | Readonly<{
      type: "input.submitted"
      turnId: string
      requestId: string
      text: string
      content?: InputContent
      steered?: true
    }>
  | Readonly<{ type: "observation.ended" }>
  | Readonly<{ type: "interaction.settled" }>
  | Readonly<{ type: "turn.background"; turnId: string }>
  | Readonly<{
      type: "turn.status"
      turnId: string
      status:
        | "accepted"
        | "running"
        | "completed"
        | "failed"
        | "cancelled"
        | "disconnected"
      message?: string
      stopReason?: string
    }>
  | Readonly<{
      type: "message.delta"
      turnId: string
      text: string
      channel: "assistant" | "reasoning"
    }>
  | Readonly<{
      type: "permission.resolved"
      requestId: string
      turnId?: string
      optionId: string
    }>
  | Readonly<{
      type: "permission.requested"
      turnId: string
      requestId: string
      description: string
      toolCall?: Record<string, unknown>
      options: readonly Readonly<{ id: string; label: string; kind?: string }>[]
    }>
  | Readonly<{
      type: "session.update"
      replayed?: boolean
      update: Record<string, unknown>
      turnId?: string
    }>

export type EnginePermissionResponse = Readonly<{
  requestId: string
  optionId: string
  turnId?: string
  reason?: Readonly<{ kind: string; message?: string }>
}>

export class EngineSessionStateError extends Error {}
export class EngineNotReadyError extends EngineSessionStateError {}
export class EngineTimeoutError extends EngineSessionStateError {}
export class EngineConfigUnavailableError extends EngineSessionStateError {
  readonly configId: string
  readonly value: string

  constructor(configId: string, value: string) {
    super(
      `The selected setting for ${configId} (${value}) is no longer available. Choose another option.`,
    )
    this.configId = configId
    this.value = value
  }
}

export interface EngineAdapter {
  readonly id: string
  readonly protocol?: DirectEngineProtocol
  readonly capabilities: EngineCapabilities
  connect(): Promise<void>
  probeCatalog?(
    options?: Readonly<{ sweepModels?: boolean; cwd?: string }>,
  ): Promise<EngineCatalogProbeResult>
  configControls?(binding: EngineBinding): readonly AcpConfigControl[]
  supportsClientBypass?(binding: EngineBinding): boolean
  listSessions?(
    input: Readonly<{ cwd?: string; cursor?: string; pageLimit?: number }>,
  ): Promise<EngineHistoryPage>
  // Open an existing engine-owned conversation and observe its initial history
  // when supported. Later reconnects use bind and the persisted identity.
  attachSession?(
    input: Readonly<{
      appSessionId: string
      engineSessionId: string
      cwd: string
    }>,
  ): Promise<EngineBinding>
  forkAtTurn?(
    input: Readonly<{
      parent: EngineBinding
      throughTurnId: string
      appSessionId: string
      side: boolean
      recordIntent: () => void
    }>,
  ): Promise<EngineBinding>
  bind(
    input: Readonly<{
      projectId?: string
      selectedModel?: string
      selectedPermissionMode?: string
      expectConfig?: boolean
      recordIntent?: () => void
      openParentHistory?: (
        nativeFork: boolean,
      ) => EngineParentHistory | undefined
      forkSource?: () => string | undefined
      appSessionId: string
      engineSessionId?: string
      cwd: string
    }>,
  ): Promise<EngineBinding>
  promptCapabilities?(
    binding: EngineBinding,
  ): EnginePromptCapabilities | undefined
  hasParentHistoryTool?(binding: EngineBinding): boolean
  computerOffered?(appSessionId: string): boolean
  canSteer?(binding: EngineBinding): boolean
  hasPendingInteractions?(binding: EngineBinding): boolean
  isConnected?(binding: EngineBinding): boolean
  requestExtension?(
    method: string,
    params?: unknown,
    timeoutMs?: number,
  ): Promise<unknown>
  // Acceptance is not completion. Reconnect must never replay an unknown send.
  // A dispatch guard runs after preparation, before admitting the prompt.
  send(
    binding: EngineBinding,
    input: EngineInput,
    beforeDispatch?: () =>
      | Extract<EngineSendResult, { status: "rejected" }>
      | undefined,
  ): Promise<EngineSendResult>
  cancel(
    binding: EngineBinding,
    turnId: string,
    reason?: string,
  ): Promise<Readonly<{ status: "requested" | "not_running" }>>
  respondPermission(
    binding: EngineBinding,
    response: EnginePermissionResponse,
  ): Promise<boolean>
  configure?(
    binding: EngineBinding,
    configId: string,
    value: string,
    onSelected?: (
      field: "selectedModel" | "selectedPermissionMode",
      value: string,
    ) => void,
  ): Promise<boolean>
  subscribe(
    binding: EngineBinding,
    listener: (event: EngineEvent) => void,
  ): () => void
  // Close by the persisted engine session ID, even after losing the original
  // prompt connection. A true result confirms that the session has stopped.
  tryCloseSession?(binding: EngineBinding, timeoutMs: number): Promise<boolean>
  releaseBinding?(binding: EngineBinding, destroy?: boolean): Promise<void>
  close(): Promise<void>
}
