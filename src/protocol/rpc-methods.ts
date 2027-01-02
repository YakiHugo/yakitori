import type { DeleteScope } from "./session-delete.ts"
import type {
  ClientStateReadParams,
  ClientStateReadResponse,
  ClientStateWriteParams,
  ClientStateWriteResponse,
} from "./client-state.ts"
import type {
  WorkbenchListResponse,
  WorkbenchSearchResponse,
} from "./workbench.ts"
import type {
  ApiAdmitInputRequest,
  ApiAdmitInputResponse,
  ApiCancelInputRequest,
  ApiCancelInputResponse,
  ApiCancelTurnRequest,
  ApiCancelTurnResponse,
  ApiClearGoalResponse,
  ApiCompactSessionResponse,
  ApiCreateProjectResponse,
  ApiCreateSessionRequest,
  ApiCreateSessionResponse,
  ApiDeleteSessionResponse,
  ApiForkSideRequest,
  ApiSideChatSummary,
  SideChatAnchor,
  ApiListAgentsResponse,
  ApiListProjectsResponse,
  ApiListProvidersResponse,
  ApiListSkillsResponse,
  ApiPendingPermission,
  ApiReadGoalResponse,
  ApiReadSessionRequest,
  ApiReadSessionResponse,
  ApiReadSubscriptionRequest,
  ApiReadSubscriptionResponse,
  ApiReadUsageResponse,
  ApiResolvePermissionRequest,
  ApiResumeTurnRequest,
  ApiResumeTurnResponse,
  ApiRevertSessionRequest,
  ApiRevertSessionResponse,
  ApiSearchSessionOccurrencesRequest,
  ApiSearchSessionOccurrencesResponse,
  ApiSearchSessionsRequest,
  ApiServerDiagnostics,
  ApiSessionSummary,
  ApiSetGoalRequest,
  ApiSetGoalResponse,
  ApiSteerInputRequest,
  ApiSteerInputResponse,
  ApiUpdateProjectResponse,
  ApiUpdateUserModelPreferenceResponse,
  ApiUserModelPreference,
} from "./application.ts"
import type {
  ComputerFollowResult,
  ComputerPreviewCatalog,
  ComputerPreviewFrame,
  ComputerPreviewTarget,
  ComputerPreviewTurn,
} from "./computer-preview.ts"
import type {
  ConfigFileSnapshot,
  ConfigurationSnapshot,
} from "./configuration.ts"
import type { ComputerUseStatus } from "./connections.ts"
import type { BrowserOwner } from "./desktop-browser.ts"
import type { EngineRpcParams, EngineRpcResponses } from "./engine.ts"
import type { AppSessionEventEnvelope, TurnCompletion } from "./events.ts"
import type { ThreadGoal } from "./goal.ts"
import type { QueuedInput } from "./input-queue.ts"
import type {
  MateDirectory,
  MateModeState,
  MateTaskPage,
  MateWorkMode,
} from "./mate-mode.ts"
import type {
  ModelRoutePreview,
  ModelRoutePreviewRequest,
} from "./model-routing.ts"
import type { AssetRpcParams, AssetRpcResponses } from "./asset-access.ts"
import type { ChatGPTRpcParams, ChatGPTRpcResponses } from "./rpc-chatgpt.ts"
import type { WeixinRpcParams, WeixinRpcResponses } from "./weixin.ts"
import type { AutomationCommand, AutomationState } from "./automation.ts"
import type {
  InteractionRpcParams,
  InteractionRpcResponses,
} from "./rpc-interaction.ts"
import type {
  ExtensionsRpcParams,
  ExtensionsRpcResponses,
} from "./extensions.ts"
import type { McpRpcParams, McpRpcResponses } from "./rpc-mcp.ts"
import type { MemoryRpcParams, MemoryRpcResponses } from "./rpc-memory.ts"
import type { ProviderRpcParams, ProviderRpcResponses } from "./rpc-provider.ts"
import type { SpeechRpcParams, SpeechRpcResponses } from "./rpc-speech.ts"
import type {
  WorkspaceRpcParams,
  WorkspaceRpcResponses,
} from "./rpc-workspace.ts"
import type { NonInteractiveApprovalMode } from "./input-queue.ts"
import type { SessionSidebar, SidebarChange } from "./sidebar.ts"
import type {
  SessionActiveTurn,
  SessionTurnsParams,
  SessionTurnsResponse,
} from "./session-turns.ts"
import type {
  VisualizationAddress,
  VisualizationDocument,
  VisualizationState,
  VisualizationUpdateResult,
} from "./visualization.ts"
import type { WorkspaceReadResponse } from "./workspace.ts"
export type InitializeParams = Readonly<{
  clientInfo: Readonly<{ name: string; version: string }>
  capabilities?: Readonly<{
    experimentalApi?: boolean
    optOutNotificationMethods?: readonly string[]
  }>
}>

export const CURRENT_RPC_PROTOCOL_VERSION = 1

export type ServerCapabilities = Readonly<{
  sessionExec?: boolean
  desktopBrowser?: boolean
  computerUse?: boolean
}>

export type InitializeResponse = Readonly<{
  userAgent: string
  platformFamily: string
  platformOs: string
  protocolVersion?: number
  instanceId?: string
  capabilities?: ServerCapabilities
}>

export type SessionListParams = Readonly<{
  archived?: boolean
  sectionId?: string | null
  cursor?: string
  limit?: number
  workingDirectory?: string
  projectId?: string
}>

export type SessionOpenParams = Readonly<{ sessionId: string }>

export type LiveSessionSnapshot = ApiReadSessionResponse &
  Readonly<{
    watermarkSeq: number
    activeTurn?: SessionActiveTurn
  }>

export type OpenSessionSnapshot = LiveSessionSnapshot &
  Readonly<{ history: Extract<SessionTurnsResponse, { view: "summary" }> }>

export type SessionInputStatusParams = Readonly<{
  sessionId: string
  requestIds: readonly string[]
}>

export type SessionExecParams = Readonly<{
  sessionId: string
  requestId: string
  content: ApiAdmitInputRequest["content"]
  modelSelection?: ApiAdmitInputRequest["modelSelection"]
  approvalMode: NonInteractiveApprovalMode
  timeoutMs?: number
}>

export type SessionExecResponse = Readonly<{
  sessionId: string
  rolloutId: string
  turnId: string
  requestId: string
}>

export type SessionInputStatusResponse = Readonly<{
  rolloutId: string
  seq: number
  events: readonly AppSessionEventEnvelope[]
}>

export type SessionActivityParams = Readonly<{
  sessionId: string
  rolloutId: string
  turnId: string
  before?: number
  aroundItemId?: string
}>

export type SessionActivityResponse = Readonly<{
  events: readonly AppSessionEventEnvelope[]
  nextBefore?: number
}>

export type SessionUnsubscribeParams = Readonly<{ sessionId: string }>

export type ProjectListParams = Readonly<{
  cursor?: string
  limit?: number
}>

// A name alone allocates a fresh folder. Idempotency keys apply to registration
// of caller-supplied roots in the project store.
export type ProjectCreateParams = Readonly<
  | { name: string; roots?: never; idempotencyKey?: never }
  | { name?: string; roots: readonly string[]; idempotencyKey?: string }
>

export type ProjectUpdateParams = Readonly<{
  projectId: string
  name?: string
  roots?: readonly string[]
  metadata?: Readonly<Record<string, string>>
  pinned?: boolean
}>

export type ProjectMoveParams = Readonly<{
  projectId: string
  toPosition: number
}>

export type ProjectDeleteParams = Readonly<{ projectId: string }>

export type ConfigReadParams = Readonly<{ cwd?: string; includeMcp?: boolean }>

export type ConfigWriteParams = Readonly<{
  keyPath: readonly string[]
  value?: unknown
  remove?: boolean
  expectedVersion?: string
  cwd?: string
  projectId?: string
  expectedUserVersion?: string
}>

export type SessionEventNotification = Readonly<{
  sessionId: string
  seq: number
  event: AppSessionEventEnvelope
}>

type SessionNotice = Readonly<{
  parentSessionId?: string
  engineId?: string
  sessionId: string
  title?: string
  preview?: string
}>

export type SessionCompletedNotification = SessionNotice &
  Readonly<{
    turnId: string
    reason?: NonNullable<TurnCompletion["reason"]>
    automationStatus?: "completed" | "failed" | "interrupted"
  }>

export type SessionAttentionNotification = SessionNotice &
  (
    | Readonly<{ kind: "failed"; turnId: string }>
    | Readonly<{
        kind: "approval" | "question" | "resolved"
        requestId: string
        turnId?: string
        action?: string
      }>
  )

export type BrowserOwnerChangedNotification = Readonly<{
  tabId: string
  owner: BrowserOwner | null
}>

export type GoalChangedNotification = Readonly<{
  sessionId: string
  goal: ThreadGoal | null
}>

export type SessionSubscriptionErrorNotification = Readonly<{
  sessionId: string
  message: string
}>

export type ProjectChangeType = "created" | "updated" | "deleted"

export type ProjectChangedNotification = Readonly<{
  projectId: string
  changeType: ProjectChangeType
}>

export type SidebarChangedNotification = Readonly<{
  sidebar?: SessionSidebar
  sessionId?: string
  removedSessionId?: string
}>

export type McpStatusChangedNotification = Readonly<{
  sessionId: string
}>

export type SessionPermissionRequestParams = Readonly<
  { sessionId: string } & ApiPendingPermission
>

export type SessionPermissionRequestResult = Readonly<
  Pick<ApiResolvePermissionRequest, "behavior" | "reason">
>

export type RpcMethodParams = Readonly<
  AssetRpcParams &
    SpeechRpcParams &
    EngineRpcParams &
    ChatGPTRpcParams &
    WeixinRpcParams &
    ProviderRpcParams &
    WorkspaceRpcParams &
    InteractionRpcParams &
    McpRpcParams &
    MemoryRpcParams &
    ExtensionsRpcParams & {
      "automation/list": Record<string, never>
      "mate/list": Record<string, never>
      "mate/create": Readonly<{
        name: string
        role: string
        instructions: string
      }>
      "mate/open": Readonly<{ mateId: string }>
      "mate/tasks": Readonly<{ sessionId: string; before?: number }>
      "automation/change": AutomationCommand
      "computer/status": Readonly<Record<string, never>>
      "computer/connect": Readonly<Record<string, never>>
      "computer/disconnect": Readonly<Record<string, never>>
      "computer/takeover": Readonly<Record<string, never>>
      "browser/takeover": Readonly<{
        tabId: string
        expectedOwner: BrowserOwner
      }>
      "computer/preview/catalog": Readonly<{ viewerId: string }>
      "computer/preview/follow": ComputerPreviewTurn &
        Readonly<{ viewerId: string }>
      "computer/preview/capture": Readonly<{
        viewerId: string
        target: ComputerPreviewTarget
      }>
      "computer/preview/stop": Readonly<{ viewerId: string }>
      initialize: InitializeParams
      "server/ping": Readonly<Record<string, never>>
      "server/diagnostics": Readonly<Record<string, never>>
      "sidebar/read": Readonly<Record<string, never>>
      "sidebar/update": SidebarChange
      "goal/read": ApiReadSessionRequest
      "goal/set": ApiSetGoalRequest
      "goal/clear": ApiReadSessionRequest
      "usage/read": import("./usage.ts").UsageReadParams
      "usage/refreshPricing": Readonly<Record<string, never>>
      "workbench/list": SessionListParams
      "workbench/search": ApiSearchSessionsRequest
      "agent/list": ApiReadSessionRequest
      "session/searchOccurrences": ApiSearchSessionOccurrencesRequest
      "session/create": ApiCreateSessionRequest
      "session/read": ApiReadSessionRequest
      "session/summary": ApiReadSessionRequest
      "session/mateMode": Readonly<{ sessionId: string; mode?: MateWorkMode }>
      "session/skills": Readonly<{ sessionId?: string; projectId?: string }>
      "session/skill/read": Readonly<{
        sessionId?: string
        projectId?: string
        path: string
        offset?: number
        limit?: number
      }>
      "session/sideAnchor": ApiReadSessionRequest
      "session/forkSide": ApiForkSideRequest
      "session/listSideChats": ApiReadSessionRequest
      "session/promote": ApiReadSessionRequest
      "session/delete": ApiReadSessionRequest & { scope?: DeleteScope }
      "session/close": ApiReadSessionRequest
      "session/revert": ApiRevertSessionRequest &
        Readonly<{ sessionId: string }>
      "session/compact": Readonly<{ sessionId: string; requestId?: string }>
      "session/input": ApiAdmitInputRequest
      "session/exec": SessionExecParams
      "session/input/status": SessionInputStatusParams
      "session/input/queue": ApiAdmitInputRequest
      "session/queue/list": ApiReadSessionRequest
      "session/queue/update": ApiAdmitInputRequest &
        Readonly<{ inputId: string }>
      "session/queue/reorder": Readonly<{
        sessionId: string
        inputIds: readonly string[]
      }>
      "session/queue/start": Readonly<{ sessionId: string; inputId?: string }>
      "session/input/steer": ApiSteerInputRequest
      "session/input/cancel": ApiCancelInputRequest
      "session/turn/cancel": ApiCancelTurnRequest
      "session/turn/resume": ApiResumeTurnRequest
      "session/open": SessionOpenParams
      "session/turns/list": SessionTurnsParams
      "session/turn/activity": SessionActivityParams
      "session/visualization/read": VisualizationAddress
      "session/visualization/update": VisualizationAddress & VisualizationState
      "session/unsubscribe": SessionUnsubscribeParams
      "project/list": ProjectListParams
      "project/open": Readonly<{ path: string; name?: string }>
      "project/create": ProjectCreateParams
      "project/update": ProjectUpdateParams
      "project/move": ProjectMoveParams
      "project/delete": ProjectDeleteParams
      "provider/list": Readonly<Record<string, never>>
      "model/preview": ModelRoutePreviewRequest
      "subscription/read": ApiReadSubscriptionRequest
      "config/read": ConfigReadParams
      "config/write": ConfigWriteParams
      "config/readFile": Readonly<{ cwd?: string }>
      "config/writeFile": Readonly<{
        content: string
        expectedVersion: string
        cwd?: string
        projectId?: string
        expectedUserVersion?: string
      }>
      "clientState/read": ClientStateReadParams
      "clientState/write": ClientStateWriteParams
      "userPreference/write": ApiUserModelPreference
    }
>

export type RpcMethodResponses = Readonly<
  AssetRpcResponses &
    SpeechRpcResponses &
    EngineRpcResponses &
    ChatGPTRpcResponses &
    WeixinRpcResponses &
    ProviderRpcResponses &
    WorkspaceRpcResponses &
    InteractionRpcResponses &
    McpRpcResponses &
    MemoryRpcResponses &
    ExtensionsRpcResponses & {
      "automation/list": AutomationState
      "mate/list": MateDirectory
      "mate/create": Readonly<{ mateId: string }>
      "mate/open": Readonly<{ sessionId: string }>
      "mate/tasks": MateTaskPage
      "automation/change": AutomationState
      "computer/status": ComputerUseStatus
      "computer/connect": ComputerUseStatus
      "computer/disconnect": ComputerUseStatus
      "computer/takeover": ComputerUseStatus
      "browser/takeover": Readonly<Record<string, never>>
      "computer/preview/catalog": ComputerPreviewCatalog
      "computer/preview/follow": ComputerFollowResult
      "computer/preview/capture": ComputerPreviewFrame
      "computer/preview/stop": Readonly<Record<string, never>>
      initialize: InitializeResponse
      "server/ping": Readonly<Record<string, never>>
      "server/diagnostics": ApiServerDiagnostics
      "sidebar/read": SessionSidebar
      "sidebar/update": SessionSidebar
      "goal/read": ApiReadGoalResponse
      "goal/set": ApiSetGoalResponse
      "goal/clear": ApiClearGoalResponse
      "usage/read": ApiReadUsageResponse
      "usage/refreshPricing": Readonly<{
        pricing: import("./usage.ts").UsagePricingStatus
      }>
      "workbench/list": WorkbenchListResponse
      "workbench/search": WorkbenchSearchResponse
      "agent/list": ApiListAgentsResponse
      "session/searchOccurrences": ApiSearchSessionOccurrencesResponse
      "session/create": ApiCreateSessionResponse
      "session/read": ApiReadSessionResponse
      "session/summary": ApiSessionSummary
      "session/mateMode": MateModeState
      "session/skills": ApiListSkillsResponse
      "session/skill/read": WorkspaceReadResponse
      "session/sideAnchor": SideChatAnchor
      "session/forkSide": { sessionId: string }
      "session/listSideChats": { sideChats: readonly ApiSideChatSummary[] }
      "session/promote": { sessionId: string }
      "session/delete": ApiDeleteSessionResponse
      "session/close": ApiDeleteSessionResponse
      "session/revert": ApiRevertSessionResponse
      "session/compact": ApiCompactSessionResponse
      "session/input": ApiAdmitInputResponse | ApiSteerInputResponse
      "session/exec": SessionExecResponse
      "session/input/status": SessionInputStatusResponse
      "session/input/queue": ApiAdmitInputResponse
      "session/queue/list": Readonly<{ items: readonly QueuedInput[] }>
      "session/queue/update": Readonly<{ item: QueuedInput }>
      "session/queue/reorder": Readonly<{ items: readonly QueuedInput[] }>
      "session/queue/start": ApiAdmitInputResponse
      "session/input/steer": ApiSteerInputResponse
      "session/input/cancel": ApiCancelInputResponse
      "session/turn/cancel": ApiCancelTurnResponse
      "session/turn/resume": ApiResumeTurnResponse
      "session/open": OpenSessionSnapshot
      "session/turns/list": SessionTurnsResponse
      "session/turn/activity": SessionActivityResponse
      "session/visualization/read": VisualizationDocument
      "session/visualization/update": VisualizationUpdateResult
      "session/unsubscribe": Readonly<Record<string, never>>
      "project/list": ApiListProjectsResponse
      "project/open": ApiCreateProjectResponse
      "project/create": ApiCreateProjectResponse
      "project/update": ApiUpdateProjectResponse
      "project/move": Readonly<Record<string, never>>
      "project/delete": Readonly<Record<string, never>>
      "provider/list": ApiListProvidersResponse
      "model/preview": ModelRoutePreview
      "subscription/read": ApiReadSubscriptionResponse
      "config/read": ConfigurationSnapshot
      "config/write": ConfigurationSnapshot
      "config/readFile": ConfigFileSnapshot
      "config/writeFile": Readonly<{ version: string }>
      "clientState/read": ClientStateReadResponse
      "clientState/write": ClientStateWriteResponse
      "userPreference/write": ApiUpdateUserModelPreferenceResponse
    }
>
