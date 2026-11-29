import type { SessionSidebarStore } from "./session-sidebar-store.ts"
import type { StoredThread } from "../core/rollout.ts"
import type { SessionSidebar } from "../core/session-sidebar.ts"
import type { ThreadManager } from "../core/thread-manager.ts"
import type { ThreadStore } from "../core/thread-store.ts"
import type { RolloutAssets } from "../core/rollout-assets.ts"
import type { StoredEventEnvelope } from "../kernel/index.ts"
import type {
  LiveSessionSnapshot,
  SessionActivityResponse,
  SessionInputStatusResponse,
  SessionCompletedNotification,
} from "../protocol/rpc-methods.ts"
import type { SessionTurnsResponse } from "../protocol/session-turns.ts"
import type { AgentSummary } from "../runtime/agent-control.ts"
import type { GoalRuntime } from "../runtime/extensions/goal-runtime.ts"
import type {
  RuntimePermissionReason,
  RuntimePermissionRequest,
} from "../runtime/permission-gate.ts"
import type { SkillMetadata } from "../runtime/extensions/skills.ts"
import type { ApplicationResult } from "./application-result.ts"
import type { InputQueue, QueuedInput } from "./input-queue.ts"
import type { OperationalFailureReporter } from "./operational-errors.ts"
import type {
  ApiClearGoalResponse,
  ApiReadGoalResponse,
  ApiResumeTurnResponse,
  ApiSetGoalResponse,
} from "./protocol.ts"
import type {
  ApiAdmitInputResponse,
  ApiCancelInputResponse,
  ApiCancelTurnResponse,
  ApiCompactSessionResponse,
  ApiCreateSessionResponse,
  ApiDeleteSessionResponse,
  ApiListAgentsResponse,
  ApiListSessionsResponse,
  ApiListSkillsResponse,
  ApiReadSessionEventsResponse,
  ApiReadSessionResponse,
  ApiReadUsageResponse,
  ApiResolvePermissionResponse,
  ApiRevertSessionResponse,
  ApiSearchSessionOccurrencesResponse,
  ApiSearchSessionsResponse,
  ApiSessionSummary,
  ApiSteerInputResponse,
} from "./protocol.ts"
import type { SessionTitleGenerator } from "./session-title.ts"
import type { ProjectStore } from "./sqlite-project-store.ts"

export type SessionCreateDefaults = {
  readonly workingDirectory: string
  readonly mateId: string
  readonly mateRevisionId: string
}

export type ThreadServerHandlerOptions = {
  readonly goals?: GoalRuntime
  readonly manager: ThreadManager
  readonly discardThread?: (threadId: string) => Promise<void>
  readonly sidebar: SessionSidebarStore
  readonly store: ThreadStore
  readonly listAgents?: (
    stored: StoredThread,
  ) => Promise<readonly AgentSummary[]>
  readonly eventHub?: {
    publishDurable(events: readonly StoredEventEnvelope[]): void
    publishTransient(
      event: import("../runtime/live-events.ts").LiveSessionEvent,
    ): void
    resetSession(sessionId: string): void
  }
  readonly sessionDefaults?: SessionCreateDefaults
  readonly resolvePermission?: (input: {
    readonly sessionId: string
    readonly turnId: string
    readonly permissionRequestId: string
    readonly behavior: "allow" | "deny"
    readonly reason?: RuntimePermissionReason
  }) => boolean
  readonly listPendingPermissions?: (
    sessionId: string,
  ) => readonly RuntimePermissionRequest[]
  readonly maxInputBytes?: number
  readonly availableProviders?: readonly string[]
  readonly prepareModelRouting?: () => Promise<void>
  // Fire-and-forget first-input title naming; absent in tests/embedders
  // without a model directory.
  readonly sessionTitle?: SessionTitleGenerator
  readonly rolloutAssets?: RolloutAssets
  readonly releaseDraftRolloutAssets?: (rolloutIds: readonly string[]) => void
  // Lists the skills the runtime would discover for a session's working
  // directory. Absent in tests and embedders without skill discovery.
  readonly listSessionSkills?: (input: {
    readonly sessionId: string
    readonly workingDirectory: string
    readonly projectId?: string
  }) => Promise<readonly SkillMetadata[]>
  // Enables projectId on session create/list and orphan suppression on reads.
  readonly projectStore?: ProjectStore
  readonly inputQueue?: InputQueue
  readonly inputQueueDatabasePath?: string
  readonly notifyQueueChanged?: (sessionId: string) => void
  readonly reportOperationalFailure?: OperationalFailureReporter
  readonly onRootTurnCompleted?: (event: SessionCompletedNotification) => void
  readonly notifySidebarChanged?: (sessionId: string) => void
  readonly notifySessionHistoryReset?: (sessionId: string) => void
}

export type ServerHandlers = {
  readGoal(input: unknown): Promise<ApplicationResult<ApiReadGoalResponse>>
  setGoal(input: unknown): Promise<ApplicationResult<ApiSetGoalResponse>>
  clearGoal(input: unknown): Promise<ApplicationResult<ApiClearGoalResponse>>
  listAgents(input: unknown): Promise<ApplicationResult<ApiListAgentsResponse>>
  readSidebar(): Promise<ApplicationResult<SessionSidebar>>
  updateSidebar(input: unknown): Promise<ApplicationResult<SessionSidebar>>
  readUsage(): Promise<ApplicationResult<ApiReadUsageResponse>>
  createSession(
    input?: unknown,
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
  ): Promise<ApplicationResult<ApiAdmitInputResponse | ApiSteerInputResponse>>
  admitQuestionAnswer(
    input: unknown,
  ): Promise<ApplicationResult<ApiAdmitInputResponse | ApiSteerInputResponse>>
  queueInput(input: unknown): Promise<ApplicationResult<ApiAdmitInputResponse>>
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
  readSessionEvents(
    input: unknown,
  ): Promise<ApplicationResult<ApiReadSessionEventsResponse>>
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
}

export type ThreadServerHandlers = ServerHandlers & {
  close(): Promise<void>
}
