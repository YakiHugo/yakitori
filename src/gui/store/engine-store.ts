import type { DeleteScope } from "../../protocol/session-delete.ts"
import {
  type EngineSessionStream,
  type EngineSessionView,
  openEngineSessionStream,
} from "./engine-session-stream.ts"
import { create } from "zustand"
import type {
  EngineCatalog,
  EngineConfigChoice,
  EngineDescriptor,
  EngineSendResult,
  EngineSessionSnapshot,
  EngineSessionSummary,
} from "../../protocol/engine.ts"
import { catalogRefreshIntervalMs } from "../../protocol/engine.ts"
import {
  antigravityPermissionControl,
  clientBypassMode,
  isAcpModelControl,
  resolveDraftControls,
} from "../../protocol/acp-config.ts"
import { ApiErrorCode } from "../../protocol/application.ts"
import { submitEngineInput } from "../conversation-submission.ts"
import { isJsonObject } from "../../protocol/json.ts"
import {
  inputContent,
  isInputContent,
  type InputContent,
  type InputDraft,
} from "../../protocol/user-input.ts"
import {
  engineInputAwaitingAcknowledgement,
  projectEngineSession,
} from "../../shared/acp-execution-view.ts"
import {
  hasInputDraft,
  sameInputDraft,
  textInputDraft,
} from "../input-draft.ts"
import { translate } from "../i18n/use-translation.ts"
import {
  ApiRequestError,
  type AppRpcClient,
  getAppRpcClient,
} from "../lib/rpc-client.ts"
import {
  getClientState,
  listClientStateByPrefix,
  readActiveSessionRecord,
  removeClientState,
  setClientState,
  subscribeClientState,
  writeActiveSessionRecord,
} from "./client-state-store.ts"
import {
  cancelConversationTurn,
  configureEngineSession as applyEngineSetting,
  respondToEnginePermission,
} from "../lib/conversation-actions.ts"
import { useNoticeStore } from "./notice-store.ts"
import {
  beginFirstInput,
  type EngineFirstInput,
  finishFirstInput,
  firstInputScope,
  forgetFirstInput,
  recoverableFirstInputs,
} from "./engine-first-input.ts"
import { useSessionStore, useSidebarStore } from "./renderer-stores.ts"
import { createDraftThreadId } from "./session-state.ts"
import { removeConversationScopes } from "./thread-scope-store.ts"
import { useWorkspaceStore } from "./workspace-store.ts"

const pendingKey = (sessionId: string) => `enginePending:${sessionId}`
type PendingEngineInput = Readonly<{
  requestId: string
  creationRequestId?: string
  text?: string
  content?: InputContent
  mode?: "auto" | "queue"
}>
let sendSequence = 0
let activeSendSequence: number | undefined
const sendingRequests = new Map<
  string,
  { confirmed: boolean; first: boolean; sequence: number }
>()

function pendingInput(sessionId: string): PendingEngineInput | undefined {
  const stored = getClientState(pendingKey(sessionId))
  if (!stored) return undefined
  if (!stored.startsWith("{")) return { requestId: stored }
  let input: unknown
  try {
    input = JSON.parse(stored)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return undefined
  }
  if (
    !isJsonObject(input) ||
    typeof input.requestId !== "string" ||
    (input.creationRequestId !== undefined &&
      typeof input.creationRequestId !== "string") ||
    typeof input.text !== "string" ||
    (input.content !== undefined && !isInputContent(input.content)) ||
    (input.mode !== undefined &&
      input.mode !== "auto" &&
      input.mode !== "queue")
  )
    return undefined
  return {
    requestId: input.requestId,
    ...(input.creationRequestId === undefined
      ? {}
      : { creationRequestId: input.creationRequestId }),
    text: input.text,
    ...(input.content === undefined ? {} : { content: input.content }),
    ...(input.mode === undefined ? {} : { mode: input.mode }),
  }
}

function resolveMissingReceipt(
  state: EngineState,
  snapshot: EngineSessionSnapshot,
) {
  const id = snapshot.session.id
  const requestId = state.pendingRequestId
  if (
    !requestId ||
    sendingRequests.has(requestId) ||
    snapshot.requests.some((entry) => entry.requestId === requestId)
  )
    return {}
  const pending = pendingInput(id)
  if (!pending || pending.requestId !== requestId)
    return { pendingRequestId: undefined }
  if (pending.text === undefined) removeClientState(pendingKey(id))
  const recovered =
    pending.text !== undefined &&
    !hasInputDraft(state.draft) &&
    !state.draft.references?.length
      ? { draft: pending.content ?? textInputDraft(pending.text) }
      : {}
  return { pendingRequestId: undefined, ...recovered }
}

export type EngineStartingSubmission = Readonly<{
  engineId: string
  content: InputContent
  startedAt: string
}>

type EngineState = {
  engines: readonly EngineDescriptor[]
  sessions: readonly EngineSessionSummary[]
  engineId?: string | undefined
  draftProjectId?: string | undefined
  draftCwd?: string | undefined
  sessionId?: string | undefined
  threadId?: string | undefined
  sessionThreadIds: Record<string, string>
  composerFocusRevision: number
  view?: ReturnType<typeof projectEngineSession> | undefined
  snapshot?: EngineSessionSnapshot | undefined
  startingSubmission?: EngineStartingSubmission | undefined
  recoveries: readonly EngineFirstInput[]
  retry?:
    | Readonly<{
        input: EngineFirstInput
        scope: string
        draft: InputDraft | undefined
        excerpts: InputContent["references"]
      }>
    | undefined
  pendingRequestId?: string | undefined
  draft: InputContent
  drafts: Record<string, InputContent>
  enginePreferences: Record<string, readonly EngineConfigChoice[]>
  draftOverrides: Record<string, readonly EngineConfigChoice[]>
  catalogRefreshing: ReadonlySet<string>
  error?: string | undefined
  loading: boolean
  sending: boolean
  stopping: boolean
  stoppingTurnId?: string | undefined
}
export const initialEngineState: EngineState = {
  engines: [],
  sessions: [],
  draft: textInputDraft(""),
  drafts: {},
  recoveries: [],
  enginePreferences: {},
  draftOverrides: {},
  catalogRefreshing: new Set(),
  sessionThreadIds: {},
  composerFocusRevision: 0,
  loading: false,
  sending: false,
  stopping: false,
}
export const useEngineStore = create<EngineState>(() => initialEngineState)
const client = () => getAppRpcClient(useSessionStore.getState().apiBase)
let revision = 0
let catalogRevision = 0
let stream: EngineSessionStream | undefined
let streamApiBase: string | undefined

// Mirror native BackgroundSessionStreams retention bounds: keep up to 10 idle
// ACP session streams warm for 3 hours and keep active turns subscribed until
// completion so switching back renders immediately and catches up incrementally.
const maxIdleEngineStreams = 10
const idleEngineStreamLifetimeMs = 3 * 60 * 60 * 1000

const parkedEngineStreams = new Map<
  string,
  {
    stream: EngineSessionStream
    apiBase: string
    sessionId: string
    idleSince: number | undefined
  }
>()
let parkedEngineStreamTimer: ReturnType<typeof setTimeout> | undefined

function engineStreamKey(apiBase: string, sessionId: string) {
  return `${apiBase}:${sessionId}`
}

function expireParkedEngineStreams() {
  clearTimeout(parkedEngineStreamTimer)
  parkedEngineStreamTimer = undefined
  const now = Date.now()
  const idle = [...parkedEngineStreams]
    .flatMap(([key, entry]) =>
      entry.idleSince === undefined ? [] : [{ key, since: entry.idleSince }],
    )
    .sort((left, right) => left.since - right.since)
  const overage = Math.max(0, idle.length - maxIdleEngineStreams)
  for (const [index, { key, since }] of idle.entries()) {
    const remaining = since + idleEngineStreamLifetimeMs - now
    if (index >= overage && remaining > 0) {
      parkedEngineStreamTimer = setTimeout(
        () => expireParkedEngineStreams(),
        remaining,
      )
      break
    }
    const entry = parkedEngineStreams.get(key)
    parkedEngineStreams.delete(key)
    entry?.stream.close()
  }
}

function updateParkedEngineActivity(key: string, active: boolean) {
  const entry = parkedEngineStreams.get(key)
  if (entry === undefined || active === (entry.idleSince === undefined)) return
  entry.idleSince = active ? undefined : Date.now()
  parkedEngineStreams.delete(key)
  parkedEngineStreams.set(key, entry)
  expireParkedEngineStreams()
}

function parkActiveEngineStream() {
  if (!stream || !streamApiBase) return
  const active = stream
  const apiBase = streamApiBase
  stream = undefined
  streamApiBase = undefined
  const cached = active.current()
  if (!cached || !active.subscribed()) {
    active.close()
    return
  }
  const key = engineStreamKey(apiBase, active.id)
  const existing = parkedEngineStreams.get(key)
  if (existing && existing.stream !== active) existing.stream.close()
  active.setListeners(
    (_snapshot, view) =>
      updateParkedEngineActivity(key, view.activeTurnId !== undefined),
    () => {},
  )
  parkedEngineStreams.set(key, {
    stream: active,
    apiBase,
    sessionId: active.id,
    idleSince: cached.view.activeTurnId === undefined ? Date.now() : undefined,
  })
  expireParkedEngineStreams()
}

function takeParkedEngineStream(apiBase: string, sessionId: string) {
  const key = engineStreamKey(apiBase, sessionId)
  const entry = parkedEngineStreams.get(key)
  if (!entry) return undefined
  parkedEngineStreams.delete(key)
  expireParkedEngineStreams()
  return entry.stream
}

function dropParkedEngineStream(apiBase: string, sessionId: string) {
  const key = engineStreamKey(apiBase, sessionId)
  const entry = parkedEngineStreams.get(key)
  if (!entry) return
  parkedEngineStreams.delete(key)
  entry.stream.close()
  expireParkedEngineStreams()
}

export function clearParkedEngineStreams() {
  const entries = [...parkedEngineStreams.values()]
  parkedEngineStreams.clear()
  clearTimeout(parkedEngineStreamTimer)
  parkedEngineStreamTimer = undefined
  for (const entry of entries) entry.stream.close()
}

function draftKey(
  engineId: string,
  sessionId?: string,
  projectId?: string,
  cwd?: string,
): string {
  return JSON.stringify(
    sessionId
      ? [engineId, sessionId]
      : [engineId, null, projectId ?? null, cwd ?? null],
  )
}

const ENGINE_PREFERENCES_KEY_PREFIX = '["enginePreferences.v1",'
const ENGINE_APPROVAL_MODE_KEY_PREFIX = '["engineApprovalMode.v1",'

function preferenceKey(engineId: string) {
  return JSON.stringify(["enginePreferences.v1", engineId])
}

// The client may answer approvals for this project. Never carry that decision
// to another project along with engine-wide preferences like model or effort.
function approvalModeKey(engineId: string, projectId: string | undefined) {
  if (!projectId) return undefined
  return JSON.stringify(["engineApprovalMode.v1", engineId, projectId])
}

export function enginePreferences(
  engine: EngineDescriptor,
  projectId: string | undefined,
  preferences: EngineState["enginePreferences"],
) {
  const shared = preferences[preferenceKey(engine.id)] ?? []
  if (!engine.clientPermissionModes) return shared
  const mode = antigravityPermissionControl(engine.catalog?.controls ?? [])
  const key = approvalModeKey(engine.id, projectId)
  const approval = key ? preferences[key] : undefined
  return [
    ...shared.filter(({ configId }) => configId !== "mode"),
    ...(approval ?? []).filter(
      ({ configId, value }) =>
        configId === mode?.id &&
        mode.options.some((option) => option.value === value),
    ),
  ]
}

// Creation may skip an unavailable model or effort preference. A remembered
// approval mode must be applied before the first prompt can run.
export function engineCreationChoices(
  engine: EngineDescriptor | undefined,
  choices: readonly EngineConfigChoice[],
) {
  if (!engine?.clientPermissionModes) return choices
  return choices.map((choice) =>
    choice.configId === "mode" ? { ...choice, explicit: true } : choice,
  )
}

// A draft edit or a newer configuration request supersedes an in-flight
// permission change for the same project, regardless of response order.
const pendingModeChanges = new Map<string, symbol>()

function storeEngineChoices(
  key: string,
  choices: readonly EngineConfigChoice[],
) {
  const preferences = choices.map(({ configId, value }) => ({
    configId,
    value,
    explicit: false,
  }))
  setClientState(key, JSON.stringify(preferences))
  pendingModeChanges.delete(key)
  useEngineStore.setState((state) => ({
    enginePreferences: { ...state.enginePreferences, [key]: preferences },
  }))
}

export function rememberDraftEnginePreferences(
  engine: EngineDescriptor,
  projectId: string | undefined,
  choices: readonly EngineConfigChoice[],
  change: EngineConfigChoice,
) {
  if (engine.clientPermissionModes && change.configId === "mode") {
    const key = approvalModeKey(engine.id, projectId)
    if (key) storeEngineChoices(key, [change])
    return
  }
  storeEngineChoices(
    preferenceKey(engine.id),
    choices.filter(
      ({ configId, value }) =>
        value !== clientBypassMode &&
        !(engine.clientPermissionModes && configId === "mode"),
    ),
  )
}

function readEngineChoices(key: string) {
  let preferences: EngineConfigChoice[] = []
  try {
    const stored: unknown = JSON.parse(getClientState(key) ?? "[]")
    if (Array.isArray(stored))
      preferences = stored.flatMap((choice) =>
        typeof choice?.configId === "string" && typeof choice.value === "string"
          ? [
              {
                configId: choice.configId,
                value: choice.value,
                explicit: false,
              },
            ]
          : [],
      )
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  return preferences
}

function readStoredEngineChoices(key: string): EngineConfigChoice[] {
  const choices = readEngineChoices(key)
  return key.startsWith(ENGINE_PREFERENCES_KEY_PREFIX)
    ? choices.filter(({ value }) => value !== clientBypassMode)
    : choices
}

function readAllStoredEnginePreferences(): EngineState["enginePreferences"] {
  const next: Record<string, readonly EngineConfigChoice[]> = {}
  for (const prefix of [
    ENGINE_PREFERENCES_KEY_PREFIX,
    ENGINE_APPROVAL_MODE_KEY_PREFIX,
  ]) {
    for (const suffix of Object.keys(listClientStateByPrefix(prefix))) {
      const key = prefix + suffix
      next[key] = readStoredEngineChoices(key)
    }
  }
  return next
}

export function loadEnginePreferences(
  engineId: string,
  projectId: string | undefined,
) {
  const key = preferenceKey(engineId)
  const approval = approvalModeKey(engineId, projectId)
  const current = useEngineStore.getState().enginePreferences
  const shared = readStoredEngineChoices(key)
  const approvalChoices = approval
    ? readStoredEngineChoices(approval)
    : undefined
  useEngineStore.setState({
    enginePreferences: {
      ...current,
      [key]: shared,
      ...(approval && approvalChoices ? { [approval]: approvalChoices } : {}),
    },
  })
}

export function forgetRejectedEnginePreference(
  engineId: string,
  projectId: string | undefined,
  error: unknown,
) {
  const current = useEngineStore.getState().enginePreferences
  for (const key of [
    preferenceKey(engineId),
    approvalModeKey(engineId, projectId),
  ]) {
    if (!key) continue
    const choices = current[key]
    if (!choices) continue
    const remaining = removeRejectedDraftChoice(choices, error)
    if (remaining.length !== choices.length) storeEngineChoices(key, remaining)
  }
}

export function mergeEngineChoices(
  defaults: readonly EngineConfigChoice[],
  overrides: readonly EngineConfigChoice[],
) {
  return [
    ...new Map(
      [...defaults, ...overrides].map((choice) => [choice.configId, choice]),
    ).values(),
  ]
}

export function editDraftEngineChoices(
  catalog: Pick<EngineCatalog, "controls" | "modelOptions"> | undefined,
  choices: readonly EngineConfigChoice[],
  change: EngineConfigChoice,
) {
  const next = mergeEngineChoices(choices, [change])
  if (
    !catalog?.controls.some(
      (control) => control.id === change.configId && isAcpModelControl(control),
    )
  )
    return next
  const controls = resolveDraftControls(catalog, next)
  return next.filter(({ configId, value }) =>
    controls.some(
      (control) =>
        control.id === configId &&
        control.options.some((option) => option.value === value),
    ),
  )
}

export function currentDraftEngineChoices(state: EngineState) {
  if (!state.engineId || state.sessionId) return []
  const descriptor = state.engines.find(
    (engine) => engine.id === state.engineId,
  )
  return mergeEngineChoices(
    descriptor
      ? enginePreferences(
          descriptor,
          state.draftProjectId,
          state.enginePreferences,
        )
      : [],
    state.draftOverrides[
      draftKey(state.engineId, undefined, state.draftProjectId, state.draftCwd)
    ] ?? [],
  )
}

export function selectExternalModel(state: EngineState): string | undefined {
  if (state.engineId === undefined) return undefined
  const matchingSnapshot =
    state.snapshot &&
    (state.sessionId === undefined ||
      state.snapshot.session.id === state.sessionId)
      ? state.snapshot
      : undefined
  if (matchingSnapshot) {
    const modelControl = state.view?.chrome.controls.find(isAcpModelControl)
    if (modelControl?.value) return modelControl.value
    if (matchingSnapshot.session.selectedModel)
      return matchingSnapshot.session.selectedModel
  }
  if (state.sessionId !== undefined) {
    return state.sessions.find((session) => session.id === state.sessionId)
      ?.selectedModel
  }
  const engine = state.engines.find((entry) => entry.id === state.engineId)
  const draftControl = engine?.catalog
    ? resolveDraftControls(
        engine.catalog,
        currentDraftEngineChoices(state),
      ).find(isAcpModelControl)
    : undefined
  return draftControl?.value
}

export function isRejectedDraftConfig(error: unknown) {
  return (
    error instanceof ApiRequestError &&
    error.code === ApiErrorCode.EngineConfigUnavailable
  )
}

export function removeRejectedDraftChoice(
  choices: readonly EngineConfigChoice[],
  error: unknown,
) {
  if (!(error instanceof ApiRequestError) || !isJsonObject(error.data))
    return choices
  const rejected = error.data
  return choices.filter(
    ({ configId, value }) =>
      configId !== rejected.configId || value !== rejected.value,
  )
}

export async function reloadEngineDescriptors() {
  const { engines } = await client().request("engine/list", {})
  useEngineStore.setState({ engines })
}

function sameEngineDraft(left: InputContent, right: InputContent): boolean {
  return (
    sameInputDraft(left, right) &&
    JSON.stringify(left.references ?? []) ===
      JSON.stringify(right.references ?? [])
  )
}

function readNewSessionDraft(): InputContent {
  const session = useSessionStore.getState()
  const promptDraft =
    session.selection.sessionId === undefined
      ? session.promptDraft
      : session.newSessionPrompt
  const promptExcerpts =
    session.selection.sessionId === undefined
      ? session.promptExcerpts
      : session.newSessionExcerpts
  return inputContent(
    promptDraft ?? textInputDraft(""),
    promptExcerpts.length ? promptExcerpts : undefined,
  )
}

function setNewSessionDraft(draft: InputContent): void {
  const { references, ...body } = draft
  const nextPrompt = hasInputDraft(body) ? body : undefined
  const nextExcerpts = references?.length ? [...references] : []
  useSessionStore.setState((current) => ({
    newSessionPrompt: nextPrompt,
    newSessionExcerpts: nextExcerpts,
    ...(current.selection.sessionId === undefined
      ? {
          promptDraft: nextPrompt,
          promptExcerpts: nextExcerpts,
        }
      : {}),
  }))
}

function currentFirstInputScope(state: EngineState) {
  if (!state.engineId || state.sessionId !== undefined) return
  return firstInputScope(
    useSessionStore.getState().apiBase,
    state.engineId,
    state.draftProjectId,
    state.draftCwd,
  )
}

function bindRecoveredInput(scope: string, input: EngineFirstInput) {
  const { promptDraft, promptExcerpts } = useSessionStore.getState()
  useEngineStore.setState((state) => ({
    retry: { scope, input, draft: promptDraft, excerpts: promptExcerpts },
    composerFocusRevision: state.composerFocusRevision + 1,
  }))
}

function activeRetry(state: EngineState) {
  const retry = state.retry
  if (!retry || retry.scope !== currentFirstInputScope(state)) return
  const { promptDraft, promptExcerpts } = useSessionStore.getState()
  // Re-editing to identical text still starts a distinct submission.
  if (retry.draft === promptDraft && retry.excerpts === promptExcerpts)
    return retry.input
}

export function restoreFirstInput(input: EngineFirstInput) {
  const state = useEngineStore.getState()
  const scope = currentFirstInputScope(state)
  if (!scope || state.sending || !state.recoveries.includes(input)) return
  const draft = readNewSessionDraft()
  if (hasInputDraft(draft) || draft.references?.length) return
  setNewSessionDraft(input.content)
  bindRecoveredInput(scope, input)
}

export function discardFirstInput(input: EngineFirstInput) {
  const state = useEngineStore.getState()
  const scope = currentFirstInputScope(state)
  if (!scope || !state.recoveries.includes(input)) return
  forgetFirstInput(scope, input.createId)
  useEngineStore.setState({
    recoveries: state.recoveries.filter((entry) => entry !== input),
    ...(state.retry?.input.createId === input.createId
      ? { retry: undefined }
      : {}),
  })
}

export function clearEngineSelection(
  options?: Readonly<{ retainStream?: boolean }>,
) {
  const state = useEngineStore.getState()
  const drafts = { ...state.drafts }
  const draftOverrides = { ...state.draftOverrides }
  if (state.engineId) {
    const key = draftKey(
      state.engineId,
      state.sessionId,
      state.draftProjectId,
      state.draftCwd,
    )
    if (state.sessionId !== undefined) {
      if (hasInputDraft(state.draft) || state.draft.references?.length)
        drafts[key] = state.draft
      else delete drafts[key]
    }
    // Returning to a parked draft must use the latest project permission,
    // or no saved permission at all if the draft has no project.
    if (
      !state.sessionId &&
      draftOverrides[key] &&
      state.engines.find((entry) => entry.id === state.engineId)
        ?.clientPermissionModes
    )
      draftOverrides[key] = draftOverrides[key].filter(
        ({ configId }) => configId !== "mode",
      )
  }
  revision += 1
  activeSendSequence = undefined
  if (options?.retainStream === false) {
    stream?.close()
    stream = undefined
    streamApiBase = undefined
    clearParkedEngineStreams()
  } else {
    parkActiveEngineStream()
  }
  if (readActiveSessionRecord()?.kind === "engine") {
    writeActiveSessionRecord(undefined)
  }
  useEngineStore.setState({
    engineId: undefined,
    draftProjectId: undefined,
    draftCwd: undefined,
    sessionId: undefined,
    threadId: undefined,
    snapshot: undefined,
    startingSubmission: undefined,
    recoveries: [],
    retry: undefined,
    view: undefined,
    pendingRequestId: undefined,
    draft: textInputDraft(""),
    drafts,
    draftOverrides,
    error: undefined,
    loading: false,
    sending: false,
    stopping: false,
    stoppingTurnId: undefined,
  })
}
function preferredEngineKey(projectId: string | undefined): string {
  return JSON.stringify(["newSessionEngine", projectId ?? null])
}
export function chooseNewEngine(
  requestedId: string,
  project: { projectId: string | undefined } = {
    projectId: useSidebarStore.getState().currentProject,
  },
) {
  const engineId =
    useEngineStore
      .getState()
      .engines.find((engine) => engine.id === requestedId)?.preferredEngineId ??
    requestedId
  clearEngineSelection()
  useSessionStore.getState().clearSessionSelection(project)
  const { projectId } = project
  if (!engineId || engineId === "yakitori") {
    setClientState(preferredEngineKey(projectId), "yakitori")
    useSessionStore.setState((state) => ({
      composerFocusRevision: state.composerFocusRevision + 1,
    }))
    return
  }
  setClientState(preferredEngineKey(projectId), engineId)
  const cwd = useSidebarStore
    .getState()
    .projects.find((entry) => entry.id === projectId)?.roots[0]
  useEngineStore.setState((state) => ({
    engineId,
    threadId: useSessionStore.getState().newSessionThreadId,
    composerFocusRevision: state.composerFocusRevision + 1,
    draftProjectId: projectId,
    draftCwd: cwd,
    recoveries: recoverableFirstInputs(
      firstInputScope(
        useSessionStore.getState().apiBase,
        engineId,
        projectId,
        cwd,
      ),
    ),
  }))
  loadEnginePreferences(engineId, projectId)
  void refreshDraftEngineCatalog(engineId)
}

export async function refreshDraftEngineCatalog(
  engineId: string,
  force = false,
): Promise<void> {
  const state = useEngineStore.getState()
  const engine = state.engines.find((entry) => entry.id === engineId)
  if (!engine?.available || state.catalogRefreshing.has(engineId)) return
  const catalog = engine.catalog
  if (
    !force &&
    catalog &&
    (engine.googleSignIn
      ? catalog.controls.length > 0 ||
        catalog.commands.length > 0 ||
        catalog.status === "ready"
      : catalog.status === "ready" &&
        Date.now() - catalog.updatedAt < catalogRefreshIntervalMs)
  )
    return
  const captured = revision
  const apiBase = useSessionStore.getState().apiBase
  const rpc = client()
  useEngineStore.setState({
    catalogRefreshing: new Set([...state.catalogRefreshing, engineId]),
  })
  try {
    const descriptor = await rpc.request("engine/refreshCatalog", {
      engineId,
      ...(force ? { force } : {}),
    })
    if (
      apiBase === useSessionStore.getState().apiBase &&
      descriptor?.id === engineId
    )
      useEngineStore.setState((state) => ({
        engines: state.engines.map((engine) =>
          engine.id === engineId &&
          engine.available &&
          (descriptor.catalog?.updatedAt ?? 0) >=
            (engine.catalog?.updatedAt ?? 0)
            ? descriptor
            : engine,
        ),
      }))
  } catch (error) {
    if (force) throw error
    if (
      revision === captured &&
      useEngineStore.getState().engineId === engineId
    )
      useEngineStore.setState({ error: String(error) })
  } finally {
    useEngineStore.setState((state) => {
      const refreshing = new Set(state.catalogRefreshing)
      refreshing.delete(engineId)
      return { catalogRefreshing: refreshing }
    })
  }
}

export function startNewEngineSession(
  project: { projectId: string | undefined } = {
    projectId: useSidebarStore.getState().currentProject,
  },
  engineId?: string,
): void {
  const state = useEngineStore.getState()
  // The unedited failed submission remains available via Restore draft.
  // Never clear follow-up typing or a draft carried through the engine picker.
  if (activeRetry(state)) setNewSessionDraft(textInputDraft(""))
  const id =
    engineId ??
    getClientState(preferredEngineKey(project.projectId)) ??
    (project.projectId === useSidebarStore.getState().currentProject
      ? state.engineId
      : undefined)
  const engines = state.engines
  if (
    id &&
    id !== "yakitori" &&
    engines.some((engine) => engine.id === id && engine.available)
  ) {
    chooseNewEngine(id, project)
    return
  }
  clearEngineSelection()
  if (engineId === "yakitori")
    setClientState(preferredEngineKey(project.projectId), engineId)
  useSessionStore.getState().setNewSessionProject(project.projectId)
  useSessionStore.getState().startNewSession(project.projectId)
}

export async function selectEngineSession(
  session: Pick<EngineSessionSummary, "id" | "engineId" | "projectId">,
) {
  const sidebar = useSidebarStore.getState()
  const row = sidebar.sessionsById.get(session.id)
  if (row) sidebar.revealSession(row)
  const reselecting = useEngineStore.getState().sessionId === session.id
  if (reselecting) {
    stream?.close()
    stream = undefined
    streamApiBase = undefined
  }
  clearEngineSelection()
  useSessionStore
    .getState()
    .clearSessionSelection({ projectId: session.projectId })
  const apiBase = useSessionStore.getState().apiBase
  const parked = reselecting
    ? undefined
    : takeParkedEngineStream(apiBase, session.id)
  const cached = parked?.current()
  if (parked && cached) {
    stream = parked
    streamApiBase = apiBase
  } else {
    parked?.close()
  }
  useEngineStore.setState((state) => ({
    engineId: session.engineId,
    sessionId: session.id,
    threadId: state.sessionThreadIds[session.id] ?? session.id,
    composerFocusRevision: state.composerFocusRevision + 1,
    pendingRequestId: pendingInput(session.id)?.requestId,
    loading: cached === undefined,
    ...(cached ? { snapshot: cached.snapshot, view: cached.view } : {}),
    draft:
      state.drafts[draftKey(session.engineId, session.id)] ??
      textInputDraft(""),
  }))
  writeActiveSessionRecord({ kind: "engine", sessionId: session.id })
  await refreshEngineSelection()
}

export function forgetEngineSession(
  session: Pick<EngineSessionSummary, "id" | "engineId">,
) {
  const apiBase = useSessionStore.getState().apiBase
  if (useEngineStore.getState().sessionId === session.id) {
    stream?.close()
    stream = undefined
    streamApiBase = undefined
    clearEngineSelection()
  }
  dropParkedEngineStream(apiBase, session.id)
  removeClientState(pendingKey(session.id))
  useEngineStore.setState((state) => {
    const drafts = { ...state.drafts }
    const sessionThreadIds = { ...state.sessionThreadIds }
    const threadId = sessionThreadIds[session.id] ?? session.id
    delete drafts[draftKey(session.engineId, session.id)]
    delete sessionThreadIds[session.id]
    removeConversationScopes(apiBase, threadId)
    return {
      drafts,
      sessionThreadIds,
      sessions: state.sessions.filter((entry) => entry.id !== session.id),
    }
  })
  useWorkspaceStore.getState().removeSession(session.id)
}

export function hasEngineSessionDraft(engineId: string, sessionId: string) {
  const state = useEngineStore.getState()
  const draft =
    state.sessionId === sessionId
      ? state.draft
      : state.drafts[draftKey(engineId, sessionId)]
  return Boolean(draft && (hasInputDraft(draft) || draft.references?.length))
}

export async function deleteEngineSession(
  session: Pick<EngineSessionSummary, "id" | "engineId">,
  scope?: DeleteScope,
) {
  await useSidebarStore.getState().runSessionDelete(session.id, async () => {
    await client().request("engineSession/delete", {
      sessionId: session.id,
      ...(scope && { scope }),
    })
    forgetEngineSession(session)
  })
}

async function refreshEngineSelection(
  reconnect = false,
  initialSnapshot?: EngineSessionSnapshot,
) {
  const id = useEngineStore.getState().sessionId
  if (!id) return
  const apiBase = useSessionStore.getState().apiBase
  const captured = revision
  const onRender = (
    snapshot: EngineSessionSnapshot,
    view: EngineSessionView,
  ) => {
    if (revision !== captured || useEngineStore.getState().sessionId !== id)
      return
    useEngineStore.setState((current) => {
      const receipt = snapshot.requests.find(
        (request) => request.requestId === current.pendingRequestId,
      )
      const resolved =
        receipt !== undefined && !engineInputAwaitingAcknowledgement(receipt)
      if (resolved && pendingInput(id)?.requestId === current.pendingRequestId)
        removeClientState(pendingKey(id))
      const stopping =
        current.stopping && current.stoppingTurnId === view.activeTurnId
      // A read can confirm admission even when the send response was
      // lost while this session's draft was parked by navigation.
      const accepted = resolved && receipt.status !== "rejected"
      const sending = receipt && sendingRequests.get(receipt.requestId)
      if (accepted && sending) sending.confirmed = true
      // Once the stream confirms receipt and clears the draft, allow an
      // immediate follow-up submit even before the send HTTP response settles.
      const releaseSending =
        accepted &&
        sending !== undefined &&
        activeSendSequence === sending.sequence
      if (releaseSending) activeSendSequence = undefined
      return {
        snapshot,
        view,
        loading: false,
        error: undefined,
        ...(releaseSending ? { sending: false } : {}),
        startingSubmission:
          view.executionView.entries.length > 0 ||
          view.activeTurnId !== undefined
            ? undefined
            : current.startingSubmission,
        pendingRequestId: resolved ? undefined : current.pendingRequestId,
        draft:
          accepted &&
          !sending?.first &&
          (receipt.input.content === undefined
            ? !current.draft.attachments.length &&
              !current.draft.references?.length &&
              current.draft.text.trim() === receipt.input.text
            : sameEngineDraft(current.draft, receipt.input.content))
            ? textInputDraft("")
            : current.draft,
        stopping,
        stoppingTurnId: stopping ? current.stoppingTurnId : undefined,
        ...resolveMissingReceipt(current, snapshot),
      }
    })
  }
  const onFail = (error: unknown) => {
    if (revision === captured)
      useEngineStore.setState({
        error: String(error),
        loading: false,
        startingSubmission: undefined,
      })
  }
  if (!stream || stream.id !== id || streamApiBase !== apiBase) {
    parkActiveEngineStream()
    const parked = initialSnapshot
      ? undefined
      : takeParkedEngineStream(apiBase, id)
    if (parked) {
      stream = parked
      streamApiBase = apiBase
      stream.setListeners(onRender, onFail)
      const cached = parked.current()
      if (cached) onRender(cached.snapshot, cached.view)
    } else {
      dropParkedEngineStream(apiBase, id)
      stream = openEngineSessionStream(
        client(),
        id,
        onRender,
        onFail,
        initialSnapshot,
      )
      streamApiBase = apiBase
    }
  } else {
    stream.setListeners(onRender, onFail)
  }
  await stream.refresh(reconnect)
  useEngineStore.setState((current) =>
    current.sessionId === id && current.snapshot
      ? resolveMissingReceipt(current, current.snapshot)
      : {},
  )
}

export async function initializeEngineSessions(
  startupSession?: Pick<EngineSessionSummary, "id">,
) {
  const rpc = client()
  const startupRevision = revision
  let fallbackId = startupSession?.id
  const remembered = readActiveSessionRecord()
  let restore: string | null =
    remembered?.kind === "engine" ? remembered.sessionId : null
  const refreshCatalog = async () => {
    const read = ++catalogRevision
    const priorSelection = useEngineStore.getState()
    try {
      const [{ engines }, { sessions }] = await Promise.all([
        rpc.request("engine/list", {}),
        rpc.request("engineSession/list", {}),
      ])
      if (read !== catalogRevision) return
      const selection = useEngineStore.getState()
      if (
        selection.sessionId === undefined &&
        selection.engineId &&
        !engines.some(
          (engine) => engine.id === selection.engineId && engine.available,
        )
      )
        clearEngineSelection()
      const merged = new Map(sessions.map((session) => [session.id, session]))
      const prior = new Map(
        priorSelection.sessions.map((session) => [session.id, session]),
      )
      for (const recent of selection.sessions) {
        const listed = merged.get(recent.id)
        if (listed) {
          if ((recent.revision ?? 0) > (listed.revision ?? 0))
            merged.set(recent.id, recent)
        } else if (prior.get(recent.id) !== recent) {
          // Creation or a summary push raced the catalog read.
          merged.set(recent.id, recent)
        } else forgetEngineSession(recent)
      }
      const current = useEngineStore.getState()
      if (
        current.sessionId &&
        current.engineId &&
        current.sessionId === priorSelection.sessionId &&
        !merged.has(current.sessionId)
      )
        forgetEngineSession({
          id: current.sessionId,
          engineId: current.engineId,
        })
      useEngineStore.setState({ engines, sessions: [...merged.values()] })
      const preferred = engines.find(
        (engine) => engine.id === current.engineId,
      )?.preferredEngineId
      if (
        preferred &&
        !current.sessionId &&
        !current.sending &&
        !current.startingSubmission &&
        !current.retry
      )
        chooseNewEngine(preferred, { projectId: current.draftProjectId })
      const currentRemembered = readActiveSessionRecord()
      const currentRestore =
        currentRemembered?.kind === "engine"
          ? currentRemembered.sessionId
          : null
      if (startupRevision === revision && currentRestore === restore) {
        const session =
          (restore ? merged.get(restore) : undefined) ??
          (fallbackId ? merged.get(fallbackId) : undefined)
        if (session && session.id !== selection.sessionId)
          await selectEngineSession(session)
        else if (!session && restore !== null)
          writeActiveSessionRecord(undefined)
      }
      restore = null
      fallbackId = undefined
    } catch (cause) {
      if (read === catalogRevision)
        useEngineStore.setState({ error: String(cause) })
    }
  }
  rpc.subscribeToEngineSummaries((session) => {
    if (session.placement === "side") return
    useEngineStore.setState((state) => ({
      sessions: [
        session,
        ...state.sessions.filter((item) => item.id !== session.id),
      ],
    }))
  })
  rpc.subscribeToEngineSessionChanges((sessionId, listChanged) => {
    if (sessionId === undefined || listChanged) void refreshCatalog()
    if (
      sessionId === undefined ||
      sessionId === useEngineStore.getState().sessionId
    )
      void refreshEngineSelection(sessionId === undefined)
    if (sessionId === undefined) {
      for (const parked of parkedEngineStreams.values())
        void parked.stream.refresh(true)
    } else {
      const parked = parkedEngineStreams.get(
        engineStreamKey(useSessionStore.getState().apiBase, sessionId),
      )
      if (parked) void parked.stream.refresh(false)
    }
  })
  useSessionStore.subscribe((state, previous) => {
    if (
      state.sessionSelectionIntentRevision !==
      previous.sessionSelectionIntentRevision
    )
      clearEngineSelection()
  })
  await refreshCatalog()
}

// A retried create can return the session created before the connection
// dropped. Its receipt identifies the draft, not the latest permission choice.
export async function ensureDraftApprovalMode(
  rpc: AppRpcClient,
  created: EngineSessionSnapshot,
  choices: readonly EngineConfigChoice[] | undefined,
) {
  const { id, engineId, selectedPermissionMode } = created.session
  const engine = useEngineStore
    .getState()
    .engines.find((item) => item.id === engineId)
  if (!engine?.clientPermissionModes) return created
  const expected =
    choices?.find(({ configId }) => configId === "mode")?.value ??
    (selectedPermissionMode &&
      antigravityPermissionControl(engine.catalog?.controls ?? [])?.value)
  if (expected === selectedPermissionMode) return created
  if (
    expected &&
    !created.requests.length &&
    (await rpc.request("engineSession/configure", {
      sessionId: id,
      configId: "mode",
      value: expected,
    }))
  ) {
    const updated = await rpc.request("engineSession/read", { sessionId: id })
    if (updated.session.selectedPermissionMode === expected) return updated
  }
  throw new Error(
    translate(
      "Could not confirm the approval mode. Check it before sending again.",
    ),
  )
}

export async function sendEngineInput(
  text: string,
  content?: InputContent,
  mode?: "auto" | "queue",
) {
  const state = useEngineStore.getState()
  const view =
    state.snapshot === undefined
      ? undefined
      : (state.view ?? projectEngineSession(state.snapshot))
  if (
    !state.engineId ||
    state.sending ||
    state.pendingRequestId ||
    view?.awaitingAcknowledgement ||
    (!text.trim() &&
      !content?.attachments.length &&
      !content?.references?.length)
  )
    return
  const apiBase = useSessionStore.getState().apiBase
  const rpc = getAppRpcClient(apiBase)
  const sameApiBase = () => useSessionStore.getState().apiBase === apiBase
  const engineId = state.engineId
  const startedFromDraft = state.sessionId === undefined
  const submittedContent = content ?? textInputDraft(text)
  const newDraft = startedFromDraft ? readNewSessionDraft() : undefined
  const submittedDraft =
    startedFromDraft && newDraft
      ? hasInputDraft(newDraft) || newDraft.references?.length
        ? newDraft
        : submittedContent
      : state.draft
  const captured = revision
  const scope = currentFirstInputScope(state)
  const restored = activeRetry(state)
  const retryInput =
    restored && sameEngineDraft(restored.content, submittedContent)
      ? restored
      : undefined
  const firstInput = scope
    ? (retryInput ?? {
        createId: `request_${crypto.randomUUID()}`,
        inputId: `request_${crypto.randomUUID()}`,
        content: submittedContent,
        ...(mode === undefined ? {} : { mode }),
      })
    : undefined
  if (scope && firstInput) {
    try {
      beginFirstInput(scope, firstInput)
    } catch (error) {
      useEngineStore.setState({ error: String(error) })
      return
    }
  }
  const sendId = ++sendSequence
  activeSendSequence = sendId
  useEngineStore.setState({
    sending: true,
    error: undefined,
    retry: undefined,
    ...(startedFromDraft
      ? {
          startingSubmission: {
            engineId,
            content: submittedContent,
            startedAt: new Date().toISOString(),
          },
        }
      : {}),
  })
  if (startedFromDraft) {
    setNewSessionDraft(textInputDraft(""))
    // Reserve this workspace for the captured submission immediately. A
    // second welcome page must never inherit a still-pending thread.
    const nextThreadId = createDraftThreadId()
    useSessionStore.setState({
      newSessionThreadId: nextThreadId,
      threadId: nextThreadId,
    })
  }
  let sessionId = state.sessionId
  const sending = { confirmed: false, first: startedFromDraft, sequence: sendId }
  let newSubmission: { sessionId: string; requestId: string } | undefined
  try {
    if (firstInput) {
      const currentProject = state.draftProjectId
      const cwd = state.draftCwd
      const draftOverridesKey = draftKey(
        engineId,
        undefined,
        currentProject,
        cwd,
      )
      const capturedDraftOverrides = state.draftOverrides[draftOverridesKey]
      const config = engineCreationChoices(
        state.engines.find((entry) => entry.id === engineId),
        currentDraftEngineChoices(state),
      )
      const result = await rpc.request("engineSession/create", {
        engineId,
        requestId: firstInput.createId,
        ...(cwd === undefined ? {} : { cwd }),
        ...(currentProject === undefined ? {} : { projectId: currentProject }),
        ...(config.length ? { config } : {}),
      })
      const outstanding = sameApiBase()
        ? pendingInput(result.session.id)
        : undefined
      if (
        (outstanding && outstanding.requestId !== firstInput.inputId) ||
        result.requests.some(
          (request) => request.requestId !== firstInput.inputId,
        ) ||
        result.events.some(
          ({ event }) =>
            event.type === "input.submitted" &&
            event.requestId !== firstInput.inputId,
        )
      ) {
        throw new Error(
          translate(
            "This session already has messages. Start a new session to send this draft.",
          ),
        )
      }
      const created = await ensureDraftApprovalMode(rpc, result, config)
      const session = created.session
      sessionId = session.id
      if (sameApiBase()) {
        useSidebarStore.getState().applyEngineSummary(session)
        useEngineStore.setState((current) => {
          const draftOverrides =
            current.draftOverrides[draftOverridesKey] === capturedDraftOverrides
              ? Object.fromEntries(
                  Object.entries(current.draftOverrides).filter(
                    ([key]) => key !== draftOverridesKey,
                  ),
                )
              : current.draftOverrides
          return {
            sessionThreadIds: {
              ...current.sessionThreadIds,
              [session.id]: state.threadId ?? session.id,
            },
            sessions: [
              ...current.sessions.filter((entry) => entry.id !== session.id),
              session,
            ],
            draftOverrides,
          }
        })
      }
      if (revision === captured && sameApiBase()) {
        writeActiveSessionRecord({ kind: "engine", sessionId })
        const typedDuringStart = readNewSessionDraft()
        const hasTypedDuringStart =
          hasInputDraft(typedDuringStart) ||
          Boolean(typedDuringStart.references?.length)
        if (hasTypedDuringStart) setNewSessionDraft(textInputDraft(""))
        useEngineStore.setState((current) => {
          const draftOverrides = { ...current.draftOverrides }
          delete draftOverrides[draftOverridesKey]
          return {
            sessionId,
            snapshot: created,
            ...(hasTypedDuringStart ? { draft: typedDuringStart } : {}),
            draftOverrides,
            recoveries: [],
          }
        })
        void refreshEngineSelection(false, created)
      }
    }
    if (sessionId === undefined) throw new Error("Missing engine session")
    const activeSessionId = sessionId
    const pending =
      !firstInput && sameApiBase() ? pendingInput(activeSessionId) : undefined
    const retry =
      pending?.text === text &&
      JSON.stringify(pending.content) === JSON.stringify(content)
        ? pending
        : undefined
    const requestId =
      firstInput?.inputId ??
      retry?.requestId ??
      `request_${crypto.randomUUID()}`
    const sendMode = firstInput ? firstInput.mode : retry ? retry.mode : mode
    const creationRequestId = firstInput?.createId ?? retry?.creationRequestId
    const submission = {
      requestId,
      ...(creationRequestId === undefined ? {} : { creationRequestId }),
      text,
      ...(content === undefined ? {} : { content }),
      ...(sendMode === undefined ? {} : { mode: sendMode }),
    }
    if (sameApiBase())
      setClientState(pendingKey(activeSessionId), JSON.stringify(submission))
    if (scope && firstInput) forgetFirstInput(scope, firstInput.createId)
    if (!retry) newSubmission = { sessionId: activeSessionId, requestId }
    sendingRequests.set(requestId, sending)
    if (
      sameApiBase() &&
      useEngineStore.getState().sessionId === activeSessionId
    )
      useEngineStore.setState({ pendingRequestId: requestId })
    let result: EngineSendResult
    try {
      result = await submitEngineInput(rpc, {
        sessionId: activeSessionId,
        ...submission,
      })
      if (
        sameApiBase() &&
        pendingInput(activeSessionId)?.requestId === requestId
      )
        removeClientState(pendingKey(activeSessionId))
    } finally {
      sendingRequests.delete(requestId)
    }
    if (result.status === "rejected") {
      if (
        sameApiBase() &&
        useEngineStore.getState().sessionId === activeSessionId &&
        useEngineStore.getState().pendingRequestId === requestId
      )
        useEngineStore.setState({ pendingRequestId: undefined })
      throw new Error(result.reason)
    }
    if (!sameApiBase()) return
    // A successful send consumes only its snapshot, even after navigation.
    useEngineStore.setState((current) => {
      const drafts = { ...current.drafts }
      const key = draftKey(engineId, activeSessionId)
      const parked = drafts[key]
      if (
        parked &&
        getClientState(pendingKey(activeSessionId)) === undefined &&
        sameEngineDraft(parked, state.draft)
      )
        delete drafts[key]
      return {
        drafts,
        ...(!sending.confirmed &&
        current.sessionId === activeSessionId &&
        (current.pendingRequestId === undefined ||
          current.pendingRequestId === requestId)
          ? {
              pendingRequestId: undefined,
              draft:
                !startedFromDraft && sameEngineDraft(current.draft, state.draft)
                  ? textInputDraft("")
                  : current.draft,
            }
          : {}),
      }
    })
    if (useEngineStore.getState().sessionId === activeSessionId)
      void refreshEngineSelection()
  } catch (error) {
    // A durable receipt can arrive before a late transport failure, even
    // while the session is selected and then parked again.
    if (sending.confirmed) return
    const restoreFailedDraft = (current: EngineState) => {
      if (!startedFromDraft) return {}
      if (current.sessionId === undefined) {
        const existing = readNewSessionDraft()
        if (!hasInputDraft(existing) && !existing.references?.length) {
          setNewSessionDraft(submittedDraft)
          if (scope && firstInput) {
            if (isRejectedDraftConfig(error))
              forgetFirstInput(scope, firstInput.createId)
            else bindRecoveredInput(scope, firstInput)
          }
        }
        return {}
      }
      return !hasInputDraft(current.draft) && !current.draft.references?.length
        ? { draft: submittedDraft }
        : {}
    }
    const parkFailedDraft = () => {
      if (!startedFromDraft || sessionId === undefined) return
      const key = draftKey(engineId, sessionId)
      useEngineStore.setState((current) => {
        const existing = current.drafts[key]
        if (
          existing &&
          (hasInputDraft(existing) || Boolean(existing.references?.length))
        )
          return {}
        return {
          drafts: {
            ...current.drafts,
            [key]: submittedDraft,
          },
        }
      })
    }
    const isForeground =
      sameApiBase() &&
      (revision === captured ||
        (sessionId !== undefined &&
          useEngineStore.getState().sessionId === sessionId))
    if (error instanceof ApiRequestError && error.overloaded) {
      // Only this attempt was refused. A prior lost send still needs its ID.
      if (
        sameApiBase() &&
        newSubmission &&
        pendingInput(newSubmission.sessionId)?.requestId ===
          newSubmission.requestId
      )
        removeClientState(pendingKey(newSubmission.sessionId))
      const busyMessage = translate(
        "The server is busy. Try again in a moment.",
      )
      if (isForeground) {
        const current = useEngineStore.getState()
        useEngineStore.setState({
          pendingRequestId: undefined,
          startingSubmission: undefined,
          ...restoreFailedDraft(current),
          error: busyMessage,
        })
      } else if (sameApiBase()) {
        parkFailedDraft()
        useNoticeStore.getState().push({
          message: busyMessage,
          tone: "error",
          key: `engine-send:${sessionId ?? engineId}`,
        })
      }
      return
    }
    if (firstInput && isRejectedDraftConfig(error)) {
      if (sameApiBase()) {
        const key = draftKey(
          engineId,
          undefined,
          state.draftProjectId,
          state.draftCwd,
        )
        useEngineStore.setState((current) => ({
          draftOverrides: {
            ...current.draftOverrides,
            [key]: removeRejectedDraftChoice(
              current.draftOverrides[key] ?? [],
              error,
            ),
          },
        }))
        forgetRejectedEnginePreference(engineId, state.draftProjectId, error)
        void reloadEngineDescriptors().catch(console.error)
      }
    }
    const message = `${String(error)} Input was not automatically retried.`
    if (isForeground) {
      const current = useEngineStore.getState()
      useEngineStore.setState({
        startingSubmission: undefined,
        ...restoreFailedDraft(current),
        error: message,
      })
      await refreshEngineSelection()
    } else if (sameApiBase()) {
      if (sessionId !== undefined) {
        // Uncertain delivery invalidates any parked stream so returning runs an
        // authoritative read to reconcile whether the server admitted the input.
        dropParkedEngineStream(useSessionStore.getState().apiBase, sessionId)
        if (getClientState(pendingKey(sessionId)) === undefined)
          parkFailedDraft()
      }
      useNoticeStore.getState().push({
        message,
        tone: "error",
        key: `engine-send:${sessionId ?? engineId}`,
      })
    }
  } finally {
    if (scope && firstInput) {
      finishFirstInput(firstInput.createId)
      if (currentFirstInputScope(useEngineStore.getState()) === scope)
        useEngineStore.setState({ recoveries: recoverableFirstInputs(scope) })
    }
    if (activeSendSequence === sendId) {
      activeSendSequence = undefined
      if (revision === captured) useEngineStore.setState({ sending: false })
    }
  }
}

export async function cancelEngineTurn(turnId: string) {
  const state = useEngineStore.getState()
  const sessionId = state.sessionId
  if (
    !sessionId ||
    state.stopping ||
    !state.snapshot ||
    (state.view ?? projectEngineSession(state.snapshot)).activeTurnId !== turnId
  )
    return
  const captured = revision
  useEngineStore.setState({
    stopping: true,
    stoppingTurnId: turnId,
    error: undefined,
  })
  try {
    await cancelConversationTurn(client(), "engine", sessionId, turnId)
    if (revision === captured) await refreshEngineSelection()
  } catch (error) {
    if (
      revision === captured &&
      useEngineStore.getState().stoppingTurnId === turnId
    )
      useEngineStore.setState({
        error: String(error),
        stopping: false,
        stoppingTurnId: undefined,
      })
  }
}
export async function answerEnginePermission(
  turnId: string,
  requestId: string,
  optionId: string,
) {
  const sessionId = useEngineStore.getState().sessionId
  if (!sessionId) return
  const captured = revision
  useEngineStore.setState({ error: undefined })
  try {
    await respondToEnginePermission(client(), {
      sessionId,
      turnId,
      requestId,
      optionId,
    })
    await refreshEngineSelection()
  } catch (error) {
    if (revision === captured) useEngineStore.setState({ error: String(error) })
  }
}

export async function acknowledgeEngineRequest(
  requestId: string,
): Promise<boolean> {
  const sessionId = useEngineStore.getState().sessionId
  if (!sessionId) return false
  const captured = revision
  useEngineStore.setState({ error: undefined })
  try {
    const acknowledged = await client().request(
      "engineSession/acknowledgeRequest",
      { sessionId, requestId },
    )
    if (pendingInput(sessionId)?.requestId === requestId)
      removeClientState(pendingKey(sessionId))
    if (revision === captured) {
      useEngineStore.setState((current) => {
        if (current.sessionId !== sessionId) return {}
        const pendingRequestId =
          current.pendingRequestId === requestId
            ? undefined
            : current.pendingRequestId
        if (!current.snapshot) return { pendingRequestId }
        const requests = current.snapshot.requests.map((entry) =>
          entry.requestId === requestId
            ? { ...entry, acknowledged: true as const }
            : entry,
        )
        const nextSnapshot = { ...current.snapshot, requests }
        return {
          pendingRequestId,
          snapshot: nextSnapshot,
          view: projectEngineSession(nextSnapshot),
        }
      })
      await refreshEngineSelection()
    }
    return acknowledged
  } catch (error) {
    if (revision === captured) useEngineStore.setState({ error: String(error) })
    return false
  }
}

export function dismissEngineError(): void {
  useEngineStore.setState({ error: undefined })
}

export async function configureEngineSession(configId: string, value: string) {
  const state = useEngineStore.getState()
  const { sessionId, engineId } = state
  const engine = state.engines.find((entry) => entry.id === engineId)
  if (sessionId === undefined) {
    if (!engineId) return
    const key = draftKey(
      engineId,
      undefined,
      state.draftProjectId,
      state.draftCwd,
    )
    const choice = { configId, value, explicit: true }
    const choices = editDraftEngineChoices(
      engine?.catalog,
      currentDraftEngineChoices(state),
      choice,
    )
    useEngineStore.setState({
      draftOverrides: {
        ...state.draftOverrides,
        [key]: choices.filter(({ explicit }) => explicit),
      },
      error: undefined,
    })
    if (engine)
      rememberDraftEnginePreferences(
        engine,
        state.draftProjectId,
        choices,
        choice,
      )
    return
  }
  const captured = revision
  const session =
    state.snapshot?.session ??
    state.sessions.find((entry) => entry.id === sessionId)
  const approval =
    engine?.clientPermissionModes &&
    configId === "mode" &&
    session?.id === sessionId
      ? approvalModeKey(engine.id, session.projectId)
      : undefined
  const prior = approval ? getClientState(approval) : undefined
  const change = Symbol()
  if (approval) pendingModeChanges.set(approval, change)
  useEngineStore.setState({ error: undefined })
  try {
    await applyEngineSetting(client(), { sessionId, configId, value })
    if (
      approval &&
      pendingModeChanges.get(approval) === change &&
      getClientState(approval) === prior
    )
      storeEngineChoices(approval, [{ configId, value }])
    if (revision === captured) await refreshEngineSelection()
  } catch (error) {
    if (revision === captured) useEngineStore.setState({ error: String(error) })
  } finally {
    if (approval && pendingModeChanges.get(approval) === change)
      pendingModeChanges.delete(approval)
  }
}

subscribeClientState((changedKeys) => {
  if (changedKeys === undefined) {
    useEngineStore.setState({
      enginePreferences: readAllStoredEnginePreferences(),
    })
    return
  }
  const relevant = [...changedKeys].filter(
    (key) =>
      key.startsWith(ENGINE_PREFERENCES_KEY_PREFIX) ||
      key.startsWith(ENGINE_APPROVAL_MODE_KEY_PREFIX),
  )
  if (relevant.length === 0) return
  useEngineStore.setState((state) => {
    const next = { ...state.enginePreferences }
    for (const key of relevant) {
      if (getClientState(key) === undefined) delete next[key]
      else next[key] = readStoredEngineChoices(key)
    }
    return { enginePreferences: next }
  })
})
