// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { StrictMode } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { SideChatPanel } from "../../src/gui/components/side-chat-panel.tsx"
import {
  ApiRequestError,
  type SessionStreamHandlers,
} from "../../src/gui/lib/rpc-client.ts"
import { useEngineStore } from "../../src/gui/store/engine-store.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import { useWorkspaceStore } from "../../src/gui/store/workspace-store.ts"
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

it("identifies the side chat in the empty editor without a redundant header above the composer", () => {
  const [tab] = useWorkspaceStore.getState().tabs
  if (tab?.kind !== "chat") throw new Error("Expected the side chat draft")
  useWorkspaceStore.setState({
    tabs: [{ ...tab, title: "Review the patch", draft: inputParts("") }],
  })
  render(<Panel />)
  expect(screen.queryByText("Send to side chat · Review the patch")).toBeNull()
  expect(
    screen
      .getByRole("textbox", { name: "Message side chat" })
      .getAttribute("data-placeholder"),
  ).toBe("Ask in this side chat")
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
      screen.getByRole("listbox", { name: "Files and folders" }).textContent,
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

it("lets the user capture a fresh anchor after opening without a connection", async () => {
  rpc.request.mockRejectedValueOnce(new Error("Disconnected"))
  render(<Panel />)
  const user = userEvent.setup()
  await user.click(
    await screen.findByRole("button", {
      name: "Capture current parent history",
    }),
  )
  await user.click(
    screen.getByRole("button", { name: "Send side chat message" }),
  )
  expect(calls("session/forkSide")).toMatchObject([
    { sourceSessionId: "parent", anchor },
  ])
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
    { sessionId: child, turnId: "own" },
  ])
  expect(useSessionStore.getState().selection.sessionId).toBe("parent")
})

it("loads a native side chat's historical search match into that pane", async () => {
  const tab = useWorkspaceStore.getState().tabs[0]
  if (!tab) throw new Error("Missing tab")
  useWorkspaceStore.getState().bindSideChat(tab.id, child)
  const input = createEventEnvelope({
    sessionId: child,
    seq: 1,
    event: {
      type: "input.admitted",
      data: {
        requestId: "side-history-request",
        inputId: "side-history-input",
        role: "user",
        content: inputFixture(inputParts("Earlier side message")),
      },
    },
  })
  rpc.request.mockImplementation(async (method) => {
    if (method === "session/elicitation/list") return { requests: [] }
    if (method === "session/searchOccurrences")
      return {
        data: [
          {
            turnId: "side-history-turn",
            itemId: "side-history-input",
            snippet: "Earlier side message",
            snippetMatchRange: { start: 0, end: 7 },
          },
        ],
      }
    if (method === "session/turns/list")
      return {
        view: "summary",
        rolloutId: detail.rolloutId,
        seq: 3,
        turns: [
          {
            turnId: "side-history-turn",
            completionSeq: 2,
            completedAt: "2026-11-01",
            outcome: "completed",
            activityCount: 0,
            events: [input],
          },
        ],
      }
    throw new Error(`Unexpected request ${method}`)
  })
  render(<Panel />)
  const handlers = rpc.openSessionStream.mock.calls.at(-1)?.[2]
  act(() =>
    handlers?.onSnapshot({
      session: detail,
      completedTurns: [],
      historyBefore: 3,
    }),
  )
  const editor = screen.getByRole("textbox", { name: "Message side chat" })
  editor.focus()
  fireEvent.keyDown(editor, { key: "f", metaKey: true })
  fireEvent.change(screen.getByRole("searchbox"), {
    target: { value: "Earlier" },
  })
  await waitFor(() =>
    expect(document.querySelector("[data-find-current]")?.textContent).toBe(
      "Earlier side message",
    ),
  )
  expect(calls("session/searchOccurrences")).toMatchObject([
    { sessionId: child },
  ])
  expect(calls("session/turns/list")).toMatchObject([
    {
      sessionId: child,
      rolloutId: detail.rolloutId,
      before: 3,
    },
  ])
  expect(useSessionStore.getState().selection.sessionId).toBe("parent")
})

it("refreshes an open native side search when a new input is admitted", async () => {
  const tab = useWorkspaceStore.getState().tabs[0]
  if (!tab) throw new Error("Missing tab")
  useWorkspaceStore.getState().bindSideChat(tab.id, child)
  let indexed = false
  rpc.request.mockImplementation(async (method) => {
    if (method === "session/elicitation/list") return { requests: [] }
    if (method === "session/searchOccurrences")
      return {
        data: indexed
          ? [
              {
                turnId: "new-turn",
                itemId: "new-input",
                snippet: "Searchable input",
                snippetMatchRange: { start: 0, end: 10 },
              },
            ]
          : [],
      }
    throw new Error(`Unexpected request ${method}`)
  })
  render(<Panel />)
  const handlers = rpc.openSessionStream.mock.calls.at(-1)?.[2]
  if (!handlers) throw new Error("Missing session stream")
  act(() => handlers.onSnapshot({ session: detail, completedTurns: [] }))
  const editor = screen.getByRole("textbox", { name: "Message side chat" })
  editor.focus()
  fireEvent.keyDown(editor, { key: "f", metaKey: true })
  fireEvent.change(screen.getByRole("searchbox"), {
    target: { value: "Searchable" },
  })
  await screen.findByText("No results")

  indexed = true
  act(() =>
    handlers.onEvent(
      createEventEnvelope({
        sessionId: child,
        seq: 1,
        event: {
          type: "input.admitted",
          data: {
            requestId: "new-request",
            inputId: "new-input",
            role: "user",
            content: inputFixture(inputParts("Searchable input")),
          },
        },
      }),
    ),
  )
  await screen.findByText("1 of 1")
  expect(document.querySelector("[data-find-current]")?.textContent).toBe(
    "Searchable input",
  )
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

it("shows engine context and configures the bound side chat only while idle", async () => {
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
  expect(picker.textContent).toBe("Fast")
  expect(
    screen.getByRole("button", {
      name: "Context window: 25% used, 75% remaining",
    }),
  ).toBeTruthy()
  const user = userEvent.setup()
  const mode = screen.getByRole<HTMLButtonElement>("combobox", {
    name: "Execution mode: Ask",
  })
  expect(mode.textContent).toBe("")
  expect(mode.title).toBe("Execution mode: Ask")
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

it("shows the optimistic first message and starting status for a new external side chat and restores the draft on failure", async () => {
  const created = Promise.withResolvers<EngineSessionSnapshot>()
  const parentSnapshot: EngineSessionSnapshot = {
    session: {
      id: "parent_session",
      engineId: "external",
      cwd: "/repo",
      createdAt: 0,
      updatedAt: 0,
    },
    events: [],
    cursor: 0,
    requests: [],
    history: "observed",
  }
  useEngineStore.setState({
    engines: [
      {
        id: "external",
        label: "Antigravity",
        kind: "acp",
        available: true,
        capabilities: {
          resume: false,
          load: true,
          list: false,
          fork: false,
          steer: false,
          queue: false,
          subagents: false,
          prompt: {},
        },
      },
    ],
  })
  const store = useWorkspaceStore.getState()
  const existing = store.tabs[0]
  if (existing) store.closeTab(existing.id)
  const tabId = store.addTab("chat", "parent_session", {
    engineId: "external",
    throughSeq: 1,
    cwd: "/repo",
  })
  rpc.request.mockImplementation(async (method) => {
    if (method === "engineSession/read") return parentSnapshot
    if (method === "engineSession/createSideChat") return created.promise
    if (method === "engineSession/send")
      return { status: "accepted", turnId: "side-turn" }
    if (method === "engineSession/subscribe") return { cursor: 0 }
    if (method === "session/elicitation/list") return { requests: [] }
    return {}
  })
  render(<Panel />)

  const editor = screen.getByRole("textbox", { name: "Message side chat" })
  const user = userEvent.setup()
  await user.click(editor)
  await user.keyboard("Explain this function{Enter}")

  expect(editor.textContent).toBe("")
  expect(screen.getByText("Explain this function")).toBeTruthy()
  expect(screen.getByRole("status").textContent).toContain(
    "Starting Antigravity…",
  )

  await act(async () => created.reject(new Error("Engine failed to start")))
  await screen.findByText(/Engine failed to start/)
  expect(screen.queryByRole("status")).toBeNull()
  const restored = useWorkspaceStore
    .getState()
    .tabs.find((entry) => entry.id === tabId)
  expect(restored?.kind === "chat" ? restored.draft.text : undefined).toBe(
    "Explain this function",
  )
})
