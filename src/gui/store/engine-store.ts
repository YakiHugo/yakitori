import { openEngineSessionStream } from "./engine-session-stream.ts"
import { create } from "zustand"
import type {
  EngineCatalog,
  EngineConfigChoice,
  EngineDescriptor,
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
import { isJsonObject } from "../../protocol/json.ts"
import {
  inputContent,
  isInputContent,
  type InputContent,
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
import { useSessionStore, useSidebarStore } from "./renderer-stores.ts"
import {
  getClientState,
  readActiveSessionRecord,
  removeClientState,
  setClientState,
  writeActiveSessionRecord,
} from "./client-state-store.ts"
import { useNoticeStore } from "./notice-store.ts"
import { createDraftThreadId } from "./session-state.ts"
import { removeThreadScope } from "./thread-scope-store.ts"
import { useWorkspaceStore } from "./workspace-store.ts"

const pendingKey = (sessionId: string) => `enginePending:${sessionId}`
type PendingEngineInput = Readonly<{
  requestId: string
  text?: string
  content?: InputContent
  mode?: "auto" | "queue"
}>
const sendingRequests = new Set<string>()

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
    typeof input.text !== "string" ||
    (input.content !== undefined && !isInputContent(input.content)) ||
    (input.mode !== undefined &&
      input.mode !== "auto" &&
      input.mode !== "queue")
  )
    return undefined
  return {
    requestId: input.requestId,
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
  deletingSessionIds: ReadonlySet<string>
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
  deletingSessionIds: new Set(),
  draft: textInputDraft(""),
  drafts: {},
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
let stream: ReturnType<typeof openEngineSessionStream> | undefined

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

function createReceiptKey(
  engineId: string,
  projectId?: string,
  cwd?: string,
): string {
  return JSON.stringify([
    "yakitori.engineCreate",
    useSessionStore.getState().apiBase,
    engineId,
    projectId ?? null,
    cwd ?? null,
  ])
}

function preferenceKey(engineId: string, _apiBase?: string) {
  return JSON.stringify(["enginePreferences.v1", engineId])
}

// The client may answer approvals for this project. Never carry that decision
// to another project along with engine-wide preferences like model or effort.
function approvalModeKey(
  engineId: string,
  projectId: string | undefined,
  _apiBase?: string,
) {
  if (!projectId) return undefined
  return JSON.stringify(["engineApprovalMode.v1", engineId, projectId])
}

export function enginePreferences(
  engine: EngineDescriptor,
  projectId: string | undefined,
  preferences: EngineState["enginePreferences"],
  apiBase?: string,
) {
  const shared = preferences[preferenceKey(engine.id, apiBase)] ?? []
  if (!engine.clientPermissionModes) return shared
  const mode = antigravityPermissionControl(engine.catalog?.controls ?? [])
  const key = approvalModeKey(engine.id, projectId, apiBase)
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

export function loadEnginePreferences(
  engineId: string,
  projectId: string | undefined,
) {
  const key = preferenceKey(engineId)
  const approval = approvalModeKey(engineId, projectId)
  const current = useEngineStore.getState().enginePreferences
  if (current[key] && !approval) return
  useEngineStore.setState({
    enginePreferences: {
      ...current,
      [key]:
        current[key] ??
        readEngineChoices(key).filter(
          ({ value }) => value !== clientBypassMode,
        ),
      // Another window may have revoked bypass since the last draft.
      ...(approval ? { [approval]: readEngineChoices(approval) } : {}),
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

export function clearEngineSelection() {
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
  stream?.close()
  stream = undefined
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
  engineId: string,
  project: { projectId: string | undefined } = {
    projectId: useSidebarStore.getState().currentProject,
  },
) {
  clearEngineSelection()
  useSessionStore.getState().clearSessionSelection(project)
  const { projectId } = project
  if (!engineId || engineId === "yakitori") {
    setClientState(preferredEngineKey(projectId), "yakitori")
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
    // Entering the same draft explicitly abandons an uncertain creation.
    // Returning to a parked draft keeps its receipt available for a retry.
    if (
      state.sessionId === undefined &&
      state.engineId === id &&
      state.draftProjectId === project.projectId
    ) {
      const key = createReceiptKey(id, project.projectId, state.draftCwd)
      if (sessionStorage.getItem(key) !== null) {
        sessionStorage.removeItem(key)
        setNewSessionDraft(textInputDraft(""))
      }
    }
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
  clearEngineSelection()
  useSessionStore
    .getState()
    .clearSessionSelection({ projectId: session.projectId })
  useEngineStore.setState((state) => ({
    engineId: session.engineId,
    sessionId: session.id,
    threadId: state.sessionThreadIds[session.id] ?? session.id,
    composerFocusRevision: state.composerFocusRevision + 1,
    pendingRequestId: pendingInput(session.id)?.requestId,
    loading: true,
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
  if (useEngineStore.getState().sessionId === session.id) clearEngineSelection()
  removeClientState(pendingKey(session.id))
  useEngineStore.setState((state) => {
    const drafts = { ...state.drafts }
    const sessionThreadIds = { ...state.sessionThreadIds }
    const threadId = sessionThreadIds[session.id] ?? session.id
    delete drafts[draftKey(session.engineId, session.id)]
    delete sessionThreadIds[session.id]
    removeThreadScope(threadId)
    removeThreadScope(`${useSessionStore.getState().apiBase}:${threadId}`)
    return {
      drafts,
      sessionThreadIds,
      sessions: state.sessions.filter((entry) => entry.id !== session.id),
    }
  })
  useWorkspaceStore.getState().removeSession(session.id)
}

export async function deleteEngineSession(
  session: Pick<EngineSessionSummary, "id" | "engineId">,
) {
  const { deletingSessionIds } = useEngineStore.getState()
  if (deletingSessionIds.has(session.id)) return
  useEngineStore.setState({
    deletingSessionIds: new Set(deletingSessionIds).add(session.id),
  })
  const removed = await client()
    .request("engineSession/delete", { sessionId: session.id })
    .then(
      () => {
        forgetEngineSession(session)
        useSidebarStore.getState().removeEngineSessionFromLists(session.id)
        return true
      },
      (cause: unknown) => {
        useNoticeStore.getState().push({
          message: cause instanceof Error ? cause.message : String(cause),
          tone: "error",
          key: `delete-engine:${session.id}`,
        })
        return false
      },
    )
    .finally(() => {
      useEngineStore.setState((state) => {
        const deletingSessionIds = new Set(state.deletingSessionIds)
        deletingSessionIds.delete(session.id)
        return { deletingSessionIds }
      })
    })
  if (removed) await useSidebarStore.getState().refreshSidebar()
}

async function refreshEngineSelection(
  reconnect = false,
  initialSnapshot?: EngineSessionSnapshot,
) {
  const id = useEngineStore.getState().sessionId
  if (!id) return
  if (!stream || stream.id !== id) {
    stream?.close()
    const captured = revision
    stream = openEngineSessionStream(
      client(),
      id,
      (snapshot, view) => {
        if (revision !== captured || useEngineStore.getState().sessionId !== id)
          return
        useEngineStore.setState((current) => {
          const receipt = snapshot.requests.find(
            (request) => request.requestId === current.pendingRequestId,
          )
          const resolved =
            receipt !== undefined &&
            !engineInputAwaitingAcknowledgement(receipt)
          if (
            resolved &&
            pendingInput(id)?.requestId === current.pendingRequestId
          )
            removeClientState(pendingKey(id))
          const stopping =
            current.stopping && current.stoppingTurnId === view.activeTurnId
          // A read can confirm admission even when the send response was
          // lost while this session's draft was parked by navigation.
          const accepted = resolved && receipt.status !== "rejected"
          return {
            snapshot,
            view,
            loading: false,
            error: undefined,
            startingSubmission:
              view.executionView.entries.length > 0 ||
              view.activeTurnId !== undefined
                ? undefined
                : current.startingSubmission,
            pendingRequestId: resolved ? undefined : current.pendingRequestId,
            draft:
              accepted &&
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
      },
      (error) => {
        if (revision === captured)
          useEngineStore.setState({
            error: String(error),
            loading: false,
            startingSubmission: undefined,
          })
      },
      initialSnapshot,
    )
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
  useEngineStore.setState({
    sending: true,
    error: undefined,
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
  if (startedFromDraft) setNewSessionDraft(textInputDraft(""))
  let creatingReceiptKey: string | undefined
  let newSubmission: { sessionId: string; requestId: string } | undefined
  try {
    let sessionId = state.sessionId
    if (sessionId === undefined) {
      const currentProject = state.draftProjectId
      const cwd = state.draftCwd
      const receiptKey = createReceiptKey(engineId, currentProject, cwd)
      creatingReceiptKey = receiptKey
      const requestId =
        sessionStorage.getItem(receiptKey) ?? `request_${crypto.randomUUID()}`
      sessionStorage.setItem(receiptKey, requestId)
      const config = engineCreationChoices(
        state.engines.find((entry) => entry.id === engineId),
        currentDraftEngineChoices(state),
      )
      const rpc = client()
      const result = await rpc.request("engineSession/create", {
        engineId,
        requestId,
        ...(cwd === undefined ? {} : { cwd }),
        ...(currentProject === undefined ? {} : { projectId: currentProject }),
        ...(config.length ? { config } : {}),
      })
      const created = await ensureDraftApprovalMode(rpc, result, config)
      creatingReceiptKey = undefined
      const session = created.session
      useSidebarStore.getState().applyEngineSummary(session)
      useEngineStore.setState((current) => ({
        sessions: [
          ...current.sessions.filter((entry) => entry.id !== session.id),
          session,
        ],
      }))
      if (revision !== captured) return
      sessionId = session.id
      if (sessionStorage.getItem(receiptKey) === requestId)
        sessionStorage.removeItem(receiptKey)
      writeActiveSessionRecord({ kind: "engine", sessionId })
      const typedDuringStart = readNewSessionDraft()
      const hasTypedDuringStart =
        hasInputDraft(typedDuringStart) ||
        Boolean(typedDuringStart.references?.length)
      if (hasTypedDuringStart) setNewSessionDraft(textInputDraft(""))
      const boundThreadId = state.threadId ?? session.id
      useSessionStore.setState((current) => {
        if (current.newSessionThreadId !== boundThreadId) return {}
        const nextThreadId = createDraftThreadId()
        return {
          newSessionThreadId: nextThreadId,
          ...(current.selection.sessionId === undefined
            ? { threadId: nextThreadId }
            : {}),
        }
      })
      useEngineStore.setState((current) => {
        const draftOverrides = { ...current.draftOverrides }
        const key = draftKey(engineId, undefined, currentProject, cwd)
        delete draftOverrides[key]
        return {
          sessionId,
          snapshot: created,
          ...(hasTypedDuringStart ? { draft: typedDuringStart } : {}),
          draftOverrides,
          sessionThreadIds: {
            ...current.sessionThreadIds,
            [session.id]: boundThreadId,
          },
        }
      })
      void refreshEngineSelection(false, created)
    }
    const pending = pendingInput(sessionId)
    const retry =
      pending?.text === text &&
      JSON.stringify(pending.content) === JSON.stringify(content)
        ? pending
        : undefined
    const requestId = retry?.requestId ?? `request_${crypto.randomUUID()}`
    const sendMode = retry ? retry.mode : mode
    const submission = {
      requestId,
      text,
      ...(content === undefined ? {} : { content }),
      ...(sendMode === undefined ? {} : { mode: sendMode }),
    }
    setClientState(pendingKey(sessionId), JSON.stringify(submission))
    if (!retry) newSubmission = { sessionId, requestId }
    sendingRequests.add(requestId)
    useEngineStore.setState({ pendingRequestId: requestId })
    const sendPromise = client().request("engineSession/send", {
      sessionId,
      ...submission,
    })
    let result: Awaited<typeof sendPromise>
    try {
      result = await sendPromise
      if (pendingInput(sessionId)?.requestId === requestId)
        removeClientState(pendingKey(sessionId))
    } finally {
      sendingRequests.delete(requestId)
    }
    if (result.status === "rejected") {
      if (
        useEngineStore.getState().sessionId === sessionId &&
        useEngineStore.getState().pendingRequestId === requestId
      )
        useEngineStore.setState({ pendingRequestId: undefined })
      throw new Error(result.reason)
    }
    // A successful send consumes only its snapshot, even after navigation.
    useEngineStore.setState((current) => {
      const drafts = { ...current.drafts }
      const key = draftKey(engineId, sessionId)
      const parked = drafts[key]
      if (
        parked &&
        getClientState(pendingKey(sessionId)) === undefined &&
        sameEngineDraft(parked, submittedDraft)
      )
        delete drafts[key]
      return {
        drafts,
        ...(current.sessionId === sessionId &&
        (current.pendingRequestId === undefined ||
          current.pendingRequestId === requestId)
          ? {
              pendingRequestId: undefined,
              draft:
                !startedFromDraft &&
                sameEngineDraft(current.draft, submittedDraft)
                  ? textInputDraft("")
                  : current.draft,
            }
          : {}),
      }
    })
    if (revision !== captured) return
    void refreshEngineSelection()
  } catch (error) {
    const restoreFailedDraft = (current: EngineState) => {
      if (!startedFromDraft) return {}
      if (current.sessionId === undefined) {
        const existing = readNewSessionDraft()
        if (!hasInputDraft(existing) && !existing.references?.length)
          setNewSessionDraft(submittedDraft)
        return {}
      }
      return !hasInputDraft(current.draft) && !current.draft.references?.length
        ? { draft: submittedDraft }
        : {}
    }
    if (error instanceof ApiRequestError && error.overloaded) {
      // Only this attempt was refused. A prior lost send still needs its ID.
      if (
        newSubmission &&
        pendingInput(newSubmission.sessionId)?.requestId ===
          newSubmission.requestId
      )
        removeClientState(pendingKey(newSubmission.sessionId))
      if (revision === captured) {
        const current = useEngineStore.getState()
        useEngineStore.setState({
          pendingRequestId: undefined,
          startingSubmission: undefined,
          ...restoreFailedDraft(current),
          error: translate("The server is busy. Try again in a moment."),
        })
      }
      return
    }
    if (creatingReceiptKey && isRejectedDraftConfig(error)) {
      sessionStorage.removeItem(creatingReceiptKey)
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
    if (revision === captured) {
      const current = useEngineStore.getState()
      useEngineStore.setState({
        startingSubmission: undefined,
        ...restoreFailedDraft(current),
        error: `${String(error)} Input was not automatically retried.`,
      })
      await refreshEngineSelection()
    }
  } finally {
    if (revision === captured) useEngineStore.setState({ sending: false })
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
    await client().request("engineSession/cancel", { sessionId, turnId })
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
    const accepted = await client().request("engineSession/respondPermission", {
      sessionId,
      turnId,
      requestId,
      optionId,
    })
    if (!accepted)
      throw new Error("This permission request is no longer pending.")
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
    const accepted = await client().request("engineSession/configure", {
      sessionId,
      configId,
      value,
    })
    if (!accepted) throw new Error("The engine did not accept this setting.")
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
