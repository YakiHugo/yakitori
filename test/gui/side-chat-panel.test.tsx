// @vitest-environment happy-dom
import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { StrictMode } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { useSideSession } from "../../src/gui/hooks/use-side-session.ts"
import { SideChatPanel } from "../../src/gui/components/side-chat-panel.tsx"
import { TooltipProvider } from "../../src/gui/components/ui/tooltip.tsx"
import { inputRecoveryMemory } from "../../src/gui/input-recovery-memory.ts"
import {
  ApiRequestError,
  getAppRpcClient,
  type SessionStreamHandlers,
} from "../../src/gui/lib/rpc-client.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import { useWorkspaceStore } from "../../src/gui/store/workspace-store.ts"
import { offerVisualizationSelection } from "../../src/gui/visualization-selection.ts"
import { createEventEnvelope } from "../../src/kernel/events.ts"
import type { ApiSessionDetail } from "../../src/protocol/application.ts"
import type {
  EngineSessionChange,
  EngineSessionSnapshot,
} from "../../src/protocol/engine.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"
import { inputParts } from "./input-fixtures.ts"
import { pastePrompt } from "./prompt-editor-helpers.ts"

const rpc = vi.hoisted(() => ({
  request:
    vi.fn<
      (name: string, params: Record<string, unknown>) => Promise<unknown>
    >(),
  openSessionStream: vi.fn(
    (_id: string, _after: number, _handlers: SessionStreamHandlers) => ({
      close: vi.fn(),
    }),
  ),
  answerPermission: vi.fn(),
  subscribeToQueueChanges: vi.fn(
    (_listener: (sessionId: string) => void) => () => {},
  ),
  subscribeToEngineSessionChanges: vi.fn(() => () => {}),
  subscribeToElicitationChanges: () => () => {},
  subscribeToEngineEvents: vi.fn(
    (_listener: (change: EngineSessionChange) => void) => () => {},
  ),
}))
vi.mock("../../src/gui/lib/rpc-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/gui/lib/rpc-client.ts")>()),
  getAppRpcClient: () => rpc,
}))
const child = "session_295a7922-fa6c-4397-802d-23003f122066"
const anchor = { rolloutId: "parent-history", throughSeq: 12 }
const detail: ApiSessionDetail = {
  id: child,
  rolloutId: "child-history",
  conversationId: child,
  createdAt: "2026-11-01",
  updatedAt: "2026-11-01",
  seq: 0,
  pendingPermissions: [],
  pendingInputs: [],
  counts: {
    inputs: 0,
    pendingInputs: 0,
    turns: 0,
    items: 0,
    permissions: 0,
    tools: 0,
  },
}
function Panel() {
  const tab = useWorkspaceStore((state) => state.tabs[0])
  if (tab?.kind !== "chat") return null
  return (
    <SideChatPanel tab={tab} apiBase="http://api.test" cwd="/repo" active />
  )
}
function calls(name: string) {
  return rpc.request.mock.calls
    .filter(([method]) => method === name)
    .map(([, params]) => params)
}
beforeEach(() => {
  localStorage.clear()
  rpc.request.mockReset().mockImplementation(async (method, params) => {
    if (method === "session/sideAnchor") return anchor
    if (method === "workspace/findFiles") return { paths: ["src/main.ts"] }
    if (method === "session/elicitation/list") return { requests: [] }
    if (method === "session/forkSide") return { sessionId: child }
    if (method === "session/input")
      return {
        requestId: params.requestId,
        content: params.content,
        turnId: "own",
        inputId: "own-input",
      }
    return {}
  })
  rpc.openSessionStream.mockClear()
  rpc.subscribeToEngineEvents.mockClear()
  rpc.answerPermission.mockClear()
  setTestRendererState({
    ...createInitialSessionState(),
    apiBase: "http://api.test",
    selection: { sessionId: "parent" },
    promptDraft: inputParts("main alone"),
    providers: [],
  })
  useWorkspaceStore.setState({
    tabs: [],
    sessionId: "parent",
    presentationBySession: {
      parent: { activeId: undefined, open: true, expanded: false },
    },
  })
  const store = useWorkspaceStore.getState()
  const id = store.addTab("chat", "parent")
  store.updateChatDraft(id, inputParts("Explain"), [])
})
afterEach(cleanup)

it("lets a replacement side history load without waiting for failures from the old history", async () => {
  const oldPage = Promise.withResolvers<unknown>()
  const newPage = Promise.withResolvers<unknown>()
  rpc.request
    .mockReturnValueOnce(oldPage.promise)
    .mockReturnValueOnce(newPage.promise)
  const { result } = renderHook(() =>
    useSideSession(getAppRpcClient("http://api.test"), child, undefined),
  )
  const stream = rpc.openSessionStream.mock.calls.at(-1)?.[2]
  if (!stream) throw new Error("Expected a side stream")
  act(() =>
    stream.onSnapshot({
      session: detail,
      completedTurns: [],
      historyBefore: 8,
    }),
  )
  let prior: Promise<boolean> | undefined
  act(() => {
    prior = result.current.history?.loadEarlierHistory()
  })
  act(() => {
    stream.onHistoryReset?.()
    stream.onSnapshot({
      session: { ...detail, rolloutId: "replacement" },
      completedTurns: [],
      historyBefore: 8,
    })
  })
  expect(result.current.history?.historyLoading).toBe(false)
  let current: Promise<boolean> | undefined
  act(() => {
    current = result.current.history?.loadEarlierHistory()
  })
  await act(async () => {
    oldPage.reject(new Error("The old rollout no longer exists"))
    await prior
  })
  expect(result.current.error).toBeUndefined()
  expect(result.current.history?.historyLoading).toBe(true)
  await act(async () => {
    newPage.resolve({ view: "summary", turns: [], nextBefore: 4 })
    await current
  })
  expect(result.current.history?.historyBefore).toBe(4)
})

it("searches the side conversation's workspace without offering main workbench commands", async () => {
  render(<Panel />)
  const editor = screen.getByRole("textbox", { name: "Message side chat" })
  await pastePrompt(editor, "/rename", true)
  expect(editor.textContent).toBe("/rename")
  expect(screen.queryByRole("listbox", { name: "Slash commands" })).toBeNull()

  const user = userEvent.setup()
  await user.click(screen.getByRole("button", { name: "Add context" }))
  await user.click(screen.getByRole("option", { name: "Files and folders" }))
  await pastePrompt(editor, "main")
  await waitFor(() =>
    expect(
      screen.getByRole("listbox", { name: "Context" }).textContent,
    ).toContain("main.ts"),
  )
  expect(calls("workspace/findFiles")).toMatchObject([{ cwd: "/repo" }])
})

it("forks from the opening anchor only on send and addresses the child after the main selection changes", async () => {
  const mounted = render(
    <StrictMode>
      <Panel />
    </StrictMode>,
  )
  expect(calls("session/forkSide")).toEqual([])
  expect(calls("session/sideAnchor")).toEqual([{ sessionId: "parent" }])
  act(() => useSessionStore.setState({ selection: { sessionId: "other" } }))
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Send side chat message" }))
  expect(calls("session/forkSide")).toEqual([
    {
      sourceSessionId: "parent",
      anchor,
      cwd: "/repo",
      draftId: expect.stringMatching(/^session_/),
    },
  ])
  expect(calls("session/input")).toMatchObject([
    { sessionId: child, content: { text: "Explain" } },
  ])
  expect(useSessionStore.getState().promptDraft).toEqual(
    inputParts("main alone"),
  )
  expect(rpc.openSessionStream.mock.calls.at(-1)?.[0]).toBe(child)
  mounted.unmount()
  expect(
    rpc.openSessionStream.mock.results.at(-1)?.value.close,
  ).toHaveBeenCalledOnce()
  expect(calls("session/delete")).toEqual([])
  expect(calls("session/turn/cancel")).toEqual([])
})

it("reuses its fork and first input identities after losing a creation acknowledgement", async () => {
  let creations = 0
  rpc.request.mockImplementation(async (name, params) => {
    if (name === "session/sideAnchor") return anchor
    if (name === "session/forkSide") {
      if (++creations === 1) throw new Error("Connection lost")
      return { sessionId: child }
    }
    if (name === "session/input")
      return { requestId: params.requestId, content: params.content }
    return {}
  })
  render(<Panel />)
  const user = userEvent.setup()
  await user.click(
    screen.getByRole("button", { name: "Send side chat message" }),
  )
  expect(await screen.findByText(/Connection lost/)).toBeDefined()
  await user.click(
    screen.getByRole("button", { name: "Send side chat message" }),
  )
  expect(calls("session/forkSide")).toHaveLength(2)
  expect(calls("session/forkSide")[1]).toEqual(calls("session/forkSide")[0])
  expect(calls("session/input")).toHaveLength(1)
})

it("retries the visible side-chat selection and leaves a newer edit intact after acknowledgement", async () => {
  const tab = useWorkspaceStore.getState().tabs[0]
  if (!tab) throw new Error("Missing tab")
  useWorkspaceStore.getState().bindSideChat(tab.id, child)
  const ack = Promise.withResolvers<void>()
  rpc.request.mockImplementation(async (method, params) => {
    if (method === "session/elicitation/list") return { requests: [] }
    if (method !== "session/input") return {}
    if (calls(method).length === 1) throw new Error("Connection lost")
    await ack.promise
    return { requestId: params.requestId, content: params.content }
  })
  render(<Panel />)
  const selection = {
    apiBase: "http://api.test",
    threadId: tab.id,
    sessionId: child,
    rolloutId: detail.rolloutId,
    turnId: "turn",
    id: "viz_side",
    title: "Layout",
    messageId: "answer",
    modelContent: "Compact",
    revision: 1,
    multiple: false,
  }
  act(() => {
    rpc.openSessionStream.mock.calls.at(-1)?.[2].onSnapshot({
      session: detail,
      completedTurns: [],
    })
    offerVisualizationSelection(selection)
  })
  expect(useSessionStore.getState().promptExcerpts).toEqual([])
  expect(calls("session/input")).toHaveLength(0)
  const user = userEvent.setup()
  const send = () =>
    user.click(screen.getByRole("button", { name: "Send side chat message" }))
  await send()
  expect(await screen.findByText(/Connection lost/)).toBeTruthy()
  await send()
  const [first, retry] = calls("session/input")
  expect(first).toMatchObject({
    sessionId: child,
    content: {
      references: [
        { text: "Compact", source: { sessionId: child, messageId: "answer" } },
      ],
    },
  })
  expect(retry).toEqual(first)
  act(() =>
    offerVisualizationSelection({
      ...selection,
      modelContent: "Wide",
      revision: 2,
    }),
  )
  await act(async () => ack.resolve())
  expect(
    screen.getByRole("button", { name: /Wide/, pressed: true }),
  ).toBeTruthy()
})

it("keeps the side draft on overload and protects a prior lost send across retries", async () => {
  const tab = useWorkspaceStore.getState().tabs[0]
  if (!tab) throw new Error("Missing tab")
  useWorkspaceStore.getState().bindSideChat(tab.id, child)
  rpc.request.mockImplementation(async (name, params) => {
    if (name === "session/input") {
      const count = calls(name).length
      if (count === 2) throw new Error("Connection lost")
      if (count !== 4)
        throw new ApiRequestError("Busy", undefined, undefined, -32001)
      return { requestId: params.requestId, content: params.content }
    }
    if (name === "session/elicitation/list") return { requests: [] }
    return {}
  })
  render(<Panel />)
  act(() =>
    rpc.openSessionStream.mock.calls.at(-1)?.[2].onSnapshot({
      session: detail,
      completedTurns: [],
    }),
  )
  const user = userEvent.setup()
  const send = () =>
    user.click(screen.getByRole("button", { name: "Send side chat message" }))
  await send()
  expect(await screen.findByText(/server is busy/)).toBeTruthy()
  await send()
  expect(await screen.findByText(/Connection lost/)).toBeTruthy()
  expect(
    inputRecoveryMemory.listAdmissionsForApiBase("http://api.test"),
  ).toEqual([])
  await send()
  expect(await screen.findByText(/server is busy/)).toBeTruthy()
  await send()
  const inputs = calls("session/input")
  expect(inputs).toHaveLength(4)
  expect(inputs[0]).not.toEqual(inputs[1])
  expect(inputs[2]).toEqual(inputs[1])
  expect(inputs[3]).toEqual(inputs[1])
})

it("settles a lost input acknowledgement from durable history while retaining new draft edits", async () => {
  const admission = Promise.withResolvers<unknown>()
  rpc.request.mockImplementation(async (method) => {
    if (method === "session/sideAnchor") return anchor
    if (method === "session/forkSide") return { sessionId: child }
    if (method === "session/input") return admission.promise
    return {}
  })
  render(<Panel />)
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Send side chat message" }))
  const requestId = calls("session/input")[0]?.requestId
  const stream = rpc.openSessionStream.mock.calls.at(-1)?.[2]
  const tab = useWorkspaceStore.getState().tabs[0]
  if (!stream || !tab || typeof requestId !== "string")
    throw new Error("Missing pending child submission")
  act(() => {
    useWorkspaceStore
      .getState()
      .updateChatDraft(tab.id, inputParts("Next question"), [])
    stream.onSnapshot({ session: detail, completedTurns: [] })
    stream.onEvent(
      createEventEnvelope({
        sessionId: child,
        seq: 1,
        event: {
          type: "input.admitted",
          data: {
            requestId,
            inputId: "input",
            role: "user",
            content: inputFixture(inputParts("Explain")),
          },
        },
      }),
    )
  })
  expect(await screen.findByText("Explain")).toBeDefined()
  await act(async () => admission.reject(new Error("Lost acknowledgement")))
  expect(screen.queryByText(/Lost acknowledgement/)).toBeNull()
  expect(useWorkspaceStore.getState().tabs[0]).toMatchObject({
    draft: { text: "Next question" },
  })
})

it("keeps a side steer in its own draft until recorded and routes the next-turn shortcut separately", async () => {
  const tab = useWorkspaceStore.getState().tabs[0]
  if (!tab) throw new Error("Missing tab")
  useWorkspaceStore.getState().bindSideChat(tab.id, child)
  const reply = Promise.withResolvers<unknown>()
  rpc.request.mockImplementation(async (method, params) => {
    if (method === "session/input/queue") return reply.promise
    if (method === "session/queue/list")
      return {
        items: [
          {
            id: "queued",
            sessionId: child,
            input: {
              submissionId: calls("session/input/queue")[0]?.requestId,
              content: inputFixture(inputParts("Later")),
            },
          },
        ],
      }
    return { ...params, turnId: "own" }
  })
  render(
    <TooltipProvider>
      <Panel />
    </TooltipProvider>,
  )
  const stream = rpc.openSessionStream.mock.calls.at(-1)?.[2]
  act(() =>
    stream?.onSnapshot({
      session: { ...detail, activeTurnId: "own" },
      completedTurns: [],
    }),
  )
  const user = userEvent.setup()
  const editor = screen.getByRole("textbox", { name: "Message side chat" })
  await user.click(editor)
  await user.keyboard("{Enter}")
  const steer = calls("session/input/steer")[0]
  expect(steer).toMatchObject({ sessionId: child, expectedTurnId: "own" })
  expect(editor.textContent).toBe("Explain")
  if (typeof steer?.requestId !== "string") throw new Error("Missing request")
  const requestId = steer.requestId
  act(() =>
    stream?.onEvent(
      createEventEnvelope({
        sessionId: child,
        seq: 1,
        event: {
          type: "input.admitted",
          data: {
            requestId,
            inputId: "message_side",
            steered: true,
            role: "user",
            content: inputFixture(inputParts("Explain")),
          },
        },
      }),
    ),
  )
  await waitFor(() => expect(editor.textContent).toBe(""))
  await pastePrompt(editor, "Later", true)
  await user.keyboard("{Control>}{Enter}{/Control}")
  expect(calls("session/input/queue")).toMatchObject([{ sessionId: child }])
  expect(calls("session/input/steer")).toHaveLength(1)
  const changed = rpc.subscribeToQueueChanges.mock.calls.at(-1)?.[0]
  act(() => changed?.(child))
  await waitFor(() => expect(editor.textContent).toBe(""))
  await act(async () => reply.reject(new Error("Lost acknowledgement")))
  expect(screen.queryByText(/Lost acknowledgement/)).toBeNull()
  await user.click(screen.getByRole("button", { name: "Cancel queued input" }))
  expect(calls("session/input/cancel")).toMatchObject([
    { sessionId: child, inputId: "queued" },
  ])
  expect(useSessionStore.getState().promptDraft).toEqual(
    inputParts("main alone"),
  )
})

it("keeps each side approval pending until confirmed and retires stale controls on disconnect", async () => {
  const tab = useWorkspaceStore.getState().tabs[0]
  if (!tab) throw new Error("Missing tab")
  useWorkspaceStore.getState().bindSideChat(tab.id, child)
  render(<Panel />)
  const handlers = rpc.openSessionStream.mock.calls.at(-1)?.[2]
  if (!handlers) throw new Error("Missing side stream")
  const snapshot = {
    session: {
      ...detail,
      activeTurnId: "own",
      pendingPermissions: ["one", "two", "three"].map((id) => ({
        permissionRequestId: id,
        turnId: "own",
        toolCallId: id,
        action: "file.write" as const,
        subject: id,
        createdAt: "2026-11-01",
      })),
    },
    completedTurns: [],
  }
  act(() => handlers.onSnapshot(snapshot))
  const user = userEvent.setup()
  const approvals = () =>
    screen.queryAllByRole("group", { name: /Permission · file.write/ })
  const choices = screen.getAllByRole("button", { name: "Allow" })
  for (const allow of choices.slice(0, 2)) await user.click(allow)
  expect(approvals()).toHaveLength(1)
  act(() => handlers.onDisconnected?.(new Error("Connection lost")))
  expect(approvals()).toHaveLength(0)
  expect(screen.queryByRole("button", { name: "Stop side chat" })).toBeNull()
  act(() => handlers.onSnapshot(snapshot))
  expect(approvals()).toHaveLength(3)
  expect(approvals().some((group) => group.hasAttribute("disabled"))).toBe(
    false,
  )
})

it("answers and interrupts the side turn while the main conversation stays selected", async () => {
  const tab = useWorkspaceStore.getState().tabs[0]
  if (!tab) throw new Error("Missing tab")
  useWorkspaceStore.getState().bindSideChat(tab.id, child)
  render(<Panel />)
  const handlers = rpc.openSessionStream.mock.calls.at(-1)?.[2]
  act(() =>
    handlers?.onSnapshot({
      session: {
        ...detail,
        activeTurnId: "own",
        pendingPermissions: [
          {
            permissionRequestId: "approval",
            turnId: "own",
            toolCallId: "call",
            action: "file.write",
            createdAt: "2026-11-01",
          },
        ],
      },
      completedTurns: [],
    }),
  )
  const user = userEvent.setup()
  expect(
    within(screen.getByRole("region", { name: "Side chat messages" }))
      .getByRole("group", { name: /Permission · file.write/ })
      .getAttribute("aria-description"),
  ).toMatch(/^Side chat/)
  await user.click(screen.getByRole("button", { name: "Allow" }))
  expect(rpc.answerPermission).toHaveBeenCalledWith("approval", {
    behavior: "allow",
    reason: { kind: "user_allowed" },
  })
  await user.click(screen.getByRole("button", { name: "Stop side chat" }))
  expect(calls("session/turn/cancel")).toEqual([
    { sessionId: child, turnId: "own", reason: "user_cancel" },
  ])
  expect(useSessionStore.getState().selection.sessionId).toBe("parent")
})

it("uses the external parent's frozen observation cursor and its own send route", async () => {
  const store = useWorkspaceStore.getState()
  const existing = store.tabs[0]
  if (existing) store.closeTab(existing.id)
  const id = store.addTab("chat", "engine-parent", {
    engineId: "external",
    throughSeq: 7,
    question: "Which files?",
  })
  rpc.request.mockImplementation(async (name) => {
    if (
      name === "engineSession/createSideChat" ||
      name === "engineSession/read"
    )
      return {
        session: {
          id: "engine-side",
          engineId: "external",
          cwd: "/repo",
          createdAt: 0,
          updatedAt: 0,
        },
        events: [],
        requests: [],
        history: "observed",
      }
    if (name === "engineSession/subscribe") return { cursor: 0 }
    if (name === "session/skills") return { skills: [] }
    if (name === "session/elicitation/list") return { requests: [] }
    if (name === "engineSession/send")
      return { status: "accepted", turnId: "t" }
    return {}
  })
  render(
    <StrictMode>
      <Panel />
    </StrictMode>,
  )
  await waitFor(() => expect(calls("engineSession/send")).toHaveLength(1))
  expect(calls("engineSession/createSideChat")).toMatchObject([
    { parentSessionId: "engine-parent", throughSeq: 7 },
  ])
  expect(calls("engineSession/send")).toMatchObject([
    { sessionId: "engine-side", text: "Which files?" },
  ])
  expect(
    useWorkspaceStore.getState().tabs.find((tab) => tab.id === id),
  ).toMatchObject({ sessionId: "engine-side" })
  expect(calls("session/forkSide")).toEqual([])
})

it("configures only the bound side chat and only while idle", async () => {
  const store = useWorkspaceStore.getState()
  const existing = store.tabs[0]
  if (existing) store.closeTab(existing.id)
  const id = store.addTab("chat", "engine-parent", { engineId: "external" })
  const sessionId = "engine-side"
  store.bindSideChat(id, sessionId)

  const modelUpdate = (value: string) => ({
    sessionUpdate: "config_option_update",
    configOptions: [
      {
        type: "select",
        id: "model",
        name: "Model",
        currentValue: value,
        options: [
          { value: "fast", name: "Fast" },
          { value: "smart", name: "Smart" },
        ],
      },
      {
        type: "select",
        id: "access",
        category: "mode",
        name: "Permissions",
        currentValue: "full-access",
        options: [{ value: "full-access", name: "Full access" }],
      },
      {
        type: "select",
        id: "mode",
        category: "mode",
        name: "Execution mode",
        currentValue: "ask",
        options: [
          { value: "ask", name: "Ask" },
          { value: "plan", name: "Plan" },
          { value: "execute", name: "Execute" },
        ],
      },
    ],
  })
  const snapshot: EngineSessionSnapshot = {
    session: {
      id: sessionId,
      engineId: "external",
      cwd: "/repo",
      createdAt: 0,
      updatedAt: 0,
    },
    events: [
      {
        seq: 1,
        createdAt: 0,
        event: { type: "session.update", update: modelUpdate("fast") },
      },
      {
        seq: 2,
        createdAt: 0,
        event: {
          type: "session.update",
          update: { sessionUpdate: "usage_update", used: 25, size: 100 },
        },
      },
    ],
    cursor: 2,
    requests: [],
    history: "observed",
  }
  const configure = Promise.withResolvers<boolean>()
  rpc.request.mockImplementation(async (method, params) => {
    if (method === "engineSession/subscribe") return { cursor: 2 }
    if (method === "session/skills") return { skills: [] }
    if (method === "engineSession/read") return snapshot
    if (method === "engineSession/configure")
      return params.configId === "model" ? configure.promise : true
    if (method === "session/elicitation/list") return { requests: [] }
    return {}
  })
  render(<Panel />)

  const picker = await screen.findByRole<HTMLButtonElement>("button", {
    name: "Select model and effort",
  })
  const user = userEvent.setup()
  const mode = screen.getByRole<HTMLButtonElement>("combobox", {
    name: "Execution mode: Ask",
  })
  mode.focus()
  await user.keyboard("{Enter}")
  expect(screen.queryByRole("option", { name: "Plan" })).toBeNull()
  await user.keyboard("{End}{Enter}")
  expect(calls("engineSession/configure")).toEqual([
    { sessionId, configId: "mode", value: "execute" },
  ])
  await user.click(picker)
  await user.click(screen.getByRole("button", { name: "Smart" }))
  expect(calls("engineSession/configure")).toEqual([
    { sessionId, configId: "mode", value: "execute" },
    { sessionId, configId: "model", value: "smart" },
  ])
  expect(picker.disabled).toBe(true)
  configure.resolve(false)
  await screen.findByText(/The engine did not accept this setting/)
  expect(picker.disabled).toBe(false)

  // A new turn may start while this pane's model list is open.
  await user.click(picker)
  const sendChange = rpc.subscribeToEngineEvents.mock.lastCall?.[0]
  if (!sendChange) throw new Error("Expected side chat engine subscription")
  act(() =>
    sendChange({
      sessionId,
      seq: 3,
      event: {
        seq: 3,
        createdAt: 1,
        event: { type: "turn.status", turnId: "running", status: "running" },
      },
    }),
  )
  expect(picker.disabled).toBe(true)
  const smart = screen.getByRole<HTMLButtonElement>("button", { name: "Smart" })
  expect(mode.disabled).toBe(true)
  expect(smart.disabled).toBe(true)
  await user.click(smart)
  expect(calls("engineSession/configure")).toHaveLength(2)
})

it("keeps inherited turns out of the side pane across edits and history resets", async () => {
  const tab = useWorkspaceStore.getState().tabs[0]
  if (!tab) throw new Error("Missing tab")
  useWorkspaceStore.getState().bindSideChat(tab.id, child)
  const mainRevert = vi.fn(async () => {})
  useSessionStore.setState({ busy: true, revertSession: mainRevert })
  const revertResponse = Promise.withResolvers<Record<string, unknown>>()
  let attempts = 0
  rpc.request.mockImplementation(async (method) => {
    if (method === "session/elicitation/list") return { requests: [] }
    if (method === "session/revert") {
      attempts += 1
      if (attempts === 1) throw new Error("Temporary revert failure")
      return revertResponse.promise
    }
    return {}
  })
  render(<Panel />)
  const emitSnapshot = (
    rolloutId: string,
    ownPrompt: string,
    ownInputId: string,
    ownReply: string,
  ) => {
    const handlers = rpc.openSessionStream.mock.calls.at(-1)?.[2]
    if (!handlers) throw new Error("Expected side stream subscription")
    act(() =>
      handlers.onSnapshot({
        session: {
          ...detail,
          rolloutId,
          inheritedThroughSeq: 3,
          latestCompletionSeq: 6,
          seq: 6,
          counts: { ...detail.counts, inputs: 2, turns: 2 },
        },
        completedTurns: [
          {
            turnId: "inherited-turn",
            inputId: "inherited-input",
            startedAt: "2026-11-01T00:00:00.000Z",
            completedAt: "2026-11-01T00:00:01.000Z",
            completionSeq: 3,
            outcome: "completed",
            activityCount: 0,
            events: [
              createEventEnvelope({
                sessionId: child,
                seq: 1,
                event: {
                  type: "input.admitted",
                  data: {
                    requestId: "req-inherited",
                    inputId: "inherited-input",
                    role: "user",
                    content: inputFixture(inputParts("Parent question")),
                  },
                },
              }),
              createEventEnvelope({
                sessionId: child,
                seq: 2,
                event: {
                  type: "item.completed",
                  data: {
                    turnId: "inherited-turn",
                    item: {
                      type: "agent_message",
                      itemId: "inherited-reply",
                      content: [{ type: "text", text: "Parent conclusion" }],
                    },
                  },
                },
              }),
              createEventEnvelope({
                sessionId: child,
                seq: 3,
                event: {
                  type: "turn.completed",
                  data: {
                    turnId: "inherited-turn",
                    outcome: { status: "completed" },
                  },
                },
              }),
            ],
          },
          {
            turnId: "own-turn",
            inputId: ownInputId,
            startedAt: "2026-11-01T00:01:00.000Z",
            completedAt: "2026-11-01T00:01:02.000Z",
            completionSeq: 6,
            outcome: "completed",
            activityCount: 0,
            events: [
              createEventEnvelope({
                sessionId: child,
                seq: 4,
                event: {
                  type: "input.admitted",
                  data: {
                    requestId: "req-own",
                    inputId: ownInputId,
                    role: "user",
                    content: inputFixture(inputParts(ownPrompt)),
                  },
                },
              }),
              createEventEnvelope({
                sessionId: child,
                seq: 5,
                event: {
                  type: "item.completed",
                  data: {
                    turnId: "own-turn",
                    item: {
                      type: "agent_message",
                      itemId: "own-reply",
                      content: [{ type: "text", text: ownReply }],
                    },
                  },
                },
              }),
              createEventEnvelope({
                sessionId: child,
                seq: 6,
                event: {
                  type: "turn.completed",
                  data: {
                    turnId: "own-turn",
                    outcome: { status: "completed" },
                  },
                },
              }),
            ],
          },
        ],
      }),
    )
  }
  emitSnapshot(
    "child-history-1",
    "Side question",
    "own-input-1",
    "Side conclusion",
  )

  const user = userEvent.setup()
  expect(screen.queryByText("Parent question")).toBeNull()
  expect(screen.queryByText("Parent conclusion")).toBeNull()

  // Main session busy state must not disable side-chat message editing.
  const editButtons = screen.getAllByRole("button", {
    name: "Edit & resubmit",
  })
  expect(editButtons).toHaveLength(1)
  expect(editButtons[0]).toHaveProperty("disabled", false)

  await user.click(screen.getByRole("button", { name: "Edit & resubmit" }))
  const editor = screen.getByRole("textbox", { name: "Edit message" })
  await pastePrompt(editor, "Refined side question", true)
  await user.click(screen.getByRole("button", { name: "Send" }))

  // Failed revert surfaces error in side chat and preserves inline draft for retry.
  expect(await screen.findByText(/Temporary revert failure/)).toBeDefined()
  expect(
    screen.getByRole("textbox", { name: "Edit message" }).textContent,
  ).toBe("Refined side question")
  expect(mainRevert).not.toHaveBeenCalled()

  // Retry succeeds, targets the side chat session, and resyncs stream when rollout changes.
  const streamsBefore = rpc.openSessionStream.mock.calls.length
  await user.click(screen.getByRole("button", { name: "Send" }))
  expect(calls("session/revert")).toHaveLength(2)
  expect(calls("session/revert")[1]).toMatchObject({
    sessionId: child,
    atInputId: "own-input-1",
    reason: "edit",
    content: inputFixture(inputParts("Refined side question")),
  })
  expect(screen.getByRole("button", { name: "Send" })).toHaveProperty(
    "disabled",
    true,
  )

  await act(async () => {
    revertResponse.resolve({
      session: { ...detail, rolloutId: "child-history-2", seq: 4 },
      historyEndSeqExclusive: 3,
    })
    await revertResponse.promise
  })
  expect(rpc.openSessionStream.mock.calls.length).toBe(streamsBefore + 1)
  emitSnapshot(
    "child-history-2",
    "Refined side question",
    "own-input-2",
    "Updated conclusion",
  )
  expect(screen.queryByRole("textbox", { name: "Edit message" })).toBeNull()
  expect(screen.getByText("Refined side question")).toBeDefined()
  expect(screen.getByText("Updated conclusion")).toBeDefined()
  expect(screen.queryByText("Parent question")).toBeNull()
  expect(screen.queryByText("Parent conclusion")).toBeNull()
})
