import type { DeleteScope } from "./session-delete.ts"

// Application engine DTOs contain observed history only. Transport session IDs
// belong to the adapter/store and are never exposed to the renderer.
export type EngineCapabilities = Readonly<{
  resume: boolean
  load: boolean
  list: boolean
  fork: boolean
  forkAtTurn?: true
  steer: boolean
  queue: boolean
  subagents: boolean
  prompt?: EnginePromptCapabilities
}>

export type DirectEngineProtocol =
  | "codex-app-server"
  | "opencode-http"
  | "claude-stream-json"
  | "pi-rpc"

export type AcpEngineSettings = Readonly<{
  // Existing entries without an explicit protocol always use ACP.
  protocol?: DirectEngineProtocol
  computer?: "auto" | "always" | "off"
  label: string
  command: string
  args?: readonly string[]
  env?: Readonly<Record<string, string>>
  enabled?: boolean
}>

// Discovery never runs a command. Only Connect probes these in order.
export type LocalEngineCandidate = Readonly<{
  protocol?: DirectEngineProtocol
  templateId: string
  suggestedId: string
  label: string
  command: string
  args: readonly string[]
  guideUrl: string
  executable?: string
  fallback?: Readonly<{ executable: string; args: readonly string[] }>
  upgradeFrom?: string
}>

export type EngineDiscovery = Readonly<{
  candidates: readonly LocalEngineCandidate[]
  shellUnavailable: boolean
  installed: readonly InstalledEngine[]
}>

export type InstalledEngine = Readonly<{
  templateId: string
  label: string
  version: string
  executable: string
  usage?: "enabled" | "disabled"
}>

export type AcpRegistryEntry = Readonly<{
  id: string
  name: string
  description: string
  version: string
  website?: string
  templateId?: string
  source?: string
}>

export type AcpProbeResult =
  | Readonly<{
      ok: true
      protocol: DirectEngineProtocol
      agentInfo: Readonly<{ name: string; version?: string }>
      stderr: string
    }>
  | Readonly<{
      ok: true
      protocolVersion: number
      agentInfo?: Readonly<{ name: string; version: string; title?: string }>
      agentCapabilities: Record<string, unknown>
      authMethods: readonly Readonly<{
        id: string
        name: string
        description?: string
      }>[]
      stderr: string
    }>
  | Readonly<{ ok: false; error: string; stderr: string }>

export type EngineLoginState =
  | Readonly<{ phase: "starting" | "verifying" | "signed_in" | "cancelled" }>
  | Readonly<{ phase: "waiting"; authorizationUrl: string }>
  | Readonly<{ phase: "failed"; message: string }>

export type EngineDescriptor = Readonly<{
  id: string
  label: string
  kind: "native" | "acp" | DirectEngineProtocol
  // Only affects new conversations. History uses the original engine ID.
  preferredEngineId?: string
  source?: "environment"
  googleSignIn?: true
  requiresSignIn?: true
  clientPermissionModes?: true
  available: boolean
  capabilities: EngineCapabilities
  catalog?: EngineCatalog
}>

export type { EngineConfigChoice } from "./acp-config.ts"

export type EngineCatalog = Readonly<{
  status: "ready" | "stale"
  updatedAt: number
  agentVersion?: string
  capabilities: EngineCapabilities
  controls: readonly AcpConfigControl[]
  modelOptions: Readonly<Record<string, readonly AcpConfigControl[]>>
  commands: readonly AcpSlashCommand[]
}>

export const catalogRefreshIntervalMs = 15 * 60_000

export type EngineSessionActivity = Readonly<{
  status: "idle" | "running" | "background" | "waiting_approval"
  activeTurnId?: string
  pendingApprovalCount: number
}>

export type EngineInheritedContext = Readonly<{
  sourceSessionId: string
  throughSeq: number
  summary: string
  omittedItemIds?: readonly string[]
  attachmentIds?: readonly string[]
  nativeFork?: true
}>

export const parentHistoryTool = "yakitori_parent_history"

export type EngineSessionSummary = Readonly<{
  id: string
  engineId: string
  cwd: string
  title?: string
  projectId?: string
  selectedModel?: string
  selectedPermissionMode?: string
  archivePending?: true
  placement?: "side"
  parentSessionId?: string
  inheritedContext?: EngineInheritedContext
  latestCompletionSeq?: number
  sideActivity?: ApiSideChatSummary
  sideChats?: readonly ApiSideChatSummary[]
  createdAt: number
  updatedAt: number
  sidebarAt?: number
  revision?: number
  activity?: EngineSessionActivity
}>

export type EngineTurnUsageEvent = Readonly<{
  type: "turn.usage"
  turnId: string
  requestId: string
  model: string
  usage: import("./usage.ts").UsageTokenTotals &
    Readonly<{ reportedCostUsd?: number }>
}>

export type EngineEvent =
  | EngineTurnUsageEvent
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
  | Readonly<{
      type: "input.submitted"
      requestId: string
      turnId: string
      text: string
      content?: InputContent
      steered?: true
    }>
  | Readonly<{
      type: "permission.resolved"
      requestId: string
      turnId?: string
      // A withdrawn request has no selection. ACP option IDs are opaque.
      optionId?: string
    }>

export type EngineSendResult =
  | Readonly<{
      status: "accepted"
      turnId: string
      replayed?: boolean
      steered?: true
    }>
  | Readonly<{ status: "rejected"; reason: string }>
  | Readonly<{ status: "queued"; queueId: string }>

export type EngineQueuedInput = Readonly<{
  id: string
  requestId: string
  text: string
  content?: InputContent
  createdAt: number
}>

export type EngineSessionQueue = Readonly<{
  items: readonly EngineQueuedInput[]
  paused: boolean
  failure?: Readonly<{ queueId: string; reason: string }>
}>

// Apply in session change order. Each delta replaces the pause and failure
// state; an upsert's index is the item's position in the resulting queue.
export type EngineQueueOperation =
  | Readonly<{ op: "upsert"; item: EngineQueuedInput; index: number }>
  | Readonly<{ op: "remove"; queueId: string }>
  | Readonly<{ op: "reorder"; queueIds: readonly string[] }>
  | Readonly<{ op: "state" }>

export type EngineQueueDelta = Omit<EngineSessionQueue, "items"> &
  EngineQueueOperation

export type EngineQueueAction =
  | Readonly<{
      action: "update"
      queueId: string
      text: string
      content?: InputContent
    }>
  | Readonly<{ action: "reorder"; queueIds: readonly string[] }>
  | Readonly<{ action: "cancel" | "start"; queueId: string }>

export type EngineSessionSnapshot = Readonly<{
  session: EngineSessionSummary
  cursor?: number
  events: readonly Readonly<{
    seq: number
    event: EngineEvent
    createdAt: number
  }>[]
  history: "observed"
  requests: readonly Readonly<{
    requestId: string
    input: Readonly<{ requestId: string; text: string; content?: InputContent }>
    status:
      | "queued"
      | "pending"
      | "accepted"
      | "rejected"
      | "terminal"
      | "unknown"
    turnId?: string
    queueId?: string
    reason?: string
    acknowledged?: true
  }>[]
  queue?: EngineSessionQueue
}>

// The change cursor includes catalog and admission changes. Transcript seq remains
// the stable identifier of an observed event and its rendered items.
export type EngineSessionChange = Readonly<{
  sessionId: string
  seq: number
  event?: EngineSessionSnapshot["events"][number]
  receipts?: EngineSessionSnapshot["requests"]
  session?: EngineSessionSummary
  queueDelta?: EngineQueueDelta
  // Existing journals may contain a full replacement at this cursor.
  queue?: EngineSessionQueue
}>
export type EngineChangePage = Readonly<{
  changes: readonly EngineSessionChange[]
  watermark: number
}>

// History handles refer to entries observed in the currently configured engine's
// catalog. A local session id exists only after Yakitori has a durable binding.
export type EngineHistorySession = Readonly<{
  historyId: string
  cwd: string
  title?: string
  updatedAt?: string
  localSessionId?: string
}>

export type EngineHistoryAccess = "list" | "resume" | "load"

export type EngineHistoryPage = Readonly<{
  sessions: readonly EngineHistorySession[]
  nextCursor?: string
  historyAccess: EngineHistoryAccess
  needsRefresh?: true
}>

export type EngineRpcParams = {
  "engineHistory/list": { engineId: string; cursor?: string; refresh?: boolean }
  "engineHistory/open": { engineId: string; historyId: string }
  "engine/list": Record<string, never>
  "engine/discover": { refresh?: boolean }
  "engine/registry": Record<string, never>
  "engine/install": {
    templateId: string
    version: string
    installedVersion?: string
  }
  "engine/uninstall": { templateId: string; version: string }
  "engine/refreshCatalog": { engineId: string; force?: boolean }
  "engine/usage": { engineId: string; refresh?: boolean }
  "engine/probe": { id: string; configuration: AcpEngineSettings }
  "engineLogin/start": { engineId: string; loginId: string }
  "engineLogin/read": { engineId: string; loginId: string }
  "engineLogin/submit": { engineId: string; loginId: string; code: string }
  "engineLogin/cancel": { engineId: string; loginId: string }
  "engineSession/delete": { sessionId: string; scope?: DeleteScope }
  "engineSession/create": {
    engineId: string
    requestId?: string
    cwd?: string
    title?: string
    projectId?: string
    config?: readonly EngineConfigChoice[]
  }
  "engineSession/createSideChat": {
    parentSessionId: string
    requestId: string
    throughSeq?: number
    config?: readonly EngineConfigChoice[]
  }
  "engineSession/fork": {
    parentSessionId: string
    requestId: string
    throughSeq: number
  }
  "engineSession/listSideChats": { parentSessionId: string }
  "engineSession/promote": { sessionId: string }
  "engineSession/list": Record<string, never>
  "engineSession/read": { sessionId: string }
  "engineSession/warm": { sessionId: string }
  "engineSession/changes": { sessionId: string; afterSeq: number }
  "engineSession/subscribe": { sessionId: string }
  "engineSession/unsubscribe": { sessionId: string }
  "engineSession/send": {
    sessionId: string
    requestId: string
    /** A welcome-page first input must target its own still-empty creation. */
    creationRequestId?: string
    text: string
    content?: InputContent
    mode?: "auto" | "queue"
  }
  "engineSession/queue": { sessionId: string } & EngineQueueAction
  "engineSession/cancel": { sessionId: string; turnId: string }
  "engineSession/configure": {
    sessionId: string
    configId: string
    value: string
  }
  "engineSession/respondPermission": {
    sessionId: string
    requestId: string
    optionId: string
    turnId?: string
  }
  "engineSession/acknowledgeRequest": {
    sessionId: string
    requestId: string
  }
}

export type EngineRpcResponses = {
  "engineHistory/list": EngineHistoryPage
  "engineHistory/open": EngineSessionSummary
  "engine/list": { engines: readonly EngineDescriptor[] }
  "engine/discover": EngineDiscovery
  "engine/registry": { entries: readonly AcpRegistryEntry[] }
  "engine/install": EngineDiscovery
  "engine/uninstall": EngineDiscovery
  "engine/refreshCatalog": EngineDescriptor
  "engine/usage": ApiReadSubscriptionResponse
  "engine/probe": AcpProbeResult
  "engineLogin/start": EngineLoginState
  "engineLogin/read": EngineLoginState
  "engineLogin/submit": EngineLoginState
  "engineLogin/cancel": Record<string, never>
  "engineSession/delete": { deleted: boolean }
  "engineSession/create": EngineSessionSnapshot
  "engineSession/createSideChat": EngineSessionSnapshot
  "engineSession/fork": EngineSessionSnapshot
  "engineSession/listSideChats": { sessions: readonly EngineSessionSummary[] }
  "engineSession/promote": EngineSessionSnapshot
  "engineSession/list": { sessions: readonly EngineSessionSummary[] }
  "engineSession/read": EngineSessionSnapshot
  "engineSession/warm": Record<string, never>
  "engineSession/changes": EngineChangePage
  "engineSession/subscribe": { cursor: number }
  "engineSession/unsubscribe": Record<string, never>
  "engineSession/send": EngineSendResult
  "engineSession/queue": boolean
  "engineSession/cancel": { status: "requested" | "not_running" }
  "engineSession/configure": boolean
  "engineSession/respondPermission": boolean
  "engineSession/acknowledgeRequest": boolean
}

import type {
  ApiReadSubscriptionResponse,
  ApiSideChatSummary,
} from "./application.ts"
import type {
  AcpConfigControl,
  AcpSlashCommand,
  EngineConfigChoice,
} from "./acp-config.ts"
import type { InputContent } from "./user-input.ts"

export type EnginePromptCapabilities = Readonly<{
  image?: true
  embeddedContext?: true
}>
