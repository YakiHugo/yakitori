import { openEngineSessionStream } from "./engine-session-stream.ts"
import { create } from "zustand"
import type {
  EngineDescriptor,
  EngineSessionSnapshot,
  EngineSessionSummary,
} from "../../protocol/engine.ts"
import type { InputContent } from "../../protocol/user-input.ts"
import {
  engineInputAwaitingAcknowledgement,
  projectEngineSession,
} from "../../shared/acp-execution-view.ts"
import {
  hasInputDraft,
  sameInputDraft,
  textInputDraft,
} from "../input-draft.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useSessionStore, useSidebarStore } from "./renderer-stores.ts"
import { createDraftThreadId } from "./session-state.ts"
import { removeThreadScope } from "./thread-scope-store.ts"
import { useWorkspaceStore } from "./workspace-store.ts"

const selectionKey = "yakitori.engineSession"
const pendingKey = (sessionId: string) => `yakitori.enginePending:${sessionId}`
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
  pendingRequestId?: string | undefined
  draft: InputContent
  drafts: Record<string, InputContent>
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

function sameEngineDraft(left: InputContent, right: InputContent): boolean {
  return (
    sameInputDraft(left, right) &&
    JSON.stringify(left.references ?? []) ===
      JSON.stringify(right.references ?? [])
  )
}

export function clearEngineSelection() {
  const state = useEngineStore.getState()
  const drafts = { ...state.drafts }
  if (state.engineId) {
    const key = draftKey(
      state.engineId,
      state.sessionId,
      state.draftProjectId,
      state.draftCwd,
    )
    if (hasInputDraft(state.draft) || state.draft.references?.length)
      drafts[key] = state.draft
    else delete drafts[key]
  }
  revision += 1
  stream?.close()
  stream = undefined
  localStorage.removeItem(selectionKey)
  useEngineStore.setState({
    engineId: undefined,
    draftProjectId: undefined,
    draftCwd: undefined,
    sessionId: undefined,
    threadId: undefined,
    snapshot: undefined,
    view: undefined,
    pendingRequestId: undefined,
    draft: textInputDraft(""),
    drafts,
    error: undefined,
    loading: false,
    sending: false,
    stopping: false,
    stoppingTurnId: undefined,
  })
}
function preferredEngineKey(projectId: string | undefined): string {
  return JSON.stringify([
    "yakitori.newSessionEngine",
    useSessionStore.getState().apiBase,
    projectId ?? null,
  ])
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
    localStorage.setItem(preferredEngineKey(projectId), "yakitori")
    return
  }
  localStorage.setItem(preferredEngineKey(projectId), engineId)
  const cwd = useSidebarStore
    .getState()
    .projects.find((entry) => entry.id === projectId)?.roots[0]
  useEngineStore.setState((state) => ({
    engineId,
    threadId: createDraftThreadId(),
    composerFocusRevision: state.composerFocusRevision + 1,
    draftProjectId: projectId,
    draftCwd: cwd,
    draft:
      state.drafts[draftKey(engineId, undefined, projectId, cwd)] ??
      textInputDraft(""),
  }))
  void inspectEngine(engineId)
}

async function inspectEngine(engineId: string): Promise<void> {
  const captured = revision
  const catalog = catalogRevision
  try {
    const descriptor = await client().request("engine/inspect", { engineId })
    if (catalog === catalogRevision && descriptor?.id === engineId)
      useEngineStore.setState((state) => ({
        engines: state.engines.map((engine) =>
          engine.id === engineId ? descriptor : engine,
        ),
      }))
  } catch (error) {
    if (revision === captured) useEngineStore.setState({ error: String(error) })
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
    localStorage.getItem(preferredEngineKey(project.projectId)) ??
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
        useEngineStore.setState({ draft: textInputDraft("") })
      }
    }
    chooseNewEngine(id, project)
    return
  }
  clearEngineSelection()
  if (engineId === "yakitori")
    localStorage.setItem(preferredEngineKey(project.projectId), engineId)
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
    pendingRequestId: localStorage.getItem(pendingKey(session.id)) ?? undefined,
    loading: true,
    draft:
      state.drafts[draftKey(session.engineId, session.id)] ??
      textInputDraft(""),
  }))
  localStorage.setItem(selectionKey, session.id)
  await refreshEngineSelection()
}

export function forgetEngineSession(
  session: Pick<EngineSessionSummary, "id" | "engineId">,
) {
  if (useEngineStore.getState().sessionId === session.id) clearEngineSelection()
  localStorage.removeItem(pendingKey(session.id))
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
        useSessionStore.setState({
          message: cause instanceof Error ? cause.message : String(cause),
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

async function refreshEngineSelection(reconnect = false) {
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
            localStorage.getItem(pendingKey(id)) === current.pendingRequestId
          )
            localStorage.removeItem(pendingKey(id))
          const stopping =
            current.stopping && current.stoppingTurnId === view.activeTurnId
          // A read can confirm admission even when the send response was
          // lost while this session's draft was parked by navigation.
          const accepted = resolved && receipt.status !== "rejected"
          return {
            snapshot,
            view,
            loading: false,
            pendingRequestId: resolved ? undefined : current.pendingRequestId,
            draft:
              accepted &&
              (receipt.input.content === undefined
                ? !current.draft.references?.length &&
                  current.draft.text.trim() === receipt.input.text
                : sameEngineDraft(current.draft, receipt.input.content))
                ? textInputDraft("")
                : current.draft,
            stopping,
            stoppingTurnId: stopping ? current.stoppingTurnId : undefined,
          }
        })
      },
      (error) => {
        if (revision === captured)
          useEngineStore.setState({ error: String(error), loading: false })
      },
    )
  }
  await stream.refresh(reconnect)
}

export async function initializeEngineSessions(
  startupSession?: Pick<EngineSessionSummary, "id">,
) {
  const rpc = client()
  const startupRevision = revision
  let fallbackId = startupSession?.id
  let restore = localStorage.getItem(selectionKey)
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
      if (
        startupRevision === revision &&
        localStorage.getItem(selectionKey) === restore
      ) {
        const session =
          (restore ? merged.get(restore) : undefined) ??
          (fallbackId ? merged.get(fallbackId) : undefined)
        if (session && session.id !== selection.sessionId)
          await selectEngineSession(session)
        else if (!session && restore !== null)
          localStorage.removeItem(selectionKey)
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

export async function sendEngineInput(text: string, content?: InputContent) {
  const state = useEngineStore.getState()
  const view =
    state.snapshot === undefined
      ? undefined
      : (state.view ?? projectEngineSession(state.snapshot))
  if (
    !state.engineId ||
    state.sending ||
    state.pendingRequestId ||
    view?.activeTurnId ||
    view?.awaitingAcknowledgement ||
    (!text.trim() &&
      !content?.attachments.length &&
      !content?.references?.length)
  )
    return
  const engineId = state.engineId
  const captured = revision
  useEngineStore.setState({ sending: true, error: undefined })
  try {
    let sessionId = state.sessionId
    if (sessionId === undefined) {
      const currentProject = state.draftProjectId
      const cwd = state.draftCwd
      const receiptKey = createReceiptKey(engineId, currentProject, cwd)
      const requestId =
        sessionStorage.getItem(receiptKey) ?? `request_${crypto.randomUUID()}`
      sessionStorage.setItem(receiptKey, requestId)
      const created = await client().request("engineSession/create", {
        engineId,
        requestId,
        ...(cwd === undefined ? {} : { cwd }),
        ...(currentProject === undefined ? {} : { projectId: currentProject }),
      })
      const session = created.session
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
      localStorage.setItem(selectionKey, sessionId)
      useEngineStore.setState((current) => {
        const drafts = { ...current.drafts }
        delete drafts[draftKey(engineId, undefined, currentProject, cwd)]
        return {
          sessionId,
          snapshot: created,
          drafts,
          sessionThreadIds: {
            ...current.sessionThreadIds,
            [session.id]: state.threadId ?? session.id,
          },
        }
      })
    }
    const requestId = `request_${crypto.randomUUID()}`
    localStorage.setItem(pendingKey(sessionId), requestId)
    useEngineStore.setState({ pendingRequestId: requestId })
    const result = await client().request("engineSession/send", {
      sessionId,
      requestId,
      text,
      ...(content === undefined ? {} : { content }),
    })
    if (localStorage.getItem(pendingKey(sessionId)) === requestId)
      localStorage.removeItem(pendingKey(sessionId))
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
        localStorage.getItem(pendingKey(sessionId)) === null &&
        sameEngineDraft(parked, state.draft)
      )
        delete drafts[key]
      return {
        drafts,
        ...(current.sessionId === sessionId &&
        (current.pendingRequestId === undefined ||
          current.pendingRequestId === requestId)
          ? {
              pendingRequestId: undefined,
              draft: sameEngineDraft(current.draft, state.draft)
                ? textInputDraft("")
                : current.draft,
            }
          : {}),
      }
    })
    if (revision !== captured) return
    const catalog = catalogRevision
    const { engines } = await client().request("engine/list", {})
    if (catalog === catalogRevision) useEngineStore.setState({ engines })
    await refreshEngineSelection()
  } catch (error) {
    if (revision === captured) {
      useEngineStore.setState({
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

export async function configureEngineSession(configId: string, value: string) {
  const sessionId = useEngineStore.getState().sessionId
  if (sessionId === undefined) return
  const captured = revision
  try {
    const accepted = await client().request("engineSession/configure", {
      sessionId,
      configId,
      value,
    })
    if (!accepted) throw new Error("The engine did not accept this setting.")
    if (revision === captured) await refreshEngineSelection()
  } catch (error) {
    if (revision === captured) useEngineStore.setState({ error: String(error) })
  }
}
