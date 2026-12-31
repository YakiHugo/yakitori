import type { DeleteScope } from "../../protocol/session-delete.ts"
import type { WorkbenchExternalSession } from "../../protocol/workbench.ts"
import type {
  ApiSessionDetail,
  ApiSessionSummary,
  ApiSetGoalRequest,
  ApiSkillSummary,
  ApiUserModelPreference,
  HistoryLocation,
} from "../../protocol/application.ts"
import type { ModelSelection } from "../../protocol/events.ts"
import type { ContextExcerpt } from "../../protocol/input-context.ts"
import type { QueuedInput } from "../../protocol/input-queue.ts"
import type { InputContent, InputDraft } from "../../protocol/user-input.ts"
import {
  createExecutionViewState,
  type ExecutionViewState,
} from "../../shared/execution-view.ts"
import {
  hasInputDraft,
  textInputDraft,
  trimInputDraft,
} from "../input-draft.ts"
import type {
  PendingAdmission,
  StoredSteer,
  UNCONFIRMED_INPUT_NOTICE,
} from "../input-recovery-memory.ts"
import type { SessionStream } from "../lib/rpc-client.ts"
import { getClientState } from "./client-state-store.ts"
import type { VisualizationSelection } from "../visualization-selection.ts"
import { createSessionStreamCache } from "./session-stream-cache.ts"

export const createDraftThreadId = (): string => `draft_${crypto.randomUUID()}`
export const firstInputDraftSessionId = "draft_first_input"
export const unsentProjectKey = (projectId: string | undefined): string =>
  projectId ?? ""

export type HistoryMatch = Readonly<{
  sessionId: string
  location: HistoryLocation
  title?: string
  summary?: ApiSessionSummary
}>

export type SessionDraft = Readonly<{
  content: InputDraft | undefined
  excerpts: readonly ContextExcerpt[]
}>

export type SessionStoreData = {
  streamCache: ReturnType<typeof createSessionStreamCache>
  apiBase: string
  busy: boolean
  composerFocusRevision: number
  execution: ExecutionViewState
  inFlightActions: ReadonlySet<string>
  message: string | typeof UNCONFIRMED_INPUT_NOTICE | undefined
  messageKind: "connection" | "warning" | "error" | undefined
  modelSelections: Record<string, ModelSelection>
  restoringModelSelectionFor: string | undefined
  // The active session's live composer state. Drafts of inactive sessions
  // park in sessionDrafts and are restored on selection; neither is a
  // persistence or attachment-lifecycle authority.
  draftModelSelection: ModelSelection | undefined
  newSessionPrompt: InputDraft | undefined
  newSessionExcerpts: readonly ContextExcerpt[]
  promptDraft: InputDraft | undefined
  promptExcerpts: readonly ContextExcerpt[]
  queuedItems: readonly QueuedInput[]
  recoveredAdmission: PendingAdmission | undefined
  sessionDrafts: Record<string, SessionDraft>
  pendingSteers: Record<string, readonly StoredSteer[]>
  restoredSteerRequestIds: Readonly<Record<string, true>>
  // Skills discoverable in the selected session's working directory.
  sessionSkills: readonly ApiSkillSummary[]
  sessionSkillsError: string | undefined
  hydratingSessionId: string | undefined
  // Stored sequence before the loaded transcript. Absent once the start is loaded.
  historyBefore: number | undefined
  historyMatch: HistoryMatch | undefined
  selection: Readonly<{ sessionId?: string }>
  sessionSelectionIntentRevision: number
  sessionHistoryRevisions: Record<string, number>
  selectedSession: ApiSessionDetail | undefined
  // Stable across draft creation, navigation and promotion to a server session.
  threadId: string
  newSessionThreadId: string
  // First-send sessions awaiting input admission, keyed by project. Keep their
  // composer reachable if admission fails after session creation succeeds.
  unsentSessionByProject: Readonly<Record<string, string>>
  sessionThreadIds: Readonly<Record<string, string>>
  stream: SessionStream | undefined
}

export type SessionStoreActions = {
  dismissInputRecoveryNotice(): void
  dismissMessage(): void
  boot(): Promise<WorkbenchExternalSession | undefined>
  clearSessionSelection(input?: {
    projectId: string | undefined
    threadId?: string
  }): void
  startNewSession(projectId?: string): void
  setNewSessionProject(projectId?: string): void
  createSession(title?: string): Promise<string | undefined>
  deleteSession(sessionId: string, scope?: DeleteScope): Promise<void>
  revertSession(
    atInputId: string,
    reason: "undo" | "edit",
    content?: InputContent,
  ): Promise<void>
  resetSessionHistory(
    sessionId?: string,
    options?: Readonly<{ preserveRecovery?: boolean }>,
  ): void
  loadEarlierHistory(
    options?: Readonly<{ beforePrepend?: () => void }>,
  ): Promise<boolean>
  prefetchEarlierHistory(): Promise<boolean>
  loadTurnActivity(turnId: string): Promise<void>
  loadHistoryThrough(itemId: string, signal?: AbortSignal): Promise<boolean>
  selectSession(sessionId: string, summary?: ApiSessionSummary): Promise<void>
  admitInput(
    parts: InputDraft,
    // "queue" skips steering: the input joins the durable pending queue and
    // dispatches as the next Turn when the Session goes idle.
    mode?: "auto" | "queue",
    visualization?: VisualizationSelection,
  ): Promise<void>
  cancelTurn(turnId: string): Promise<void>
  dismissQuestions(toolCallId: string): void
  restoreQuestionDraft(sessionId: string, toolCallId: string): void
  resumeTurn(turnId: string, modelSelection?: ModelSelection): Promise<void>
  cancelQueuedInput(inputId: string): Promise<void>
  refreshQueuedInputs(): Promise<void>
  updateQueuedInput(inputId: string, parts: InputDraft): Promise<boolean>
  reorderQueuedInputs(inputIds: readonly string[]): Promise<void>
  startQueuedInput(inputId: string): Promise<void>
  resolvePermission(
    turnId: string,
    permissionRequestId: string,
    behavior: "allow" | "deny",
  ): Promise<void>
  setPromptDraft(parts: InputDraft): void
  addPromptExcerpt(excerpt: ContextExcerpt): void
  removePromptExcerpt(id: string): void
  updatePromptExcerpt(excerpt: ContextExcerpt): void
  setModelSelection(
    sessionId: string | undefined,
    selection: ModelSelection | undefined,
  ): void
  setGoal(input: ApiSetGoalRequest): Promise<boolean>
  clearGoal(sessionId: string): Promise<boolean>
}

export type SessionStore = SessionStoreData & SessionStoreActions

export function selectCurrentThreadId(
  state: Pick<SessionStoreData, "selection" | "threadId" | "sessionThreadIds">,
): string {
  const sessionId = state.selection.sessionId
  return sessionId === undefined
    ? state.threadId
    : (state.sessionThreadIds[sessionId] ?? sessionId)
}

export function createInitialSessionState(): SessionStoreData {
  const newSessionThreadId = createDraftThreadId()
  return {
    streamCache: createSessionStreamCache(),
    apiBase: initialApiBase(),
    busy: false,
    composerFocusRevision: 0,
    execution: createExecutionViewState(),
    inFlightActions: new Set(),
    message: undefined,
    messageKind: undefined,
    modelSelections: initialModelSelections(),
    restoringModelSelectionFor: undefined,
    draftModelSelection: undefined,
    newSessionPrompt: undefined,
    newSessionExcerpts: [],
    promptDraft: undefined,
    promptExcerpts: [],
    queuedItems: [],
    recoveredAdmission: undefined,
    sessionDrafts: {},
    pendingSteers: {},
    restoredSteerRequestIds: {},
    sessionSkills: [],
    sessionSkillsError: undefined,
    hydratingSessionId: undefined,
    historyBefore: undefined,
    historyMatch: undefined,
    selection: {},
    sessionSelectionIntentRevision: 0,
    sessionHistoryRevisions: {},
    selectedSession: undefined,
    threadId: newSessionThreadId,
    newSessionThreadId,
    unsentSessionByProject: {},
    sessionThreadIds: {},
    stream: undefined,
  }
}

export function resolveEffectiveModel(
  input: Readonly<{
    sessionCurrent: ModelSelection | undefined
    userPreference: ApiUserModelPreference | undefined
    defaultProvider: string | undefined
    defaultModel: string | undefined
  }>,
): ModelSelection | undefined {
  if (input.sessionCurrent) return input.sessionCurrent
  if (input.userPreference) return input.userPreference
  if (!input.defaultProvider || !input.defaultModel) return undefined
  return { provider: input.defaultProvider, model: input.defaultModel }
}

function initialApiBase(): string {
  const queryApi = new URLSearchParams(globalThis.location.search).get("api")
  if (queryApi) return queryApi
  return globalThis.location.origin
}

export function stashSessionDraft(
  state: SessionStoreData,
): Record<string, SessionDraft> {
  const sessionId = state.selection.sessionId
  if (sessionId === undefined) return state.sessionDrafts
  const hasContent =
    hasInputDraft(trimInputDraft(state.promptDraft ?? textInputDraft(""))) ||
    state.promptExcerpts.length > 0
  const sessionDrafts = { ...state.sessionDrafts }
  if (hasContent) {
    sessionDrafts[sessionId] = {
      content: state.promptDraft,
      excerpts: state.promptExcerpts,
    }
  } else {
    delete sessionDrafts[sessionId]
  }
  return sessionDrafts
}

export function takeSessionDraft(
  sessionDrafts: Record<string, SessionDraft>,
  sessionId: string,
): Pick<SessionStoreData, "sessionDrafts" | "promptDraft" | "promptExcerpts"> {
  const next = { ...sessionDrafts }
  const draft = next[sessionId]
  delete next[sessionId]
  return {
    sessionDrafts: next,
    promptDraft: draft?.content,
    promptExcerpts: draft?.excerpts ?? [],
  }
}

export function readSavedModelSelections(): Record<string, ModelSelection> {
  const raw = getClientState("modelSelections")
  if (raw === undefined) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return {}
    }
    return parsed as Record<string, ModelSelection>
  } catch {
    return {}
  }
}

function initialModelSelections(): Record<string, ModelSelection> {
  return readSavedModelSelections()
}

// Recovery reminders belong to the composer, never to a failed sidebar action.
export function sessionTaskError({
  message,
}: Pick<SessionStoreData, "message">) {
  return typeof message === "string" ? message : undefined
}

export function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error) return error.message
  return fallback
}
