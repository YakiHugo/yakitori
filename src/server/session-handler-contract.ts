import type { DatabaseSync } from "node:sqlite"
import type {
  WorkbenchListResponse,
  WorkbenchSearchResponse,
} from "../protocol/workbench.ts"
import type { StoredThread } from "../core/rollout.ts"
import type { QuestionOrigin } from "../core/session-io.ts"
import type { RolloutAssets } from "../core/rollout-assets.ts"
import type { ThreadManager } from "../core/thread-manager.ts"
import type { ThreadStore } from "../core/thread-store.ts"
import type { StoredEventEnvelope } from "../kernel/index.ts"
import type {
  MateDirectory,
  MateModeState,
  MateTaskPage,
  MateWorkMode,
} from "../protocol/mate-mode.ts"
import type {
  LiveSessionSnapshot,
  SessionActivityResponse,
  SessionAttentionNotification,
  SessionCompletedNotification,
  SessionExecResponse,
  SessionInputStatusResponse,
} from "../protocol/rpc-methods.ts"
import type { SessionTurnsResponse } from "../protocol/session-turns.ts"
import type {
  VisualizationDocument,
  VisualizationUpdateResult,
} from "../protocol/visualization.ts"
import type { SessionSidebar } from "../protocol/sidebar.ts"
import type { AgentSummary } from "../runtime/agent-control.ts"
import type { GoalRuntime } from "../runtime/extensions/goal-runtime.ts"
import type { SkillMetadata } from "../runtime/extensions/skills.ts"
import type {
  RuntimePermissionReason,
  RuntimePermissionRequest,
} from "../runtime/permission-gate.ts"
import type { ApplicationResult } from "./application-result.ts"
import type { InputQueue, QueuedInput } from "./input-queue.ts"
import type { OperationalFailureReporter } from "./operational-errors.ts"
import type {
  ApiAdmitInputRequest,
  ApiAdmitInputResponse,
  ApiCancelInputResponse,
  ApiCancelTurnResponse,
  ApiCompactSessionResponse,
  ApiCreateSessionResponse,
  ApiDeleteSessionResponse,
  ApiListAgentsResponse,
  ApiListSessionsResponse,
  ApiListSkillsResponse,
  ApiReadSessionResponse,
  ApiReadUsageResponse,
  ApiResolvePermissionResponse,
  ApiResumeTurnResponse,
  ApiRevertSessionResponse,
  ApiSearchSessionOccurrencesResponse,
  ApiSearchSessionsResponse,
  ApiSessionSummary,
  ApiSteerInputResponse,
} from "./protocol.ts"
import type { SessionSidebarStore } from "./session-sidebar-store.ts"
import type { SessionTitleGenerator } from "./session-title.ts"
import type { ProjectStore } from "./sqlite-project-store.ts"
import type { UsageService } from "./usage/usage-service.ts"
import type { UsagePricingStatus } from "../protocol/usage.ts"

export type SessionCreateDefaults = Readonly<{
  workingDirectory: string
  mateId: string
  mateRevisionId: string
}>

export type ThreadServerHandlerOptions = Readonly<{
  usage?: UsageService
  goals?: GoalRuntime
  mateMode?: (sessionId: string, mode?: MateWorkMode) => Promise<MateModeState>
  manager: ThreadManager
  discardThread?: (threadId: string) => Promise<void>
  workbenchDatabase?: DatabaseSync
  sidebar: SessionSidebarStore
  store: ThreadStore
  listAgents?: (stored: StoredThread) => Promise<readonly AgentSummary[]>
  eventHub?: {
    publishDurable(events: readonly StoredEventEnvelope[]): void
    publishTransient(
      event: import("../runtime/live-events.ts").LiveSessionEvent,
    ): void
    resetSession(sessionId: string): void
  }
  sessionDefaults?: SessionCreateDefaults
  resolvePermission?: (
    input: Readonly<{
      sessionId: string
      turnId: string
      permissionRequestId: string
      behavior: "allow" | "deny"
      reason?: RuntimePermissionReason
    }>,
  ) => boolean
  listPendingPermissions?: (
    sessionId: string,
  ) => readonly RuntimePermissionRequest[]
  maxInputBytes?: number
  availableProviders?: readonly string[]
  prepareModelRouting?: () => Promise<void>
  // Fire-and-forget first-input title naming; absent in tests/embedders
  // without a model directory.
  sessionTitle?: SessionTitleGenerator
  rolloutAssets?: RolloutAssets
  releaseDraftRolloutAssets?: (rolloutIds: readonly string[]) => void
  // Lists the skills the runtime would discover for a session's working
  // directory. Absent in tests and embedders without skill discovery.
  listSessionSkills?: (
    input: Readonly<{
      sessionId: string
      workingDirectory: string
      projectId?: string
    }>,
  ) => Promise<readonly SkillMetadata[]>
  readExternalSessionLocation?: (
    sessionId: string,
  ) => Readonly<{ workingDirectory: string; projectId?: string }> | undefined
  // Enables projectId on session create/list and orphan suppression on reads.
  projectStore?: ProjectStore
  inputQueue?: InputQueue
  notifyQueueChanged?: (sessionId: string) => void
  reportOperationalFailure?: OperationalFailureReporter
  onRootTurnCompleted?: (event: SessionCompletedNotification) => void
  onSessionAttention?: (event: SessionAttentionNotification) => void
  onTurnRecorded?: (sessionId: string, turnId: string) => void
  notifySidebarChanged?: (sessionId: string) => void
  notifySessionHistoryReset?: (sessionId: string) => void
  hasExternalSession?: (sessionId: string) => boolean
  readDefaultModelSelection?: () => Promise<
    import("../kernel/events.ts").ModelSelection | undefined
  >
}>

export type ServerHandlers = {
  automations?: import("./automations.ts").Automations
  mates?: {
    list(): Promise<MateDirectory>
    create(profile: unknown): Promise<{ mateId: string }>
    open(mateId: unknown): Promise<{ sessionId: string }>
    page(sessionId: unknown, before: unknown): Promise<MateTaskPage>
  }
  listWorkbench(
    input?: unknown,
  ): Promise<ApplicationResult<WorkbenchListResponse>>
  searchWorkbench(
    input?: unknown,
  ): Promise<ApplicationResult<WorkbenchSearchResponse>>
  sideAnchor(
    input: unknown,
  ): Promise<
    ApplicationResult<import("../protocol/application.ts").SideChatAnchor>
  >
  forkSide(input: unknown): Promise<ApplicationResult<{ sessionId: string }>>
  listSideChats(input: unknown): Promise<
    ApplicationResult<{
      sideChats: readonly import("../protocol/application.ts").ApiSideChatSummary[]
    }>
  >
  promoteSession(
    input: unknown,
  ): Promise<ApplicationResult<{ sessionId: string }>>
  listAgents(input: unknown): Promise<ApplicationResult<ApiListAgentsResponse>>
  readSidebar(): Promise<ApplicationResult<SessionSidebar>>
  updateSidebar(input: unknown): Promise<ApplicationResult<SessionSidebar>>
  readUsage(input?: unknown): Promise<ApplicationResult<ApiReadUsageResponse>>
  refreshUsagePricing(): Promise<
    ApplicationResult<{ pricing: UsagePricingStatus }>
  >
  createSession(
    input?: unknown,
    reservedThreadId?: string,
    owner?: Pick<SessionCreateDefaults, "mateId" | "mateRevisionId">,
  ): Promise<ApplicationResult<ApiCreateSessionResponse>>
  listSessions(
    input?: unknown,
  ): Promise<ApplicationResult<ApiListSessionsResponse>>
  searchSessions(
    input?: unknown,
  ): Promise<ApplicationResult<ApiSearchSessionsResponse>>
  searchSessionOccurrences(
    input: unknown,
  ): Promise<ApplicationResult<ApiSearchSessionOccurrencesResponse>>
  readSession(
    input: unknown,
  ): Promise<ApplicationResult<ApiReadSessionResponse>>
  readSessionSummary(
    input: unknown,
  ): Promise<ApplicationResult<ApiSessionSummary>>
  mateMode(input: unknown): Promise<ApplicationResult<MateModeState>>
  listSkills(input: unknown): Promise<ApplicationResult<ApiListSkillsResponse>>
  deleteSession(
    input: unknown,
  ): Promise<ApplicationResult<ApiDeleteSessionResponse>>
  closeSession(
    input: unknown,
  ): Promise<ApplicationResult<ApiDeleteSessionResponse>>
  revertSession(
    input: unknown,
  ): Promise<ApplicationResult<ApiRevertSessionResponse>>
  admitInput(
    input: unknown,
    admission?: "start_if_idle",
  ): Promise<ApplicationResult<ApiAdmitInputResponse | ApiSteerInputResponse>>
  execSession?(
    input: unknown,
    automationAccess?: import("../protocol/automation.ts").AutomationAccess,
  ): Promise<ApplicationResult<SessionExecResponse>>
  admitQuestionAnswer(
    input: ApiAdmitInputRequest & { readonly questionOrigin: QuestionOrigin },
  ): Promise<ApplicationResult<ApiAdmitInputResponse | ApiSteerInputResponse>>
  queueInput(
    input: unknown,
    mode?: "start_or_queue",
  ): Promise<ApplicationResult<ApiAdmitInputResponse>>
  listQueuedInputs(
    input: unknown,
  ): Promise<ApplicationResult<{ items: readonly QueuedInput[] }>>
  updateQueuedInput(
    input: unknown,
  ): Promise<ApplicationResult<{ item: QueuedInput }>>
  reorderQueuedInputs(
    input: unknown,
  ): Promise<ApplicationResult<{ items: readonly QueuedInput[] }>>
  startQueuedInput(
    input: unknown,
  ): Promise<ApplicationResult<ApiAdmitInputResponse>>
  steerInput(input: unknown): Promise<ApplicationResult<ApiSteerInputResponse>>
  compactSession(
    input: unknown,
  ): Promise<ApplicationResult<ApiCompactSessionResponse>>
  resumeTurn(input: unknown): Promise<ApplicationResult<ApiResumeTurnResponse>>
  cancelInput(
    input: unknown,
  ): Promise<ApplicationResult<ApiCancelInputResponse>>
  cancelTurn(input: unknown): Promise<ApplicationResult<ApiCancelTurnResponse>>
  resolvePermission(
    input: unknown,
  ): Promise<ApplicationResult<ApiResolvePermissionResponse>>
  readInputStatus(
    input: unknown,
  ): Promise<ApplicationResult<SessionInputStatusResponse>>
  listCompletedTurns(
    input: unknown,
  ): Promise<ApplicationResult<SessionTurnsResponse>>
  readLiveSession(
    input: unknown,
  ): Promise<ApplicationResult<LiveSessionSnapshot>>
  readDisplayActivity(
    input: unknown,
  ): Promise<ApplicationResult<SessionActivityResponse>>
  readVisualization(
    input: unknown,
  ): Promise<ApplicationResult<VisualizationDocument>>
  updateVisualization(
    input: unknown,
  ): Promise<ApplicationResult<VisualizationUpdateResult>>
}

export type ThreadServerHandlers = ServerHandlers & {
  close(): Promise<void>
}
