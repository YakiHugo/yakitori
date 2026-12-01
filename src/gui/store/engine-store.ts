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

const selectionKey = "yakitori.engineSession"
const pendingKey = (sessionId: string) => `yakitori.enginePending:${sessionId}`
type EngineState = {
  engines: readonly EngineDescriptor[]
  sessions: readonly EngineSessionSummary[]
  engineId?: string | undefined
  sessionId?: string | undefined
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
  draft: textInputDraft(""),
  drafts: {},
  loading: false,
  sending: false,
  stopping: false,
}
export const useEngineStore = create<EngineState>(() => initialEngineState)
const client = () => getAppRpcClient(useSessionStore.getState().apiBase)
let revision = 0
let catalogRevision = 0
let stream: ReturnType<typeof openEngineSessionStream> | undefined

function draftKey(engineId: string, sessionId?: string): string {
  return JSON.stringify([engineId, sessionId ?? null])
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
    const key = draftKey(state.engineId, state.sessionId)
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
    sessionId: undefined,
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
export function chooseNewEngine(engineId: string) {
  clearEngineSelection()
  useSessionStore.getState().clearSessionSelection()
  useEngineStore.setState((state) => ({
    engineId: engineId || undefined,
    draft: state.drafts[draftKey(engineId)] ?? textInputDraft(""),
  }))
  if (engineId !== "") void inspectEngine(engineId)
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

export function startNewEngineSession(): void {
  const engineId = useEngineStore.getState().engineId
  if (engineId === undefined) useSessionStore.getState().startNewSession()
  else chooseNewEngine(engineId)
}

export async function selectEngineSession(
  session: Pick<EngineSessionSummary, "id" | "engineId" | "projectId">,
) {
  clearEngineSelection()
  useSessionStore
    .getState()
    .clearSessionSelection({ projectId: session.projectId })
  useEngineStore.setState({
    engineId: session.engineId,
    sessionId: session.id,
    pendingRequestId: localStorage.getItem(pendingKey(session.id)) ?? undefined,
    loading: true,
    draft:
      useEngineStore.getState().drafts[
        draftKey(session.engineId, session.id)
      ] ?? textInputDraft(""),
  })
  localStorage.setItem(selectionKey, session.id)
  await refreshEngineSelection()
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

export async function initializeEngineSessions() {
  const rpc = client()
  let restore = localStorage.getItem(selectionKey)
  const refreshCatalog = async () => {
    const read = ++catalogRevision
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
      if (
        selection.sessionId &&
        !sessions.some((session) => session.id === selection.sessionId)
      )
        clearEngineSelection()
      const known = new Map(
        selection.sessions.map((session) => [session.id, session]),
      )
      useEngineStore.setState({
        engines,
        sessions: sessions.map((session) => {
          const recent = known.get(session.id)
          return recent && (recent.revision ?? 0) > (session.revision ?? 0)
            ? recent
            : session
        }),
      })
      if (restore !== null && localStorage.getItem(selectionKey) === restore) {
        const session = sessions.find((entry) => entry.id === restore)
        restore = null
        if (session) await selectEngineSession(session)
      } else restore = null
    } catch (cause) {
      if (read === catalogRevision)
        useEngineStore.setState({ error: String(cause) })
    }
  }
  rpc.subscribeToEngineSummaries((session) => {
    useEngineStore.setState((state) => ({
      sessions: [
        session,
        ...state.sessions.filter((item) => item.id !== session.id),
      ],
    }))
  })
  rpc.subscribeToEngineSessionChanges((sessionId) => {
    if (sessionId === undefined) void refreshCatalog()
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
      const { projects, currentProject } = useSidebarStore.getState()
      const cwd = projects.find((project) => project.id === currentProject)
        ?.roots[0]
      const created = await client().request("engineSession/create", {
        engineId: state.engineId,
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
      localStorage.setItem(selectionKey, sessionId)
      useEngineStore.setState((current) => {
        const drafts = { ...current.drafts }
        delete drafts[draftKey(engineId)]
        return { sessionId, snapshot: created, drafts }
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
