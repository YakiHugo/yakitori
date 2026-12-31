import "./setup-store-environment.ts"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  applyClientStateNotification,
  hydrateClientState,
  resetClientStateForTests,
} from "../../src/gui/store/client-state-store.ts"
import {
  answerEnginePermission,
  chooseNewEngine,
  clearEngineSelection,
  configureEngineSession,
  currentDraftEngineChoices,
  discardFirstInput,
  initialEngineState,
  restoreFirstInput,
  selectEngineSession,
  selectExternalModel,
  sendEngineInput,
  startNewEngineSession,
  useEngineStore,
} from "../../src/gui/store/engine-store.ts"
import { useNoticeStore } from "../../src/gui/store/notice-store.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import type {
  EngineDescriptor,
  EngineRpcParams,
  EngineSessionSnapshot,
} from "../../src/protocol/engine.ts"
import { ApiErrorCode } from "../../src/protocol/application.ts"
import { createUserInput } from "../../src/protocol/user-input.ts"
import { ApiRequestError } from "../../src/gui/lib/rpc-client.ts"
import { FakeRpcClient } from "../gui/fake-rpc-client.ts"

let rpc: FakeRpcClient
vi.mock("../../src/gui/lib/rpc-client.ts", async (original) => ({
  ...(await original<object>()),
  getAppRpcClient: () => rpc,
}))

const capabilities = {
  resume: true,
  load: true,
  list: false,
  fork: false,
  steer: false,
  queue: false,
  subagents: false,
}
const engine: EngineDescriptor = {
  id: "test-agy",
  kind: "acp",
  label: "Test",
  available: true,
  clientPermissionModes: true,
  capabilities,
  catalog: {
    status: "ready",
    updatedAt: Date.now(),
    commands: [],
    capabilities,
    modelOptions: {},
    controls: [
      {
        id: "mode",
        kind: "config",
        label: "Approval",
        value: "auto",
        options: ["default", "auto", "accept-edits", "yakitori:bypass"].map(
          (value) => ({ value, label: value }),
        ),
      },
    ],
  },
}
const project = { projectId: "alpha" }
const session: EngineSessionSnapshot["session"] = {
  ...project,
  id: "existing",
  engineId: engine.id,
  cwd: "/alpha",
  createdAt: 1,
  updatedAt: 1,
}
const snapshot: EngineSessionSnapshot = {
  session,
  history: "observed",
  events: [],
  requests: [],
}
function reopen() {
  clearEngineSelection({ retainStream: false })
  useEngineStore.setState(
    {
      ...initialEngineState,
      engines: [engine, { ...engine, id: "second" }],
    },
    true,
  )
}
beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal("sessionStorage", localStorage)
  useSessionStore.setState({
    promptDraft: undefined,
    promptExcerpts: [],
    newSessionPrompt: undefined,
    newSessionExcerpts: [],
  })
  rpc = new FakeRpcClient()
  rpc.respond = (method, params) => {
    switch (method) {
      case "engineSession/read":
        return snapshot
      case "engineSession/create": {
        const { config } = params as EngineRpcParams["engineSession/create"]
        const mode = config?.find(({ configId }) => configId === "mode")
        return mode
          ? {
              ...snapshot,
              session: { ...session, selectedPermissionMode: mode.value },
            }
          : snapshot
      }
      case "engineSession/send":
        return { status: "accepted", turnId: "turn" }
      case "engineSession/subscribe":
        return { cursor: 0 }
      case "engineSession/unsubscribe":
        return {}
      case "engineSession/changes":
        return { changes: [], watermark: 0 }
      case "engineSession/respondPermission":
      case "engineSession/configure":
        return true
      default:
        throw new Error(`Unexpected ${method}`)
    }
  }
  reopen()
})
afterEach(() => {
  clearEngineSelection({ retainStream: false })
  useNoticeStore.getState().reset()
  vi.unstubAllGlobals()
})

it("carries an explicit draft bypass into the next creation only for the same project and engine", async () => {
  chooseNewEngine(engine.id, project)
  await configureEngineSession("mode", "yakitori:bypass")
  await configureEngineSession("thought_level", "deep")
  await sendEngineInput("first")
  reopen()
  chooseNewEngine("second", project)
  expect(currentDraftEngineChoices(useEngineStore.getState())).toEqual([])
  chooseNewEngine(engine.id, { projectId: "beta" })
  const effort = { configId: "thought_level", value: "deep", explicit: false }
  expect(currentDraftEngineChoices(useEngineStore.getState())).toEqual([effort])
  startNewEngineSession(project, engine.id)
  await sendEngineInput("next")
  expect(rpc.requestsFor("engineSession/create").at(-1)?.params).toMatchObject({
    engineId: engine.id,
    projectId: "alpha",
    config: expect.arrayContaining([
      effort,
      { configId: "mode", value: "yakitori:bypass", explicit: true },
    ]),
  })
  expect(rpc.requestsFor("engineSession/send")).toHaveLength(2)
})

it("keeps another engine's mode optional and never imports it as a project approval", async () => {
  const { clientPermissionModes: _, ...other } = engine
  useEngineStore.setState({ engines: [other] })
  chooseNewEngine(other.id, project)
  await configureEngineSession("mode", "accept-edits")
  reopen()
  useEngineStore.setState({ engines: [other] })
  chooseNewEngine(other.id, project)
  await sendEngineInput("first")
  expect(rpc.requestsFor("engineSession/create").at(-1)?.params).toMatchObject({
    config: [{ configId: "mode", value: "accept-edits", explicit: false }],
  })
  reopen()
  chooseNewEngine(engine.id, project)
  expect(currentDraftEngineChoices(useEngineStore.getState())).toEqual([])
})

it("keeps a projectless approval change local to the current draft or session", async () => {
  const unscoped = { projectId: undefined }
  chooseNewEngine(engine.id, unscoped)
  await configureEngineSession("mode", "yakitori:bypass")
  expect(currentDraftEngineChoices(useEngineStore.getState())).toEqual([
    { configId: "mode", value: "yakitori:bypass", explicit: true },
  ])
  startNewEngineSession(unscoped, engine.id)
  expect(currentDraftEngineChoices(useEngineStore.getState())).toEqual([])
  const { projectId: _, ...projectless } = session
  const respond = rpc.respond
  rpc.respond = (method, params) =>
    method === "engineSession/read"
      ? { ...snapshot, session: projectless }
      : respond(method, params)
  await selectEngineSession(projectless)
  await configureEngineSession("mode", "yakitori:bypass")
  expect(rpc.requestsFor("engineSession/configure")).toHaveLength(1)
  reopen()
  chooseNewEngine(engine.id, unscoped)
  expect(currentDraftEngineChoices(useEngineStore.getState())).toEqual([])
  chooseNewEngine(engine.id, project)
  expect(currentDraftEngineChoices(useEngineStore.getState())).toEqual([])
})

it("uses the latest confirmed project mode when returning to a parked draft", async () => {
  chooseNewEngine(engine.id, project)
  await configureEngineSession("mode", "yakitori:bypass")
  await configureEngineSession("thought_level", "deep")
  await selectEngineSession(session)
  await configureEngineSession("mode", "default")
  startNewEngineSession(project, engine.id)
  await sendEngineInput("next")
  expect(rpc.requestsFor("engineSession/create").at(-1)?.params).toMatchObject({
    config: expect.arrayContaining([
      { configId: "thought_level", value: "deep", explicit: true },
      { configId: "mode", value: "default", explicit: true },
    ]),
  })
  expect(rpc.requestsFor("engineSession/send")).toHaveLength(1)
})

it("reloads a bypass revoked by another window before starting a new chat", async () => {
  chooseNewEngine(engine.id, project)
  await configureEngineSession("mode", "yakitori:bypass")
  const firstWindow = useEngineStore.getState()
  reopen()
  chooseNewEngine(engine.id, project)
  await configureEngineSession("mode", "default")
  useEngineStore.setState(firstWindow, true)
  startNewEngineSession(project, engine.id)
  await sendEngineInput("next")
  expect(rpc.requestsFor("engineSession/create").at(-1)?.params).toMatchObject({
    config: [{ configId: "mode", value: "default", explicit: true }],
  })
})

it("keeps the latest choice when two sessions confirm changes in order", async () => {
  const first = Promise.withResolvers<boolean>()
  const second = Promise.withResolvers<boolean>()
  const other = { ...session, id: "other" }
  const respond = rpc.respond
  rpc.respond = (method, params) => {
    const { sessionId } = params as { sessionId: string }
    if (method === "engineSession/read" && sessionId === other.id)
      return { ...snapshot, session: other }
    if (method === "engineSession/configure")
      return sessionId === session.id ? first.promise : second.promise
    return respond(method, params)
  }
  await selectEngineSession(session)
  const older = configureEngineSession("mode", "yakitori:bypass")
  await selectEngineSession(other)
  const newer = configureEngineSession("mode", "default")
  first.resolve(true)
  await older
  second.resolve(true)
  await newer
  reopen()
  chooseNewEngine(engine.id, project)
  expect(currentDraftEngineChoices(useEngineStore.getState())).toEqual([
    { configId: "mode", value: "default", explicit: false },
  ])
})

it("only remembers accepted mode changes in an existing session", async () => {
  await selectEngineSession(session)
  await answerEnginePermission("turn", "request", "allow_once")
  chooseNewEngine(engine.id, project)
  expect(currentDraftEngineChoices(useEngineStore.getState())).toEqual([])
  await selectEngineSession(session)
  await configureEngineSession("mode", "yakitori:bypass")
  reopen()
  chooseNewEngine(engine.id, project)
  expect(currentDraftEngineChoices(useEngineStore.getState())).toEqual([
    { configId: "mode", value: "yakitori:bypass", explicit: false },
  ])
  await selectEngineSession(session)
  await configureEngineSession("mode", "default")
  const respond = rpc.respond
  rpc.respond = (method, params) =>
    method === "engineSession/configure" ? false : respond(method, params)
  await configureEngineSession("mode", "yakitori:bypass")
  reopen()
  chooseNewEngine(engine.id, project)
  expect(currentDraftEngineChoices(useEngineStore.getState())).toEqual([
    { configId: "mode", value: "default", explicit: false },
  ])
})

it("keeps a newer approval choice when a previous conversation replies late", async () => {
  await selectEngineSession(session)
  const pending = Promise.withResolvers<boolean>()
  const respond = rpc.respond
  rpc.respond = (method, params) =>
    method === "engineSession/configure"
      ? pending.promise
      : respond(method, params)
  const configuring = configureEngineSession("mode", "yakitori:bypass")
  try {
    chooseNewEngine(engine.id, project)
    await configureEngineSession("mode", "default")
  } finally {
    pending.resolve(true)
    await configuring
  }
  reopen()
  chooseNewEngine(engine.id, project)
  expect(currentDraftEngineChoices(useEngineStore.getState())).toEqual([
    { configId: "mode", value: "default", explicit: false },
  ])
})

it.each([
  false,
  true,
])("stops before sending and removes a rejected mode (restored %s)", async (restored) => {
  chooseNewEngine(engine.id, project)
  await configureEngineSession("mode", "accept-edits")
  if (restored) {
    reopen()
    chooseNewEngine(engine.id, project)
  }
  const respond = rpc.respond
  rpc.respond = (method, params) => {
    if (method === "engine/list") return { engines: [engine] }
    if (method !== "engineSession/create") return respond(method, params)
    const { config } = params as EngineRpcParams["engineSession/create"]
    if (
      !config?.some(({ configId, explicit }) => configId === "mode" && explicit)
    )
      return respond(method, params)
    throw new ApiRequestError(
      "Unavailable",
      ApiErrorCode.EngineConfigUnavailable,
      { configId: "mode", value: "accept-edits" },
    )
  }
  await sendEngineInput("first")
  expect(rpc.requestsFor("engineSession/create")).toHaveLength(1)
  expect(rpc.requestsFor("engineSession/send")).toEqual([])
  expect(useEngineStore.getState().error).toContain("Unavailable")
  expect(currentDraftEngineChoices(useEngineStore.getState())).toEqual([])
  reopen()
  chooseNewEngine(engine.id, project)
  expect(currentDraftEngineChoices(useEngineStore.getState())).toEqual([])
})

it("does not send with a stale bypass when a retried create recovers an earlier session", async () => {
  const respond = rpc.respond
  let lost = true
  let canConfigure = false
  let applied = false
  rpc.respond = (method, params) => {
    if (method === "engineSession/create" && lost) {
      lost = false
      throw new Error("Lost create response")
    }
    if (method === "engineSession/create" || method === "engineSession/read")
      return {
        ...snapshot,
        session: {
          ...session,
          selectedPermissionMode: applied ? "default" : "yakitori:bypass",
        },
      }
    if (method === "engineSession/configure") {
      const { value } = params as EngineRpcParams["engineSession/configure"]
      applied = canConfigure && value === "default"
      return applied
    }
    return respond(method, params)
  }
  chooseNewEngine(engine.id, project)
  useSessionStore.getState().setPromptDraft(createUserInput("keep this"))
  await configureEngineSession("mode", "yakitori:bypass")
  await sendEngineInput("keep this")
  await configureEngineSession("mode", "default")
  await sendEngineInput("keep this")
  expect(rpc.requestsFor("engineSession/send")).toEqual([])
  expect(useSessionStore.getState().promptDraft?.text).toBe("keep this")
  expect(useEngineStore.getState().error).toBeTruthy()
  canConfigure = true
  await sendEngineInput("keep this")
  const ids = rpc
    .requestsFor("engineSession/create")
    .map(
      ({ params }) =>
        (params as EngineRpcParams["engineSession/create"]).requestId,
    )
  expect(ids).toHaveLength(3)
  expect(new Set(ids).size).toBe(1)
  expect(rpc.requestsFor("engineSession/send")).toHaveLength(1)
  expect(
    useEngineStore.getState().snapshot?.session.selectedPermissionMode,
  ).toBe("default")
})

it("resolves external model from draft overrides and session summary before hydration", async () => {
  const catalog = engine.catalog
  if (!catalog) throw new Error("Expected fixture engine catalog")
  const modelEngine: EngineDescriptor = {
    ...engine,
    id: "antigravity",
    catalog: {
      ...catalog,
      controls: [
        {
          id: "model",
          kind: "config",
          category: "model",
          label: "Model",
          value: "gemini-4-neon",
          options: [
            { value: "gemini-4-neon", label: "Gemini 4 Neon" },
            { value: "claude-opus-5.5", label: "Claude Opus 5.5" },
          ],
        },
      ],
    },
  }
  useEngineStore.setState({
    ...initialEngineState,
    engines: [modelEngine],
  })
  chooseNewEngine("antigravity", project)
  expect(selectExternalModel(useEngineStore.getState())).toBe("gemini-4-neon")
  await configureEngineSession("model", "claude-opus-5.5")
  expect(selectExternalModel(useEngineStore.getState())).toBe("claude-opus-5.5")

  // Switching to an existing session whose snapshot hasn't loaded yet must use
  // that session's summary model instead of a stale snapshot or draft override.
  useEngineStore.setState({
    sessionId: "sess-gemini",
    sessions: [
      {
        id: "sess-gemini",
        engineId: "antigravity",
        cwd: "/alpha",
        selectedModel: "gemini-4-neon",
        createdAt: 1,
        updatedAt: 2,
      },
    ],
    snapshot: {
      session: {
        id: "sess-other",
        engineId: "antigravity",
        cwd: "/alpha",
        selectedModel: "claude-opus-5.5",
        createdAt: 1,
        updatedAt: 1,
      },
      history: "observed",
      events: [],
      requests: [],
    },
  })
  expect(selectExternalModel(useEngineStore.getState())).toBe("gemini-4-neon")
})

it("still sends the first prompt in the background when switching sessions during engine creation", async () => {
  let resolveCreate!: (value: EngineSessionSnapshot) => void
  const createPending = new Promise<EngineSessionSnapshot>((resolve) => {
    resolveCreate = resolve
  })
  const createdSession: EngineSessionSnapshot["session"] = {
    ...session,
    id: "created-1",
  }
  const otherSession: EngineSessionSnapshot["session"] = {
    ...session,
    id: "other-1",
  }
  const respond = rpc.respond
  rpc.respond = (method, params) => {
    if (method === "engineSession/create") return createPending
    if (method === "engineSession/read") {
      const { sessionId } = params as { sessionId: string }
      return {
        ...snapshot,
        session: sessionId === otherSession.id ? otherSession : createdSession,
      }
    }
    return respond(method, params)
  }

  chooseNewEngine(engine.id, project)
  const sending = sendEngineInput("hello from draft")
  expect(rpc.requestsFor("engineSession/create")).toHaveLength(1)

  // User navigates to another existing session before creation completes.
  await selectEngineSession(otherSession)
  expect(useEngineStore.getState().sessionId).toBe(otherSession.id)

  resolveCreate({ ...snapshot, session: createdSession })
  await sending

  // Foreground selection stays on the session the user navigated to.
  expect(useEngineStore.getState().sessionId).toBe(otherSession.id)
  expect(useEngineStore.getState().pendingRequestId).toBeUndefined()
  // The created session still received its first prompt rather than staying empty.
  expect(rpc.requestsFor("engineSession/send")).toEqual([
    {
      method: "engineSession/send",
      params: expect.objectContaining({
        sessionId: createdSession.id,
        text: "hello from draft",
      }),
    },
  ])
  startNewEngineSession(project, engine.id)
  expect(useEngineStore.getState().recoveries).toEqual([])
})

it.each([
  "another question",
  "same question",
])("does not steer the previous session after losing create and starting over with %s", async (next) => {
  const respond = rpc.respond
  let previous: string | undefined
  rpc.respond = (method, params) => {
    if (method === "engineSession/create") {
      const { requestId } = params as EngineRpcParams["engineSession/create"]
      if (!previous) {
        previous = requestId
        throw new Error("Connection closed after create")
      }
      const id = requestId === previous ? session.id : "fresh"
      return { ...snapshot, session: { ...session, id } }
    }
    return respond(method, params)
  }
  chooseNewEngine(engine.id, project)
  await sendEngineInput("same question")
  await selectEngineSession(session)
  await sendEngineInput("keep running")
  startNewEngineSession(project, "yakitori")
  useSessionStore.getState().setPromptDraft(createUserInput(next))
  chooseNewEngine(engine.id, project)
  expect(useSessionStore.getState().promptDraft?.text).toBe(next)
  await sendEngineInput(next)
  expect(rpc.requestsFor("engineSession/send").at(-1)?.params).toMatchObject({
    sessionId: "fresh",
    text: next,
  })
})

it("detaches the submitted workspace before a new draft is typed and keeps the later text when creation finishes", async () => {
  const create = Promise.withResolvers<EngineSessionSnapshot>()
  const respond = rpc.respond
  rpc.respond = (method, params) =>
    method === "engineSession/create" ? create.promise : respond(method, params)
  chooseNewEngine(engine.id, project)
  const original = useEngineStore.getState().threadId
  const first = sendEngineInput("first task")
  const half = createUserInput("写了一半")
  useSessionStore.getState().setPromptDraft(half)
  startNewEngineSession(project, engine.id)
  const next = useEngineStore.getState().threadId
  create.resolve(snapshot)
  await first
  expect(useSessionStore.getState().promptDraft).toEqual(half)
  expect(next).not.toBe(original)
  expect(useEngineStore.getState().threadId).toBe(next)
  await selectEngineSession(session)
  expect(useEngineStore.getState().threadId).toBe(original)
})

it("reuses only the failed submission, even if the user edits back to the same text", async () => {
  const respond = rpc.respond
  rpc.respond = (method, params) => {
    if (method === "engineSession/create") throw new Error("lost response")
    return respond(method, params)
  }
  chooseNewEngine(engine.id, project)
  await sendEngineInput("first")
  expect(useSessionStore.getState().promptDraft?.text).toBe("first")
  await sendEngineInput("first")
  useSessionStore.getState().setPromptDraft(createUserInput("edited"))
  useSessionStore.getState().setPromptDraft(createUserInput("first"))
  await sendEngineInput("first")
  const [first, retry, edited] = rpc
    .requestsFor("engineSession/create")
    .map(
      ({ params }) =>
        (params as EngineRpcParams["engineSession/create"]).requestId,
    )
  expect(first).toMatch(/^request_/)
  expect(retry).toBe(first)
  expect(edited).not.toBe(first)
})

it("keeps a confirmed first input consumed when its send reply is lost after navigation", async () => {
  const send = Promise.withResolvers<never>()
  const sent = Promise.withResolvers<string>()
  const respond = rpc.respond
  rpc.respond = (method, params) => {
    if (method === "engineSession/send") {
      sent.resolve((params as EngineRpcParams["engineSession/send"]).requestId)
      return send.promise
    }
    if (method === "engineSession/read")
      return sent.promise.then((requestId) => ({
        ...snapshot,
        requests: [
          {
            requestId,
            input: { requestId, text: "confirmed" },
            status: "accepted",
            turnId: "turn",
          },
        ],
      }))
    return respond(method, params)
  }
  chooseNewEngine(engine.id, project)
  const pending = sendEngineInput("confirmed")
  await sent.promise
  await selectEngineSession(session)
  expect(useEngineStore.getState().pendingRequestId).toBeUndefined()
  send.reject(new Error("reply lost"))
  await pending
  expect(useEngineStore.getState().draft.text).toBe("")
  expect(useEngineStore.getState().error).toBeUndefined()
})

it("keeps overlapping interrupted drafts independently recoverable without replacing edits", async () => {
  const a = Promise.withResolvers<EngineSessionSnapshot>()
  const b = Promise.withResolvers<EngineSessionSnapshot>()
  const respond = rpc.respond
  const attempts = [a, b]
  rpc.respond = (method, params) => {
    if (method === "engineSession/create") {
      const next = attempts.shift()
      if (next) return next.promise
    }
    return respond(method, params)
  }
  chooseNewEngine(engine.id, project)
  const first = sendEngineInput("first")
  startNewEngineSession(project, engine.id)
  const second = sendEngineInput("second")
  startNewEngineSession(project, engine.id)
  b.reject(new Error("second lost"))
  await second
  a.reject(new Error("first lost"))
  await first
  const offers = useEngineStore.getState().recoveries
  const firstOffer = offers.find(({ content }) => content.text === "first")
  const secondOffer = offers.find(({ content }) => content.text === "second")
  if (!firstOffer || !secondOffer) throw new Error("Missing recovery")
  useSessionStore.getState().setPromptDraft(createUserInput("later edit"))
  restoreFirstInput(firstOffer)
  expect(useSessionStore.getState().promptDraft?.text).toBe("later edit")
  useSessionStore.getState().setPromptDraft(createUserInput(""))
  discardFirstInput(secondOffer)
  restoreFirstInput(firstOffer)
  expect(useSessionStore.getState().promptDraft?.text).toBe("first")
  await sendEngineInput("first")
  const creates = rpc.requestsFor("engineSession/create")
  expect(creates[2]?.params).toEqual(creates[0]?.params)
  expect(rpc.requestsFor("engineSession/send")[0]?.params).toMatchObject({
    creationRequestId: firstOffer.createId,
    requestId: firstOffer.inputId,
  })
  startNewEngineSession(project, engine.id)
  expect(useEngineStore.getState().recoveries).toEqual([])
})

it("assigns a fresh creation receipt when a second draft starts while an earlier creation is still in flight", async () => {
  const pending: Array<(value: EngineSessionSnapshot) => void> = []
  const respond = rpc.respond
  rpc.respond = (method, params) => {
    if (method === "engineSession/create")
      return new Promise<EngineSessionSnapshot>((resolve) => {
        pending.push(resolve)
      })
    if (method === "engineSession/read") {
      const { sessionId } = params as { sessionId: string }
      return { ...snapshot, session: { ...session, id: sessionId } }
    }
    return respond(method, params)
  }

  chooseNewEngine(engine.id, project)
  const firstSend = sendEngineInput("first task")
  // Switch away to an existing session, then return to a new draft for the same engine/project.
  await selectEngineSession(session)
  chooseNewEngine(engine.id, project)
  const secondSend = sendEngineInput("second task")

  const creates = rpc.requestsFor("engineSession/create")
  expect(creates).toHaveLength(2)
  const [firstId, secondId] = creates.map(
    ({ params }) =>
      (params as EngineRpcParams["engineSession/create"]).requestId,
  )
  expect(firstId).not.toBe(secondId)

  pending[0]?.({ ...snapshot, session: { ...session, id: "created-first" } })
  pending[1]?.({ ...snapshot, session: { ...session, id: "created-second" } })
  await Promise.all([firstSend, secondSend])

  expect(useEngineStore.getState().sessionId).toBe("created-second")
  expect(rpc.requestsFor("engineSession/send")).toEqual(
    expect.arrayContaining([
      {
        method: "engineSession/send",
        params: expect.objectContaining({
          sessionId: "created-first",
          text: "first task",
        }),
      },
      {
        method: "engineSession/send",
        params: expect.objectContaining({
          sessionId: "created-second",
          text: "second task",
        }),
      },
    ]),
  )
})

it("parks the prompt and notifies the user if a background send after creation is rejected", async () => {
  let resolveCreate!: (value: EngineSessionSnapshot) => void
  const createPending = new Promise<EngineSessionSnapshot>((resolve) => {
    resolveCreate = resolve
  })
  const createdSession: EngineSessionSnapshot["session"] = {
    ...session,
    id: "created-rejected",
  }
  const respond = rpc.respond
  rpc.respond = (method, params) => {
    if (method === "engineSession/create") return createPending
    if (method === "engineSession/send")
      return { status: "rejected", reason: "Engine refused prompt" }
    return respond(method, params)
  }

  chooseNewEngine(engine.id, project)
  const sending = sendEngineInput("keep my prompt")
  await selectEngineSession(session)

  resolveCreate({ ...snapshot, session: createdSession })
  await sending

  expect(useEngineStore.getState().sessionId).toBe(session.id)
  expect(useNoticeStore.getState().notices).toEqual([
    expect.objectContaining({
      tone: "error",
      message: expect.stringContaining("Engine refused prompt"),
    }),
  ])

  await selectEngineSession(createdSession)
  expect(useEngineStore.getState().draft.text).toBe("keep my prompt")
})

it("updates cached engine preferences when client state hydrates or changes across windows", async () => {
  resetClientStateForTests()
  reopen()
  chooseNewEngine(engine.id, project)

  const sharedKey = JSON.stringify(["enginePreferences.v1", engine.id])
  const approvalKey = JSON.stringify([
    "engineApprovalMode.v1",
    engine.id,
    project.projectId,
  ])

  applyClientStateNotification(
    {
      changed: {
        [sharedKey]: JSON.stringify([
          { configId: "model", value: "fast" },
          { configId: "mode", value: "yakitori:bypass" },
        ]),
        [approvalKey]: JSON.stringify([
          { configId: "mode", value: "accept-edits" },
        ]),
      },
    },
    useSessionStore.getState().apiBase,
  )

  expect(currentDraftEngineChoices(useEngineStore.getState())).toEqual([
    { configId: "model", value: "fast", explicit: false },
    { configId: "mode", value: "accept-edits", explicit: false },
  ])

  const respond = rpc.respond
  rpc.respond = (method, params) => {
    if (method === "clientState/read") {
      return {
        entries: {
          [sharedKey]: JSON.stringify([{ configId: "model", value: "pro" }]),
          [approvalKey]: JSON.stringify([
            { configId: "mode", value: "default" },
          ]),
        },
      }
    }
    return respond(method, params)
  }
  await hydrateClientState(useSessionStore.getState().apiBase)

  expect(currentDraftEngineChoices(useEngineStore.getState())).toEqual([
    { configId: "model", value: "pro", explicit: false },
    { configId: "mode", value: "default", explicit: false },
  ])
})

it("allows a follow-up send as soon as the stream confirms receipt before the prior send reply returns", async () => {
  const firstReply = Promise.withResolvers<{ status: "queued"; queueId: string }>()
  const secondReply = Promise.withResolvers<{ status: "queued"; queueId: string }>()
  const firstSent = Promise.withResolvers<string>()
  const secondSent = Promise.withResolvers<string>()
  const respond = rpc.respond
  let sendCount = 0
  rpc.respond = (method, params) => {
    if (method === "engineSession/send") {
      const requestId = (params as EngineRpcParams["engineSession/send"]).requestId
      sendCount += 1
      if (sendCount === 1) {
        firstSent.resolve(requestId)
        return firstReply.promise
      }
      secondSent.resolve(requestId)
      return secondReply.promise
    }
    return respond(method, params)
  }

  await selectEngineSession(session)
  useEngineStore.setState({ draft: createUserInput("first queued") })
  const first = sendEngineInput("first queued")
  const firstRequestId = await firstSent.promise
  expect(useEngineStore.getState().sending).toBe(true)

  // Stream confirms the first queued receipt before its HTTP response arrives.
  rpc.emitEngineEvent({
    sessionId: session.id,
    seq: 1,
    receipts: [
      {
        requestId: firstRequestId,
        input: { requestId: firstRequestId, text: "first queued" },
        status: "queued",
        queueId: "queue_1",
      },
    ],
  })
  expect(useEngineStore.getState().sending).toBe(false)
  expect(useEngineStore.getState().pendingRequestId).toBeUndefined()
  expect(useEngineStore.getState().draft.text).toBe("")

  // Immediate follow-up submit must not be dropped while the first HTTP reply is still in flight.
  useEngineStore.setState({ draft: createUserInput("second queued") })
  const second = sendEngineInput("second queued")
  const secondRequestId = await secondSent.promise
  expect(useEngineStore.getState().sending).toBe(true)
  expect(useEngineStore.getState().pendingRequestId).toBe(secondRequestId)

  // Late completion of the first send must not clobber the second send's in-flight state.
  firstReply.resolve({ status: "queued", queueId: "queue_1" })
  await first
  expect(useEngineStore.getState().sending).toBe(true)
  expect(useEngineStore.getState().pendingRequestId).toBe(secondRequestId)
  expect(useEngineStore.getState().draft.text).toBe("second queued")

  secondReply.resolve({ status: "queued", queueId: "queue_2" })
  await second
  expect(useEngineStore.getState().sending).toBe(false)
  expect(useEngineStore.getState().pendingRequestId).toBeUndefined()
  expect(useEngineStore.getState().draft.text).toBe("")
})

it("parks and reuses an ACP session stream across switches without re-reading full history", async () => {
  const firstSession = { ...session, id: "ext_first" }
  const secondSession = { ...session, id: "ext_second" }
  const firstSnapshot: EngineSessionSnapshot = {
    session: firstSession,
    cursor: 1,
    history: "observed",
    events: [
      {
        seq: 1,
        createdAt: 1,
        event: {
          type: "input.submitted",
          requestId: "req_1",
          turnId: "turn_1",
          text: "First cached message",
        },
      },
    ],
    requests: [],
  }
  const secondSnapshot: EngineSessionSnapshot = {
    session: secondSession,
    cursor: 0,
    history: "observed",
    events: [],
    requests: [],
  }
  const respond = rpc.respond
  let firstWatermark = 1
  rpc.respond = (method, params) => {
    if (method === "engineSession/read") {
      const id = (params as { sessionId: string }).sessionId
      return id === firstSession.id ? firstSnapshot : secondSnapshot
    }
    if (method === "engineSession/subscribe") {
      const id = (params as { sessionId: string }).sessionId
      return { cursor: id === firstSession.id ? firstWatermark : 0 }
    }
    if (method === "engineSession/changes") {
      const { sessionId, afterSeq } = params as {
        sessionId: string
        afterSeq: number
      }
      if (sessionId === firstSession.id && afterSeq < firstWatermark) {
        return {
          watermark: firstWatermark,
          changes: [
            {
              sessionId: firstSession.id,
              seq: 2,
              event: {
                seq: 2,
                createdAt: 2,
                event: {
                  type: "message.delta",
                  turnId: "turn_1",
                  channel: "assistant",
                  text: "Incremental reply",
                },
              },
            },
          ],
        }
      }
      return { changes: [], watermark: afterSeq }
    }
    return respond(method, params)
  }

  await selectEngineSession(firstSession)
  expect(rpc.requestsFor("engineSession/read")).toHaveLength(1)
  expect(useEngineStore.getState().snapshot?.session.id).toBe(firstSession.id)

  await selectEngineSession(secondSession)
  expect(rpc.requestsFor("engineSession/unsubscribe")).toHaveLength(0)

  firstWatermark = 2
  const returning = selectEngineSession(firstSession)
  // Switching back renders the cached view immediately without loading flash.
  expect(useEngineStore.getState().loading).toBe(false)
  expect(useEngineStore.getState().snapshot?.session.id).toBe(firstSession.id)
  await returning

  // Reused parked stream caught up incrementally via engineSession/changes, not engineSession/read.
  expect(
    rpc
      .requestsFor("engineSession/read")
      .filter(
        ({ params }) =>
          (params as { sessionId: string }).sessionId === firstSession.id,
      ),
  ).toHaveLength(1)
  expect(useEngineStore.getState().snapshot?.cursor).toBe(2)
})
