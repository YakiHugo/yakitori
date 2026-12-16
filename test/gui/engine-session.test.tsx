import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  getClientState,
  resetClientStateForTests,
  setClientState,
  writeActiveSessionRecord,
} from "../../src/gui/store/client-state-store.ts"
import { EngineSelector } from "../../src/gui/components/engine-selector.tsx"
import { EngineConversation } from "../../src/gui/components/engine-session.tsx"
import { SessionStatus } from "../../src/gui/components/session-status.tsx"
import { useSessionRead } from "../../src/gui/hooks/use-session-read.ts"
import { textInputDraft } from "../../src/gui/input-draft.ts"
import { ApiRequestError } from "../../src/gui/lib/rpc-client.ts"
import {
  cancelEngineTurn,
  clearEngineSelection,
  chooseNewEngine,
  configureEngineSession,
  initialEngineState,
  initializeEngineSessions,
  selectEngineSession,
  sendEngineInput,
  startNewEngineSession,
  useEngineStore,
} from "../../src/gui/store/engine-store.ts"
import { ApiErrorCode } from "../../src/protocol/application.ts"
import {
  useSessionStore,
  useUiOverlayStore,
} from "../../src/gui/store/renderer-stores.ts"
import { useSessionReadStore } from "../../src/gui/store/session-read-store.ts"
import { useWorkspaceStore } from "../../src/gui/store/workspace-store.ts"
import type {
  EngineDescriptor,
  EngineEvent,
  EngineSessionSnapshot,
} from "../../src/protocol/engine.ts"
import { createUserInput } from "../../src/protocol/user-input.ts"
import { externalWorkbenchSession } from "../../src/protocol/workbench.ts"
import {
  createEngineSessionProjection,
  projectEngineSession,
} from "../../src/shared/acp-execution-view.ts"
import { sidePromptPrefix } from "../../src/shared/acp-side-chat.ts"
import { pastePrompt, selectPrompt } from "./prompt-editor-helpers.ts"

const request = vi.hoisted(() => vi.fn())
const readEngineChanges = vi.hoisted(() => vi.fn())
const subscribeToEngineSessionChanges = vi.hoisted(() =>
  vi.fn<(listener: (sessionId?: string) => void) => void>(),
)
vi.mock("../../src/gui/lib/rpc-client.ts", async (original) => ({
  ...(await original<object>()),
  getAppRpcClient: () => ({
    request: (method: string, params: unknown) => {
      if (method === "session/elicitation/list")
        return Promise.resolve({ requests: [] })
      if (method === "engineSession/subscribe")
        return Promise.resolve({ cursor: 0 })
      if (method === "engineSession/unsubscribe") return Promise.resolve({})
      if (method === "engineSession/changes")
        return Promise.resolve(
          readEngineChanges(params) ?? { changes: [], watermark: 0 },
        )
      return request(method, params)
    },
    subscribeToEngineSessionChanges,
    subscribeToElicitationChanges: () => () => {},
    subscribeToEngineEvents: () => () => {},
    subscribeToEngineSummaries: () => () => {},
  }),
}))
const engine: EngineDescriptor = {
  id: "external",
  kind: "acp",
  available: true,
  label: "External Agent",
  capabilities: {
    resume: false,
    load: true,
    list: false,
    fork: false,
    steer: false,
    queue: false,
    subagents: false,
  },
}
function snapshot(events: EngineEvent[] = []): EngineSessionSnapshot {
  return {
    session: {
      id: "external_session",
      engineId: engine.id,
      cwd: "/workspace",
      createdAt: 1,
      updatedAt: 1,
    },
    events: events.map((event, index) => ({
      seq: index + 1,
      event,
      createdAt: 1,
    })),
    requests: [],
    history: "observed",
  }
}
// Rendering between deliveries must produce the same timeline as opening
// the observed transcript at that watermark, including changes to older turns.
function renderAtEachWatermark(history: EngineSessionSnapshot) {
  const projection = createEngineSessionProjection()
  for (const [index, event] of history.events.entries()) {
    projection.append([event])
    expect(projection.view(history)).toEqual(
      projectEngineSession({
        ...history,
        events: history.events.slice(0, index + 1),
      }),
    )
  }
  return projection.view(history)
}
const initialized: EngineEvent = {
  type: "session.update",
  update: { sessionUpdate: "session_initialized" },
}
const permission: EngineEvent = {
  type: "permission.requested",
  requestId: "permission",
  turnId: "turn",
  description: "Run command",
  toolCall: { rawInput: { command: "printf safe" } },
  options: [
    { id: "allow", label: "Allow once" },
    { id: "deny", label: "Reject" },
  ],
}
beforeEach(() => {
  clearEngineSelection()
  request.mockReset()
  readEngineChanges.mockReset()
  localStorage.clear()
  resetClientStateForTests()
  sessionStorage.clear()
  useEngineStore.setState({ ...initialEngineState, engines: [engine] }, true)
})
afterEach(cleanup)

describe("external engine workspace", () => {
  it.each([
    false,
    true,
  ])("keeps only an earlier unconfirmed engine send after overload (retry %s)", async (retry) => {
    const current = snapshot()
    const key = `enginePending:${current.session.id}`
    const prior = JSON.stringify({ requestId: "lost", text: "Try this" })
    if (retry) setClientState(key, prior)
    useEngineStore.setState({
      engineId: engine.id,
      sessionId: current.session.id,
      snapshot: current,
      draft: textInputDraft("Try this"),
    })
    request.mockRejectedValue(
      new ApiRequestError("Busy", undefined, undefined, -32001),
    )
    await sendEngineInput("Try this")
    expect(request).toHaveBeenCalledOnce()
    expect(useEngineStore.getState()).toMatchObject({
      error: "The server is busy. Try again in a moment.",
      draft: textInputDraft("Try this"),
      pendingRequestId: undefined,
      sending: false,
    })
    expect(getClientState(key)).toBe(retry ? prior : undefined)
  })

  it("keeps the focused editor mounted when the first input binds the draft to a session", async () => {
    const created = Promise.withResolvers<EngineSessionSnapshot>()
    const accepted = Promise.withResolvers<{
      status: "accepted"
      turnId: string
    }>()
    request.mockImplementation(async (method) => {
      if (method === "engineSession/create") return created.promise
      if (method === "engineSession/send") return accepted.promise
      if (method === "engineSession/read") return snapshot()
      if (method === "engine/list") return { engines: [engine] }
      if (method === "engine/refreshCatalog") return engine
      return {}
    })
    chooseNewEngine(engine.id)
    render(<EngineConversation />)
    const editor = screen.getByRole("textbox", { name: "Message the Mate" })
    expect(document.activeElement === editor).toBe(true)
    expect(
      editor.closest(".conversation-surface")?.hasAttribute("data-empty"),
    ).toBe(true)
    await pastePrompt(editor, "First engine prompt")
    fireEvent.keyDown(editor, { key: "Enter" })
    expect(
      screen.getByRole("textbox", { name: "Message the Mate" }) === editor,
    ).toBe(true)
    expect(document.activeElement === editor).toBe(true)
    expect(editor.textContent).toBe("")
    expect(
      editor.closest(".conversation-surface")?.hasAttribute("data-empty"),
    ).toBe(false)
    expect(screen.getByText("First engine prompt")).toBeTruthy()
    expect(screen.getByRole("status").textContent).toContain(
      "Starting External Agent…",
    )
    expect(screen.getByRole("button", { name: "Sending" })).toBeTruthy()
    expect(screen.queryByText(/Input acknowledgement is pending/)).toBeNull()
    expect(screen.queryByRole("alert")).toBeNull()
    await act(async () => created.resolve(snapshot()))
    expect(
      screen.getByRole("textbox", { name: "Message the Mate" }) === editor,
    ).toBe(true)
    expect(document.activeElement === editor).toBe(true)
    expect(
      editor.closest(".conversation-surface")?.hasAttribute("data-empty"),
    ).toBe(false)
    expect(screen.getByRole("button", { name: "Sending" })).toBeTruthy()
    expect(screen.getByRole("status").textContent).toContain(
      "Starting External Agent…",
    )
    expect(screen.queryByText(/Input acknowledgement is pending/)).toBeNull()
    expect(screen.queryByRole("alert")).toBeNull()
    await act(async () =>
      accepted.resolve({ status: "accepted", turnId: "first" }),
    )
    expect(editor.textContent).toBe("")
    expect(document.activeElement === editor).toBe(true)
    expect(
      request.mock.calls.some(
        ([method]) =>
          method === "engineSession/read" || method === "engine/list",
      ),
    ).toBe(false)
  })

  it("uses cached model-dependent draft controls and keeps text when creation rejects an explicit setting", async () => {
    const model = {
      id: "model",
      kind: "model" as const,
      label: "Model",
      value: "fast",
      options: [
        { value: "fast", label: "Fast" },
        { value: "slow", label: "Slow" },
      ],
    }
    const effort = {
      id: "thought_level",
      kind: "config" as const,
      category: "thought_level",
      value: "low",
      label: "Reasoning level",
      options: [{ value: "low", label: "Low" }],
    }
    const slow = {
      ...effort,
      value: "high",
      options: [{ value: "high", label: "High" }],
    }
    const cached = {
      ...engine,
      catalog: {
        status: "ready" as const,
        updatedAt: Date.now(),
        capabilities: engine.capabilities,
        controls: [model, effort],
        modelOptions: { fast: [effort], slow: [slow] },
        commands: [],
      },
    }
    useEngineStore.setState({ engines: [cached] })
    const changed = {
      ...cached,
      catalog: {
        ...cached.catalog,
        controls: [{ ...model, options: model.options.slice(0, 1) }, effort],
      },
    }
    request.mockImplementation(async (method, params) => {
      if (method === "engine/list") return { engines: [changed] }
      if (method === "engineSession/create" && params.config?.length)
        throw new ApiRequestError(
          "Choose another option.",
          ApiErrorCode.EngineConfigUnavailable,
          {
            configId: "model",
            value: "slow",
          },
        )
      if (method === "engineSession/create") return snapshot()
      if (method === "engineSession/send")
        return { status: "accepted", turnId: "sent" }
      throw new Error(`Unexpected ${method}`)
    })
    chooseNewEngine(engine.id)
    render(<EngineConversation />)
    const picker = screen.getByRole("button", {
      name: "Select model and effort",
    })
    expect(picker.textContent).toBe("FastLow")
    await act(async () => {
      await configureEngineSession("thought_level", "low")
      await configureEngineSession("model", "slow")
    })
    expect(picker.textContent).toBe("SlowHigh")
    expect(request.mock.calls).toEqual([])
    const editor = screen.getByRole("textbox", { name: "Message the Mate" })
    await pastePrompt(editor, "Retain this draft")
    await act(async () => fireEvent.keyDown(editor, { key: "Enter" }))
    await waitFor(() =>
      expect(screen.getByText(/Choose another option/)).toBeDefined(),
    )
    expect(editor.textContent).toBe("Retain this draft")
    expect(picker.textContent).toBe("FastLow")
    await act(async () => fireEvent.keyDown(editor, { key: "Enter" }))
    await waitFor(() => expect(editor.textContent).toBe(""))
    const creations = request.mock.calls.filter(
      ([method]) => method === "engineSession/create",
    )
    expect(creations[0]?.[1].config).toEqual([
      { configId: "model", value: "slow", explicit: true },
    ])
    expect(creations[1]?.[1].requestId).not.toBe(creations[0]?.[1].requestId)
  })

  it.each([
    "@",
    "Add context",
  ])("inserts a workspace file mention via %s", async (entryPoint) => {
    const user = userEvent.setup()
    const current = snapshot()
    request.mockImplementation(async (method, params) =>
      method === "workspace/findFiles" && params.cwd === current.session.cwd
        ? { paths: ["src/engine.ts"], truncated: false }
        : current,
    )
    await selectEngineSession(current.session)
    render(<EngineConversation />)
    const editor = screen.getByRole("textbox", { name: "Message the Mate" })
    if (entryPoint === "@") {
      await pastePrompt(editor, "@")
    } else {
      await user.click(screen.getByRole("button", { name: "Add context" }))
      expect(
        screen.queryByRole("option", { name: "Add images or PDFs" }),
      ).toBeNull()
      await user.click(
        screen.getByRole("option", { name: "Files and folders" }),
      )
    }
    await pastePrompt(editor, "engine")
    await screen.findByRole("option", { name: /engine\.ts/ })
    await user.keyboard("{Enter}")
    expect(
      editor.querySelector('[data-file-path="src/engine.ts"]'),
    ).not.toBeNull()
  })

  it("recalls observed user prompts with arrow keys and restores the unsent draft", async () => {
    const user = userEvent.setup()
    const current = snapshot(
      ["First question", "Second question"].flatMap(
        (text, index): EngineEvent[] => [
          {
            type: "input.submitted",
            requestId: `request-${index}`,
            turnId: `turn-${index}`,
            text,
          },
          { type: "turn.status", turnId: `turn-${index}`, status: "completed" },
        ],
      ),
    )
    request.mockResolvedValue(current)
    await selectEngineSession(current.session)
    render(<EngineConversation />)
    const editor = screen.getByRole("textbox", { name: "Message the Mate" })
    await pastePrompt(editor, "Unsent draft")
    await user.click(editor)
    await selectPrompt(editor, 0)
    for (const [key, expected] of [
      ["ArrowUp", "Second question"],
      ["ArrowUp", "First question"],
      ["ArrowDown", "Second question"],
      ["ArrowDown", "Unsent draft"],
    ]) {
      await user.keyboard(`{${key}}`)
      expect(editor.textContent).toBe(expected)
    }
  })

  it("deduplicates reported commands and completes them before submission", async () => {
    const user = userEvent.setup()
    const current = snapshot([
      {
        type: "session.update",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            { name: "rename", description: "Engine rename" },
            { name: "RENAME", description: "Another engine rename" },
            { name: "review", description: "Review code" },
            { name: "REVIEW", description: "Duplicate review" },
          ],
        },
      },
    ])
    request.mockImplementation(async (method) => {
      if (method === "engineSession/send")
        return { status: "accepted", turnId: "review-turn" }
      if (method === "engine/list") return { engines: [engine] }
      return current
    })
    await selectEngineSession(current.session)
    render(<EngineConversation />)
    const editor = screen.getByRole("textbox", { name: "Message the Mate" })
    await pastePrompt(editor, "/")
    const commands = within(
      screen.getByRole("listbox", { name: "Slash commands" }),
    )
    expect(commands.getAllByRole("option", { name: /rename/i })).toHaveLength(1)
    expect(commands.getAllByRole("option", { name: /review/i })).toHaveLength(1)
    await user.click(
      commands.getByRole("option", { name: "/review Review code" }),
    )
    expect(editor.textContent).toBe("/review ")
    expect(request).not.toHaveBeenCalledWith(
      "engineSession/send",
      expect.anything(),
    )
    await user.keyboard("{Enter}")
    expect(request).toHaveBeenCalledWith(
      "engineSession/send",
      expect.objectContaining({
        sessionId: current.session.id,
        text: "/review",
      }),
    )
  })

  it("dispatches a reported name shared by the workbench as a local action", async () => {
    const user = userEvent.setup()
    const current = snapshot([
      {
        type: "session.update",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "rename", description: "Engine rename" }],
        },
      },
    ])
    request.mockResolvedValue(current)
    await selectEngineSession(current.session)
    render(<EngineConversation />)
    const editor = screen.getByRole("textbox", { name: "Message the Mate" })
    await pastePrompt(editor, "/rename", true)
    await user.keyboard("{Enter}")
    expect(
      screen.getByRole("dialog", { name: "Rename conversation" }),
    ).toBeDefined()
    expect(request).not.toHaveBeenCalledWith(
      "engineSession/send",
      expect.anything(),
    )
  })

  it("keeps the model visible and offers execution modes separately from effort", async () => {
    const user = userEvent.setup()
    const configuring = Promise.withResolvers<void>()
    const controls = [
      {
        id: "profile",
        category: "model",
        name: "Model",
        currentValue: "fast",
        options: [{ value: "fast", name: "Fast" }],
      },
      {
        id: "mode",
        name: "Mode",
        currentValue: "ask",
        options: [
          { value: "ask", name: "Ask" },
          { value: "plan", name: "Plan" },
          { value: "execute", name: "Execute" },
        ],
      },
      {
        id: "think",
        category: "thought_level",
        name: "Reasoning",
        currentValue: "low",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ]
    const configEvent = (): EngineEvent => ({
      type: "session.update",
      update: {
        sessionUpdate: "config_option_update",
        configOptions: controls.map((option) => ({
          ...option,
          type: "select",
        })),
      },
    })
    const current = {
      ...snapshot([
        configEvent(),
        {
          type: "session.update",
          update: { sessionUpdate: "usage_update", used: 256, size: 1024 },
        },
      ]),
      cursor: 2,
    }
    let seq = current.cursor
    request.mockImplementation(async (method, params) => {
      if (method === "engineSession/configure") {
        const option = controls.find(({ id }) => id === params.configId)
        if (!option?.options.some(({ value }) => value === params.value))
          return false
        if (option.id === "think") await configuring.promise
        option.currentValue = params.value
        seq += 1
        readEngineChanges.mockReturnValue({
          watermark: seq,
          changes: [
            {
              sessionId: current.session.id,
              seq,
              event: { seq, event: configEvent(), createdAt: 2 },
            },
          ],
        })
        return true
      }
      return current
    })
    await selectEngineSession(current.session)
    render(<EngineConversation />)
    const send = screen.getByRole("button", { name: "Send" })
    const toolbar = send.closest(".composer-toolbar")
    if (!(toolbar instanceof HTMLElement))
      throw new Error("Expected composer toolbar")
    expect(
      within(toolbar).getByRole("button", {
        name: "Context window: 25% used, 75% remaining",
      }),
    ).toBeDefined()
    const picker = within(toolbar).getByRole<HTMLButtonElement>("button", {
      name: "Select model and effort",
    })
    const editor = screen.getByRole("textbox", { name: "Message the Mate" })
    await pastePrompt(editor, "Wait for the new settings")
    expect(send.hasAttribute("disabled")).toBe(false)
    expect(picker.textContent).toBe("FastLow")
    await user.click(picker)
    const slider = screen.getByRole("slider", { name: "Reasoning effort" })
    slider.focus()
    await user.keyboard("{ArrowRight}")
    expect(request).toHaveBeenCalledWith("engineSession/configure", {
      sessionId: current.session.id,
      configId: "think",
      value: "high",
    })
    expect(picker.disabled).toBe(true)
    expect(send.hasAttribute("disabled")).toBe(true)
    expect(slider.getAttribute("aria-disabled")).toBe("true")
    await user.keyboard("{ArrowLeft}")
    expect(
      request.mock.calls.filter(
        ([method]) => method === "engineSession/configure",
      ),
    ).toHaveLength(1)
    configuring.resolve()
    await waitFor(() => expect(picker.textContent).toBe("FastHigh"))
    expect(send.hasAttribute("disabled")).toBe(false)
    const changeModel = screen.getByRole("button", {
      name: "Select model",
    })
    expect(changeModel.textContent).toBe("HighFast")
    await user.click(changeModel)
    expect(
      screen.getByRole("button", { name: "Fast" }).getAttribute("aria-pressed"),
    ).toBe("true")
    await user.click(screen.getByRole("button", { name: "Back to effort" }))
    expect(document.activeElement).toBe(screen.getByRole("slider"))
    expect(screen.queryByRole("group", { name: "Mode" })).toBeNull()
    await user.keyboard("{Escape}")
    const mode = within(toolbar).getByRole("combobox", { name: "Mode: Ask" })
    mode.focus()
    await user.keyboard("{Enter}")
    expect(screen.queryByRole("option", { name: "Plan" })).toBeNull()
    await user.keyboard("{End}{Enter}")
    await waitFor(() => expect(mode.textContent).toBe("Execute"))
    expect(picker.textContent).toBe("FastHigh")
  })

  it("opens grouped models directly when the engine offers only a model control", async () => {
    const user = userEvent.setup()
    const current = snapshot([
      {
        type: "session.update",
        update: {
          sessionUpdate: "session_initialized",
          configOptions: [
            {
              type: "select",
              id: "model",
              name: "Model",
              currentValue: "flash",
              options: [
                { value: "flash", name: "Flash" },
                {
                  group: "premium",
                  name: "Premium",
                  options: [{ value: "pro", name: "Pro" }],
                },
              ],
            },
          ],
        },
      },
    ])
    request.mockImplementation(async (method) =>
      method === "engineSession/configure" ? true : current,
    )
    await selectEngineSession(current.session)
    render(<EngineConversation />)

    const picker = screen.getByRole("button", {
      name: "Select model and effort",
    })
    expect(picker.textContent).toBe("Flash")
    await user.click(picker)
    expect(screen.queryByRole("slider")).toBeNull()
    expect(screen.queryByRole("button", { name: "Back to effort" })).toBeNull()
    await user.click(
      within(screen.getByRole("group", { name: "Premium" })).getByRole(
        "button",
        { name: "Pro" },
      ),
    )
    expect(request).toHaveBeenCalledWith("engineSession/configure", {
      sessionId: current.session.id,
      configId: "model",
      value: "pro",
    })
  })

  it("keeps completed replies unread until their own external transcript is displayed in a focused window", () => {
    const workspace = useWorkspaceStore.getState()
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false)
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("visible")
    try {
      const completed = snapshot([
        { type: "turn.status", turnId: "first", status: "completed" },
      ])
      const current = {
        ...completed.session,
        title: "Current conversation",
        latestCompletionSeq: 1,
      }
      const other = {
        ...current,
        id: "background",
        title: "Background conversation",
      }
      useEngineStore.setState({
        engineId: engine.id,
        sessionId: current.id,
        sessions: [current, other],
        snapshot: { ...completed, session: other },
      })
      useSessionReadStore.setState({ readSeqs: {} })
      render(
        [current, other].map((entry) => (
          <button key={entry.id} type="button">
            <SessionStatus session={externalWorkbenchSession(entry)} />
            {entry.title}
          </button>
        )),
      )
      renderHook(() => useSessionRead())
      focus.mockReturnValue(true)
      act(() => window.dispatchEvent(new Event("focus")))
      expect(
        screen.getAllByRole("status", { name: "Unread result" }),
      ).toHaveLength(2)

      act(() => {
        workspace.setOpen(true)
        workspace.setExpanded(true)
        useEngineStore.setState({
          snapshot: { ...completed, session: current },
        })
      })
      expect(
        screen.getAllByRole("status", { name: "Unread result" }),
      ).toHaveLength(2)
      focus.mockReturnValue(false)
      act(() => workspace.setExpanded(false))
      expect(
        screen.getAllByRole("status", { name: "Unread result" }),
      ).toHaveLength(2)
      focus.mockReturnValue(true)
      act(() => window.dispatchEvent(new Event("focus")))
      expect(
        screen.getAllByRole("status", { name: "Unread result" }),
      ).toHaveLength(1)
      expect(
        screen.getByRole("status", { name: "Unread result" }).closest("button")
          ?.textContent,
      ).toContain(other.title)
    } finally {
      cleanup()
      useWorkspaceStore.setState(workspace, true)
      focus.mockRestore()
      visibility.mockRestore()
    }
  })

  const sameCaptionWithNewImage = createUserInput("Send this once", [
    {
      name: "review.png",
      mediaType: "image/png",
      sizeBytes: 4,
      file: { rolloutId: "draft", path: "attachments/staging/review.png" },
    },
  ])
  it.each([
    { status: "accepted", draft: "Send this once", expected: "" },
    { status: "terminal", draft: " Send this once ", expected: "" },
    { status: "accepted", draft: "Later edit", expected: "Later edit" },
    {
      status: "accepted",
      draft: sameCaptionWithNewImage,
      expected: sameCaptionWithNewImage,
    },
    { status: "rejected", draft: "Send this once", expected: "Send this once" },
    { status: "unknown", draft: "Send this once", expected: "Send this once" },
  ] as const)("reconciles a $status send receipt with the restored draft: $draft", async ({
    status,
    draft,
    expected,
  }) => {
    const response = Promise.withResolvers<{
      status: "accepted"
      turnId: string
    }>()
    let requestId = ""
    request.mockImplementation(async (method, params) => {
      if (method === "engineSession/send") {
        requestId = params.requestId
        return response.promise
      }
      return {
        ...snapshot(),
        requests: requestId
          ? [
              {
                requestId,
                input: { requestId, text: "Send this once" },
                status,
              },
            ]
          : [],
      }
    })
    const first = snapshot().session
    await selectEngineSession(first)
    useEngineStore.setState({ draft: textInputDraft("Send this once") })
    const sending = sendEngineInput("Send this once")
    useEngineStore.setState({
      draft: typeof draft === "string" ? textInputDraft(draft) : draft,
    })
    await selectEngineSession({ ...first, id: "second" })
    response.reject(new Error("Send response lost"))
    await sending
    await selectEngineSession(first)
    expect(useEngineStore.getState().draft).toEqual(
      typeof expected === "string" ? textInputDraft(expected) : expected,
    )
    expect(useEngineStore.getState().pendingRequestId).toBe(
      status === "unknown" ? requestId : undefined,
    )
  })

  it("restores each session's draft after selecting another session, starting a new session, or changing engines", async () => {
    request.mockResolvedValue(snapshot())
    const first = snapshot().session
    const second = { ...first, id: "second" }
    await selectEngineSession(first)
    useEngineStore.setState({ draft: textInputDraft("First unfinished input") })
    await selectEngineSession(second)
    expect(useEngineStore.getState().draft.text).toBe("")
    useEngineStore.setState({
      draft: textInputDraft("Second unfinished input"),
    })
    startNewEngineSession()
    expect(useEngineStore.getState().sessionId).toBeUndefined()
    expect(useSessionStore.getState().promptDraft).toBeUndefined()
    useSessionStore
      .getState()
      .setPromptDraft(textInputDraft("New external input"))
    chooseNewEngine("")
    expect(useSessionStore.getState().promptDraft?.text).toBe(
      "New external input",
    )
    chooseNewEngine(engine.id)
    expect(useSessionStore.getState().promptDraft?.text).toBe(
      "New external input",
    )
    await selectEngineSession(first)
    expect(useEngineStore.getState().draft.text).toBe("First unfinished input")
    await selectEngineSession(second)
    expect(useEngineStore.getState().draft.text).toBe("Second unfinished input")
  })

  it("uses a single new-session draft across native and external engines and clears it once sent", async () => {
    const secondEngine: EngineDescriptor = {
      ...engine,
      id: "second-external",
      label: "Second External",
    }
    useEngineStore.setState({ engines: [engine, secondEngine] })
    const created = snapshot()
    request.mockImplementation(async (method) => {
      if (method === "engineSession/create") return created
      if (method === "engineSession/send")
        return { status: "accepted", turnId: "first" }
      if (method === "engineSession/read") return created
      return {}
    })

    // Typing on a new Yakitori session is the exact same draft when switching engines.
    useSessionStore.setState({
      selection: {},
      promptDraft: textInputDraft("Single new-session prompt"),
      newSessionPrompt: textInputDraft("Single new-session prompt"),
    })
    chooseNewEngine(engine.id)
    const { unmount } = render(<EngineConversation />)
    const editor = screen.getByRole("textbox", { name: "Message the Mate" })
    expect(editor.textContent).toBe("Single new-session prompt")

    await pastePrompt(editor, " — edited")
    expect(useSessionStore.getState().promptDraft?.text).toBe(
      "Single new-session prompt — edited",
    )
    expect(useEngineStore.getState().draft.text).toBe("")

    chooseNewEngine(secondEngine.id)
    expect(useSessionStore.getState().promptDraft?.text).toBe(
      "Single new-session prompt — edited",
    )

    // Returning to Yakitori reads the same draft without copying.
    chooseNewEngine("yakitori")
    expect(useSessionStore.getState().promptDraft?.text).toBe(
      "Single new-session prompt — edited",
    )

    // Submitting on an external engine clears the single new-session draft.
    chooseNewEngine(engine.id)
    await act(async () => fireEvent.keyDown(editor, { key: "Enter" }))
    expect(useSessionStore.getState().promptDraft).toBeUndefined()
    expect(useSessionStore.getState().newSessionPrompt).toBeUndefined()
    chooseNewEngine("yakitori")
    expect(useSessionStore.getState().promptDraft).toBeUndefined()
    unmount()
  })

  it("does not let the previous editor steer a session selected before React commits navigation", async () => {
    const running = snapshot([
      { type: "turn.status", turnId: "in-progress", status: "running" },
    ])
    request.mockImplementation(async (method) =>
      method === "engineSession/send"
        ? { status: "accepted", turnId: "in-progress" }
        : running,
    )
    chooseNewEngine(engine.id)
    useSessionStore.getState().setPromptDraft(textInputDraft("New topic"))
    render(<EngineConversation />)
    const editor = screen.getByRole("textbox", { name: "Message the Mate" })
    await act(async () => {
      const selected = selectEngineSession(running.session)
      fireEvent.keyDown(editor, { key: "Enter" })
      await selected
    })
    expect(request).not.toHaveBeenCalledWith(
      "engineSession/send",
      expect.anything(),
    )
    expect(useEngineStore.getState().sessionId).toBe(running.session.id)
    expect(useSessionStore.getState().promptDraft?.text).toBe("New topic")
  })

  it("consumes a parked draft only after acceptance and preserves later edits in another session", async () => {
    const accepted = Promise.withResolvers<{
      status: "accepted"
      turnId: string
    }>()
    request.mockImplementation(async (method) =>
      method === "engineSession/send" ? accepted.promise : snapshot(),
    )
    const first = snapshot().session
    await selectEngineSession(first)
    useEngineStore.setState({ draft: textInputDraft("Send this once") })
    const sending = sendEngineInput("Send this once")
    await selectEngineSession({ ...first, id: "second" })
    useEngineStore.setState({ draft: textInputDraft("Keep this edit") })
    accepted.resolve({ status: "accepted", turnId: "sent" })
    await sending
    expect(useEngineStore.getState().draft.text).toBe("Keep this edit")
    await selectEngineSession(first)
    expect(useEngineStore.getState().draft.text).toBe("")
  })

  it.each([
    { available: false, placeholder: "Choose another model" },
    { available: true, placeholder: "Current model" },
  ])("can choose the engine default and keep a rejected draft when restoring the selected model failed (listed: $available)", async ({
    available,
    placeholder,
  }) => {
    const user = userEvent.setup()
    const current = snapshot([
      {
        type: "session.update",
        update: {
          sessionUpdate: "session_initialized",
          configOptions: [
            {
              id: "model",
              type: "select",
              name: "Model",
              currentValue: "default",
              options: [
                { value: "default", name: "Current model" },
                ...(available
                  ? [{ value: "previous", name: "Previous model" }]
                  : []),
              ],
            },
          ],
        },
      },
    ])
    const resumed = {
      ...current,
      session: { ...current.session, selectedModel: "previous" },
    }
    request.mockImplementation(async (method) => {
      if (method === "engineSession/send")
        return {
          status: "rejected",
          reason: "Could not restore the selected model.",
        }
      if (method === "engineSession/configure") return true
      return resumed
    })
    await selectEngineSession(resumed.session)
    useEngineStore.setState({ draft: textInputDraft("Keep this prompt") })
    render(<EngineConversation />)
    await user.click(screen.getByRole("button", { name: "Send" }))
    await screen.findByText(/Could not restore the selected model/)
    expect(useEngineStore.getState().draft.text).toBe("Keep this prompt")
    const model = screen.getByRole("button", {
      name: "Select model and effort",
    })
    expect(model.textContent).toContain(placeholder)
    await user.click(model)
    const defaultModel = screen.getByRole("button", { name: "Current model" })
    expect(defaultModel.getAttribute("aria-pressed")).toBe("false")
    await user.click(defaultModel)
    expect(request).toHaveBeenCalledWith("engineSession/configure", {
      sessionId: resumed.session.id,
      configId: "model",
      value: "default",
    })
  })

  it("projects the admission before an earlier observed answer without duplicating persisted chunks", () => {
    const view = projectEngineSession(
      snapshot([
        { type: "turn.status", turnId: "turn", status: "running" },
        {
          type: "session.update",
          turnId: "turn",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "answer" },
          },
        },
        {
          type: "message.delta",
          turnId: "turn",
          channel: "assistant",
          text: "answer",
        },
        { type: "turn.status", turnId: "turn", status: "completed" },
        {
          type: "input.submitted",
          requestId: "request",
          turnId: "turn",
          text: "question",
        },
      ]),
    )
    expect(view.executionView.entries).toMatchObject([
      { kind: "user_input", text: "question" },
      { kind: "assistant", text: "answer", status: "completed" },
    ])
    expect(view.permissions).toEqual([])
    expect(view.activeTurnId).toBeUndefined()
  })

  it("shows command details and actual ACP options without native-only controls", async () => {
    const user = userEvent.setup()
    const current = snapshot([
      { type: "turn.status", turnId: "turn", status: "running" },
      permission,
    ])
    useEngineStore.setState({
      engineId: engine.id,
      sessionId: current.session.id,
      snapshot: current,
    })
    request.mockImplementation(async (method) =>
      method === "engineSession/read"
        ? snapshot([
            {
              type: "permission.resolved",
              requestId: "permission",
              turnId: "turn",
              optionId: "allow",
            },
          ])
        : true,
    )
    render(<EngineConversation />)
    const response = screen.getByRole("region", { name: "Current response" })
    const approval = within(response).getByRole("group", {
      name: "Permission · Run command",
    })
    expect(approval.textContent).toContain("printf safe")
    expect(within(response).queryByText("awaiting approval")).toBeNull()
    expect(within(response).queryByText("Running")).toBeNull()
    expect(
      screen.queryByRole("button", { name: "Select model and effort" }),
    ).toBeNull()
    expect(screen.queryByRole("button", { name: "Engine settings" })).toBeNull()
    await user.click(screen.getByRole("button", { name: "Allow once" }))
    expect(request).toHaveBeenCalledWith("engineSession/respondPermission", {
      sessionId: "external_session",
      turnId: "turn",
      requestId: "permission",
      optionId: "allow",
    })
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull()
  })

  it("keeps independent foreground and background approvals pending until each engine reply", async () => {
    const current = snapshot([
      { type: "turn.status", turnId: "turn", status: "running" },
      permission,
      { type: "turn.background", turnId: "job" },
      {
        ...permission,
        turnId: "job",
        requestId: "job-approval",
        description: "Write report",
        options: [{ id: "report:only-this-file", label: "Write once" }],
      },
    ])
    useEngineStore.setState({
      engineId: engine.id,
      sessionId: current.session.id,
      snapshot: current,
    })
    const foreground = Promise.withResolvers<boolean>()
    const background = Promise.withResolvers<boolean>()
    request.mockImplementation((method, params) =>
      method === "engineSession/respondPermission"
        ? params.requestId === "job-approval"
          ? background.promise
          : foreground.promise
        : Promise.resolve(current),
    )
    render(<EngineConversation />)
    const fg = screen.getByRole("group", { name: "Permission · Run command" })
    const bg = screen.getByRole("group", { name: "Permission · Write report" })
    expect(within(fg).getByText("Current turn")).toBeTruthy()
    expect(within(bg).getByText("Background activity")).toBeTruthy()
    const first = within(fg).getByRole("button", { name: "Allow once" })
    const second = within(bg).getByRole("button", { name: "Write once" })
    fireEvent.click(first)
    fireEvent.click(second)
    fireEvent.click(first)
    expect(
      request.mock.calls
        .filter(([method]) => method === "engineSession/respondPermission")
        .map(([, params]) => params),
    ).toEqual([
      {
        sessionId: current.session.id,
        turnId: "turn",
        requestId: "permission",
        optionId: "allow",
      },
      {
        sessionId: current.session.id,
        turnId: "job",
        requestId: "job-approval",
        optionId: "report:only-this-file",
      },
    ])
    await act(async () => {
      background.resolve(false)
      await background.promise
    })
    expect(first.hasAttribute("disabled")).toBe(true)
    expect(second.hasAttribute("disabled")).toBe(false)
    await act(async () => {
      foreground.resolve(false)
      await foreground.promise
    })
  })

  it("renders background messages and approvals after a prompt ends while admitting the next prompt", () => {
    const view = renderAtEachWatermark(
      snapshot([
        { type: "turn.status", turnId: "first", status: "completed" },
        { type: "turn.background", turnId: "background" },
        {
          type: "session.update",
          turnId: "background",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Job ready" },
          },
        },
        { ...permission, turnId: "background" },
      ]),
    )
    expect(view.activeTurnId).toBeUndefined()
    expect(view.permissions).toMatchObject([
      { turnId: "background", requestId: "permission" },
    ])
    expect(view.executionView.entries).toContainEqual(
      expect.objectContaining({
        kind: "assistant",
        turnId: "background",
        text: "Job ready",
        status: "completed",
      }),
    )
  })

  it("projects Antigravity command output and file paths from raw tool payloads", () => {
    const tools = [
      {
        toolCallId: "shell",
        kind: "execute",
        title: "Run command",
        rawInput: { CommandLine: "pwd" },
        rawOutput: { output: "/project\n" },
      },
      {
        toolCallId: "read",
        kind: "read",
        rawInput: { Path: "/project/README.md" },
      },
    ]
    const view = projectEngineSession(
      snapshot(
        tools.map((tool) => ({
          type: "session.update",
          turnId: "turn",
          update: { sessionUpdate: "tool_call", status: "completed", ...tool },
        })),
      ),
    )
    expect(view.executionView.entries).toMatchObject([
      {
        kind: "tool",
        execution: { type: "command_execution", command: "pwd" },
        resultText: "/project\n",
      },
      {
        kind: "tool",
        execution: { type: "file_read", path: "/project/README.md" },
      },
    ])
  })

  it("keeps ACP text, tools, reasoning, and plans in order while a late tool update follows the next turn", () => {
    const update = (
      fields: Record<string, unknown>,
      turnId = "turn",
    ): EngineEvent => ({
      type: "session.update",
      turnId,
      update: fields,
    })
    const chunk = (channel: string, text: string) =>
      update({ sessionUpdate: channel, content: { type: "text", text } })
    const view = renderAtEachWatermark(
      snapshot([
        {
          type: "input.submitted",
          requestId: "one",
          turnId: "turn",
          text: "Check a file",
        },
        { type: "turn.status", turnId: "turn", status: "running" },
        chunk("agent_message_chunk", "Starting. "),
        update({
          sessionUpdate: "tool_call",
          toolCallId: "edit",
          title: "Edit fixture",
          kind: "edit",
          status: "in_progress",
        }),
        chunk("agent_thought_chunk", "Check the change."),
        update({
          sessionUpdate: "plan",
          entries: [{ content: "Read the fixture", status: "completed" }],
        }),
        chunk("agent_message_chunk", "The check is ready."),
        { type: "turn.status", turnId: "turn", status: "completed" },
        { type: "turn.status", turnId: "later", status: "running" },
        update(
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "edit",
            status: "completed",
            content: [
              {
                type: "diff",
                path: "fixture.txt",
                oldText: "old\n",
                newText: "new\n",
              },
            ],
          },
          "later",
        ),
      ]),
    )
    expect(view.executionView.entries).toMatchObject([
      { kind: "user_input", text: "Check a file" },
      { kind: "assistant", text: "Starting. " },
      {
        kind: "tool",
        origin: "engine",
        toolCallId: "acp:edit",
        turnId: "turn",
        state: "completed",
        execution: {
          type: "file_change",
          changes: [
            {
              path: "fixture.txt",
              diff: { text: expect.stringContaining("-old\n+new") },
            },
          ],
        },
      },
      { kind: "reasoning", text: "Check the change.", format: "raw" },
      {
        kind: "plan",
        plan: { plan: [{ step: "Read the fixture", status: "completed" }] },
      },
      { kind: "assistant", text: "The check is ready." },
    ])
    expect(view.activeTurnId).toBe("later")
  })

  it("closes an observed reasoning segment at the next message and omits elapsed time for loaded history", () => {
    const reasoning: EngineEvent = {
      type: "session.update",
      turnId: "turn",
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Checking the fixture." },
      },
    }
    const answer: EngineEvent = {
      type: "message.delta",
      turnId: "turn",
      channel: "assistant",
      text: "Ready.",
    }
    const observed = snapshot([
      { type: "turn.status", turnId: "turn", status: "running" },
      reasoning,
      answer,
    ])
    const live = {
      ...observed,
      events: observed.events.map((event, index) => ({
        ...event,
        createdAt: [1000, 2000, 4500][index] ?? event.createdAt,
      })),
    }
    const beforeAnswer = projectEngineSession({
      ...live,
      events: live.events.slice(0, -1),
    })
    expect(beforeAnswer.executionView.entries[0]).toMatchObject({
      kind: "reasoning",
      format: "raw",
      status: "streaming",
      startedAt: "1970-01-01T00:00:02.000Z",
    })
    expect(projectEngineSession(live).executionView.entries[0]).toMatchObject({
      kind: "reasoning",
      status: "completed",
      completedAt: "1970-01-01T00:00:04.500Z",
      durationMs: 2500,
    })
    const replay = projectEngineSession(
      snapshot([{ ...reasoning, replayed: true }, initialized]),
    )
    expect(replay.executionView.entries[0]).toMatchObject({
      kind: "reasoning",
      status: "completed",
    })
    expect(replay.executionView.entries[0]).not.toHaveProperty("durationMs")
  })

  it.each([
    ["completed", "interrupted"],
    ["failed", "failed"],
    ["cancelled", "interrupted"],
    ["disconnected", "interrupted"],
  ] as const)("settles an unfinished tool when the turn is %s", (status, state) => {
    const { executionView } = projectEngineSession(
      snapshot([
        { type: "turn.status", turnId: "turn", status: "running" },
        {
          type: "session.update",
          turnId: "turn",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "read",
            status: "in_progress",
            kind: "read",
            rawInput: { path: "fixture.txt" },
            locations: [{ path: "fixture.txt", line: 3 }],
            content: [
              {
                type: "content",
                content: { type: "text", text: "Partial result" },
              },
            ],
          },
        },
        {
          type: "session.update",
          turnId: "turn",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "read",
            content: [],
            locations: [
              { path: "fixture.txt", line: 3 },
              { path: "other.txt" },
            ],
          },
        },
        { type: "turn.status", turnId: "turn", status },
      ]),
    )
    const tool = executionView.entries.find((entry) => entry.kind === "tool")
    expect(tool).toMatchObject({
      state,
      resultText: "Partial result",
      execution: { input: { path: "fixture.txt" } },
      locations: [{ path: "fixture.txt", line: 3 }, { path: "other.txt" }],
    })
    expect(tool).not.toHaveProperty("streamOutput")
  })

  it("aligns a replayed tool-only turn without joining it to the next prompt", () => {
    const prompt = (text: string): EngineEvent => ({
      type: "session.update",
      replayed: true,
      update: {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text },
      },
    })
    const tool: EngineEvent = {
      type: "session.update",
      turnId: "local",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "read",
        status: "completed",
        kind: "read",
      },
    }
    const { executionView } = renderAtEachWatermark(
      snapshot([
        {
          type: "input.submitted",
          requestId: "local-request",
          turnId: "local",
          text: "Read only",
        },
        tool,
        { type: "turn.status", turnId: "local", status: "completed" },
        prompt("Read only"),
        { ...tool, replayed: true },
        prompt("Another prompt"),
        initialized,
      ]),
    )
    expect(executionView.entries).toMatchObject([
      { kind: "user_input", text: "Read only", inputId: "local-request" },
      { kind: "tool", turnId: "local" },
      { kind: "user_input", text: "Another prompt" },
    ])
  })

  it("keeps the observed turn in its newest position when stateless replies repeat", () => {
    const replay = (sessionUpdate: string, text: string): EngineEvent => ({
      type: "session.update",
      replayed: true,
      update: { sessionUpdate, content: { type: "text", text } },
    })
    const { executionView } = projectEngineSession(
      snapshot([
        {
          type: "input.submitted",
          requestId: "observed",
          turnId: "local",
          text: "Again",
        },
        {
          type: "message.delta",
          channel: "assistant",
          turnId: "local",
          text: "OK",
        },
        { type: "turn.status", turnId: "local", status: "completed" },
        replay("user_message_chunk", "Again"),
        replay("agent_message_chunk", "OK"),
        replay("user_message_chunk", "Again"),
        replay("agent_message_chunk", "OK"),
        initialized,
      ]),
    )
    expect(executionView.entries).toMatchObject([
      {
        kind: "user_input",
        text: "Again",
        inputId: expect.stringMatching(/^acp:replay:/u),
      },
      { kind: "assistant", text: "OK" },
      { kind: "user_input", text: "Again", inputId: "observed" },
      { kind: "assistant", text: "OK", turnId: "local" },
    ])
  })

  it("prefers an exact replay message ID over a later identical reply without an ID", () => {
    const prompt = (messageId?: string) => ({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "Again" },
      ...(messageId === undefined ? {} : { messageId }),
    })
    const answer = {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "OK" },
    }
    const wireId = "stable-message"
    const { executionView } = projectEngineSession(
      snapshot([
        {
          type: "input.submitted",
          requestId: "observed",
          turnId: "local",
          text: "Again",
        },
        { type: "session.update", turnId: "local", update: prompt(wireId) },
        { type: "session.update", turnId: "local", update: answer },
        { type: "turn.status", turnId: "local", status: "completed" },
        ...[prompt(wireId), answer, prompt(), answer].map(
          (update): EngineEvent => ({
            type: "session.update",
            replayed: true,
            update,
          }),
        ),
        initialized,
      ]),
    )
    expect(
      executionView.entries
        .filter((entry) => entry.kind === "user_input")
        .map(({ inputId }) => inputId),
    ).toEqual(["observed", expect.stringMatching(/^acp:replay:/u)])
  })

  it("reconciles split side prompt replay when its authored receipt arrives later", () => {
    const requestId = "promoted-side-turn"
    const text = "Which file is relevant?"
    const prefix = sidePromptPrefix(
      requestId,
      {
        sourceSessionId: "parent",
        throughSeq: 3,
        summary: "Parent-only content",
      },
      [],
    )
    const history = snapshot([
      { type: "input.submitted", requestId, turnId: "observed", text },
      { type: "turn.status", turnId: "observed", status: "completed" },
      ...[prefix.slice(0, 12), prefix.slice(12), text].map(
        (chunk): EngineEvent => ({
          type: "session.update",
          replayed: true,
          update: {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text: chunk },
          },
        }),
      ),
      {
        type: "session.update",
        replayed: true,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The replay has a different answer" },
        },
      },
      initialized,
    ])
    const projection = createEngineSessionProjection()
    projection.append(history.events)
    expect(
      projection
        .view(history)
        .executionView.entries.filter((entry) => entry.kind === "user_input"),
    ).toHaveLength(2)

    const effective = {
      ...history,
      requests: [
        { requestId, input: { text, requestId }, status: "terminal" as const },
      ],
    }
    expect(projection.view(effective).executionView.entries).toMatchObject([
      { kind: "user_input", inputId: requestId, text },
    ])
    expect(projectEngineSession(effective)).toEqual(projection.view(effective))
  })

  it("adds missing loaded history and keeps the already observed turns once", () => {
    const replay = (channel: string, text: string): EngineEvent => ({
      type: "session.update",
      replayed: true,
      update: { sessionUpdate: channel, content: { type: "text", text } },
    })
    const loaded: EngineEvent[] = [
      replay("user_message_chunk", "Older prompt"),
      replay("agent_message_chunk", "Older answer"),
      replay("user_message_chunk", "Observed prompt"),
      replay("agent_message_chunk", "Observed answer"),
      initialized,
    ]
    const view = projectEngineSession(
      snapshot([
        {
          type: "input.submitted",
          requestId: "request",
          turnId: "observed",
          text: "Observed prompt",
        },
        {
          type: "message.delta",
          turnId: "observed",
          channel: "assistant",
          text: "Observed answer",
        },
        { type: "turn.status", turnId: "observed", status: "completed" },
        ...loaded,
        ...loaded,
      ]),
    )
    expect(view.executionView.entries).toMatchObject([
      { kind: "user_input", text: "Older prompt" },
      { kind: "assistant", text: "Older answer", status: "completed" },
      { kind: "user_input", text: "Observed prompt", inputId: "request" },
      { kind: "assistant", text: "Observed answer" },
    ])
  })

  it("keeps the turn active after cancel acknowledgement until a terminal snapshot", async () => {
    const running = snapshot([
      { type: "turn.status", turnId: "turn", status: "running" },
    ])
    useEngineStore.setState({
      engineId: engine.id,
      sessionId: running.session.id,
      snapshot: running,
    })
    request.mockImplementation(async (method) =>
      method === "engineSession/cancel" ? { status: "requested" } : running,
    )
    await cancelEngineTurn("turn")
    expect(useEngineStore.getState().stopping).toBe(true)
    const observed = useEngineStore.getState().snapshot
    if (!observed) throw new Error("Expected an observed snapshot")
    expect(projectEngineSession(observed).activeTurnId).toBe("turn")
    render(<EngineConversation />)
    expect(
      (
        screen.getByRole("button", {
          name: "Stopping",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true)
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull()
    const finished = snapshot([
      { type: "turn.status", turnId: "turn", status: "cancelled" },
    ])
    request.mockResolvedValue(finished)
    await act(() => selectEngineSession(finished.session))
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy()
  })

  it("Escape in the engine composer interrupts its addressed turn and preserves the draft", async () => {
    const running = snapshot([
      { type: "turn.status", turnId: "turn", status: "running" },
    ])
    useEngineStore.setState({
      engineId: engine.id,
      sessionId: running.session.id,
      snapshot: running,
    })
    request.mockImplementation(async (method) =>
      method === "engineSession/cancel" ? { status: "requested" } : running,
    )
    render(<EngineConversation />)
    const user = userEvent.setup()
    const editor = screen.getByRole("textbox")
    await user.click(editor)
    await user.keyboard("next question")
    fireEvent.keyDown(editor, { key: "Escape", keyCode: 27 })
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("engineSession/cancel", {
        sessionId: "external_session",
        turnId: "turn",
      }),
    )
    expect(editor.textContent).toContain("next question")
    expect(screen.getByRole("button", { name: "Stopping" })).toHaveProperty(
      "disabled",
      true,
    )
  })

  it("does not carry an interrupt into the next active engine turn", async () => {
    const running = snapshot([
      { type: "turn.status", turnId: "turn", status: "running" },
    ])
    useEngineStore.setState({
      engineId: engine.id,
      sessionId: running.session.id,
      snapshot: running,
    })
    const next = snapshot([
      { type: "turn.status", turnId: "turn", status: "cancelled" },
      { type: "turn.status", turnId: "next", status: "running" },
    ])
    request.mockImplementation(async (method) =>
      method === "engineSession/cancel" ? { status: "requested" } : next,
    )
    await cancelEngineTurn("turn")
    expect(useEngineStore.getState().stopping).toBe(false)
    await cancelEngineTurn("turn")
    expect(
      request.mock.calls.filter(
        ([method]) => method === "engineSession/cancel",
      ),
    ).toHaveLength(1)
    await cancelEngineTurn("next")
    expect(request).toHaveBeenCalledWith("engineSession/cancel", {
      sessionId: running.session.id,
      turnId: "next",
    })
  })

  it("a late cancel acknowledgement does not refresh a different engine selection", async () => {
    const running = snapshot([
      { type: "turn.status", turnId: "turn", status: "running" },
    ])
    useEngineStore.setState({
      engineId: engine.id,
      sessionId: running.session.id,
      snapshot: running,
    })
    let acknowledge!: () => void
    request.mockImplementation(async (method) => {
      if (method === "engineSession/cancel")
        await new Promise<void>((resolve) => {
          acknowledge = resolve
        })
      return running
    })
    const cancelling = cancelEngineTurn("turn")
    chooseNewEngine("another_engine")
    acknowledge()
    await cancelling
    expect(request).not.toHaveBeenCalledWith(
      "engineSession/read",
      expect.anything(),
    )
    expect(useEngineStore.getState().engineId).toBe("another_engine")
    expect(useEngineStore.getState().stopping).toBe(false)
  })

  it("allows retry after an engine interrupt fails", async () => {
    const running = snapshot([
      { type: "turn.status", turnId: "turn", status: "running" },
    ])
    useEngineStore.setState({
      engineId: engine.id,
      sessionId: running.session.id,
      snapshot: running,
    })
    request.mockRejectedValueOnce(new Error("cancel unavailable"))
    await cancelEngineTurn("turn")
    expect(useEngineStore.getState().stopping).toBe(false)
    expect(useEngineStore.getState().error).toContain("cancel unavailable")
    request.mockImplementation(async (method) =>
      method === "engineSession/cancel" ? { status: "requested" } : running,
    )
    await cancelEngineTurn("turn")
    expect(useEngineStore.getState().stopping).toBe(true)
  })

  it("offers setup with only Yakitori and keeps unavailable engines out of the rotation", async () => {
    const native = {
      ...engine,
      id: "yakitori",
      kind: "native" as const,
      label: "Yakitori",
    }
    useEngineStore.setState({ engines: [native] })
    render(<EngineSelector />)
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "Add engine" }))
    expect(useUiOverlayStore.getState().settingsSection).toBe("engines")
    act(() => {
      useUiOverlayStore.getState().closeSettings()
      useEngineStore.setState({
        engines: [
          native,
          { ...engine, id: "gone", label: "Old agent", available: false },
          engine,
        ],
      })
    })
    expect(
      screen.queryByRole("button", { name: "Switch to Old agent" }),
    ).toBeNull()
    await user.click(
      screen.getByRole("button", { name: "Switch to External Agent" }),
    )
    expect(useEngineStore.getState().engineId).toBe(engine.id)
    await user.click(
      screen.getByRole("combobox", { name: "New session engine" }),
    )
    expect(
      screen
        .getByRole("option", { name: "Old agent (unavailable)" })
        .getAttribute("aria-disabled"),
    ).toBe("true")
  })

  it("does not create a native session when switching engine or selecting external history", async () => {
    const createNative = vi.fn()
    useSessionStore.setState({ createSession: createNative })
    render(<EngineSelector />)
    const user = userEvent.setup()
    await user.click(
      screen.getByRole("combobox", { name: "New session engine" }),
    )
    await user.click(screen.getByRole("option", { name: engine.label }))
    expect(createNative).not.toHaveBeenCalled()
    request.mockResolvedValue(snapshot())
    await selectEngineSession(snapshot().session)
    expect(createNative).not.toHaveBeenCalled()
    expect(useEngineStore.getState().sessionId).toBe("external_session")
  })

  it("clears native running state when switching back from an external draft", () => {
    const app = useSessionStore.getState()
    useSessionStore.setState({
      selection: { sessionId: "native" },
      execution: { ...app.execution, activeTurnId: "native_turn" },
    })
    chooseNewEngine("external")
    chooseNewEngine("")
    expect(useSessionStore.getState().selection).toEqual({})
    expect(useSessionStore.getState().execution.activeTurnId).toBeUndefined()
    expect(useSessionStore.getState().sessionSkills).toEqual([])
  })

  it("an older send response cannot erase a newer durable admission marker", async () => {
    const responses: ((value: {
      status: "accepted"
      turnId: string
    }) => void)[] = []
    const receipts: string[] = []
    request.mockImplementation(async (method, params) => {
      if (method === "engineSession/send") {
        receipts.push(params.requestId)
        return new Promise((resolve) => responses.push(resolve))
      }
      if (method === "engine/list") return { engines: [engine] }
      return {
        ...snapshot(),
        requests: receipts.map((requestId) => ({
          requestId,
          input: { requestId, text: "once" },
          status: "terminal",
          turnId: "finished",
        })),
      }
    })
    useEngineStore.setState({
      engineId: engine.id,
      sessionId: "external_session",
      snapshot: snapshot(),
    })
    const first = sendEngineInput("once")
    await selectEngineSession(snapshot().session)
    const second = sendEngineInput("twice")
    expect(receipts).toHaveLength(2)
    responses[0]?.({ status: "accepted", turnId: "first" })
    await first
    expect(
      JSON.parse(getClientState("enginePending:external_session") ?? "{}"),
    ).toMatchObject({ requestId: receipts[1], text: "twice" })
    expect(useEngineStore.getState().pendingRequestId).toBe(receipts[1])
    responses[1]?.({ status: "accepted", turnId: "second" })
    await second
    expect(getClientState("enginePending:external_session")).toBeUndefined()
  })

  it("recovers an unadmitted input after a reload and only resends on explicit submission", async () => {
    setClientState(
      "enginePending:external_session",
      JSON.stringify({
        requestId: "not-yet-admitted",
        text: "Recover this input",
        mode: "queue",
      }),
    )
    request.mockImplementation(async (method) => {
      if (method === "engineSession/read") return snapshot()
      if (method === "engineSession/send")
        return { status: "accepted", turnId: "retried" }
      throw new Error(`Unexpected ${method}`)
    })
    await selectEngineSession(snapshot().session)
    expect(useEngineStore.getState().draft.text).toBe("Recover this input")
    expect(useEngineStore.getState().pendingRequestId).toBeUndefined()
    expect(
      request.mock.calls.some(([method]) => method === "engineSession/send"),
    ).toBe(false)
    await sendEngineInput("Recover this input")
    expect(request).toHaveBeenCalledWith("engineSession/send", {
      requestId: "not-yet-admitted",
      sessionId: "external_session",
      text: "Recover this input",
      mode: "queue",
    })
    expect(getClientState("enginePending:external_session")).toBeUndefined()
  })

  it("offers an interrupted first input after reload and retries its creation only when restored", async () => {
    const creations: string[] = []
    let loseResponse = true
    request.mockImplementation(async (method, params) => {
      if (method === "engine/refreshCatalog") return engine
      if (method === "engineSession/create") {
        creations.push(params.requestId)
        if (loseResponse) throw new Error("Connection closed after create")
        return snapshot()
      }
      if (method === "engineSession/send")
        return { status: "accepted", turnId: "turn" }
      if (method === "engine/list") return { engines: [engine] }
      return snapshot()
    })
    const project = { projectId: "project_a" }
    useSessionStore.setState({ promptDraft: undefined, promptExcerpts: [] })
    chooseNewEngine(engine.id, project)
    await sendEngineInput("once")
    expect(useEngineStore.getState().error).toMatch(/closed after create/)
    // A reload loses renderer memory but keeps this window's session storage.
    useEngineStore.setState({ ...initialEngineState, engines: [engine] }, true)
    useSessionStore.setState({ promptDraft: undefined, promptExcerpts: [] })
    chooseNewEngine(engine.id, project)
    const ui = render(<EngineConversation />)
    const editor = screen.getByRole("textbox", { name: "Message the Mate" })
    expect(editor.textContent).toBe("")
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Restore draft" }))
    expect(editor.textContent).toBe("once")
    expect(creations).toHaveLength(1)
    loseResponse = false
    await act(async () => fireEvent.keyDown(editor, { key: "Enter" }))
    ui.unmount()
    expect(useEngineStore.getState().sessionId).toBe(snapshot().session.id)
    expect(creations[0]).toMatch(/^request_/)
    expect(creations[1]).toBe(creations[0])
    loseResponse = true
    startNewEngineSession(project)
    expect(useEngineStore.getState().recoveries).toEqual([])
    await sendEngineInput("next")
    expect(creations[2]).not.toBe(creations[0])
    startNewEngineSession(project)
    await sendEngineInput("fresh")
    expect(creations[3]).not.toBe(creations[2])
  })

  it("completes the first send in the background when the user navigates away during create", async () => {
    let complete: ((value: EngineSessionSnapshot) => void) | undefined
    request.mockImplementation((method) => {
      if (method === "engine/refreshCatalog") return Promise.resolve(engine)
      if (method === "engineSession/send")
        return Promise.resolve({ status: "accepted", turnId: "turn" })
      return new Promise<EngineSessionSnapshot>((resolve) => {
        complete = resolve
      })
    })
    chooseNewEngine("external")
    const pending = sendEngineInput("hello")
    chooseNewEngine("")
    complete?.(snapshot())
    await pending
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "engine/refreshCatalog",
      "engineSession/create",
      "engineSession/send",
    ])
    expect(useEngineStore.getState().engineId).toBeUndefined()
    expect(useEngineStore.getState().sessionId).toBeUndefined()
  })

  it("allows a fresh prompt after restoring an admitted turn whose completion was lost", async () => {
    const interrupted = {
      ...snapshot([
        { type: "turn.status", turnId: "previous", status: "disconnected" },
      ]),
      requests: [
        {
          requestId: "old",
          input: { requestId: "old", text: "First task" },
          status: "unknown",
          turnId: "previous",
        },
      ],
    } satisfies EngineSessionSnapshot
    useEngineStore.setState({
      engineId: engine.id,
      sessionId: interrupted.session.id,
      draft: textInputDraft("First task"),
    })
    setClientState("enginePending:external_session", "old")
    request.mockImplementation(async (method) => {
      if (method === "engineSession/send")
        return { status: "accepted", turnId: "next" }
      if (method === "engine/list") return { engines: [engine] }
      return interrupted
    })
    await selectEngineSession(interrupted.session)
    expect(getClientState("enginePending:external_session")).toBeUndefined()
    expect(useEngineStore.getState().draft.text).toBe("")
    render(<EngineConversation />)
    const user = userEvent.setup()
    await user.type(screen.getByRole("textbox"), "New task")
    await user.click(screen.getByRole("button", { name: "Send" }))
    await waitFor(() => expect(useEngineStore.getState().draft.text).toBe(""))
    expect(
      request.mock.calls.filter(([method]) => method === "engineSession/send"),
    ).toEqual([
      [
        "engineSession/send",
        {
          sessionId: interrupted.session.id,
          requestId: expect.stringMatching(/^request_/),
          text: "New task",
        },
      ],
    ])
    expect(
      screen.getByText(
        "The engine accepted this input. Its final outcome is unknown.",
      ),
    ).toBeTruthy()
  })

  it.each([
    "pending",
    "unknown",
  ] as const)("blocks duplicate input from another client while delivery is %s", async (status) => {
    const observed = {
      ...snapshot(),
      requests: [
        {
          requestId: "old",
          input: { requestId: "old", text: "First task" },
          status,
        },
      ],
    }
    useEngineStore.setState({
      engineId: engine.id,
      sessionId: observed.session.id,
      snapshot: observed,
      draft: textInputDraft("First task"),
    })
    render(<EngineConversation />)
    await sendEngineInput("First task")
    expect(
      request.mock.calls.filter(([method]) => method === "engineSession/send"),
    ).toHaveLength(0)
    if (status === "pending") {
      expect(screen.queryByRole("alert")).toBeNull()
      expect(screen.queryByRole("status")).toBeNull()
      expect(screen.getByRole("button", { name: "Sending" })).toHaveProperty(
        "disabled",
        true,
      )
    } else {
      expect(screen.getByRole("alert").textContent).toContain(
        "The engine's outcome is unknown.",
      )
      expect(screen.getByRole("button", { name: "Send" })).toHaveProperty(
        "disabled",
        true,
      )
    }
  })

  it("retains an unknown send receipt and refuses an accidental duplicate", async () => {
    useEngineStore.setState({
      engineId: engine.id,
      sessionId: "external_session",
      snapshot: snapshot(),
    })
    let admission: EngineSessionSnapshot["requests"][number] | undefined
    request.mockImplementation(async (method, params) => {
      if (method === "engineSession/send") {
        admission = {
          requestId: params.requestId,
          input: { requestId: params.requestId, text: params.text },
          status: "unknown",
        }
        throw new Error("Connection lost")
      }
      return { ...snapshot(), requests: admission ? [admission] : [] }
    })
    await sendEngineInput("do once")
    expect(useEngineStore.getState().pendingRequestId).toMatch(/^request_/)
    await sendEngineInput("do once")
    expect(
      request.mock.calls.filter(([method]) => method === "engineSession/send"),
    ).toHaveLength(1)
    expect(
      JSON.parse(getClientState("enginePending:external_session") ?? "{}"),
    ).toMatchObject({ requestId: admission?.requestId, text: "do once" })
  })
  it("restores the saved external session ahead of a different first workbench row", async () => {
    const saved = snapshot()
    const first = { ...saved.session, id: "most_recent" }
    writeActiveSessionRecord({ kind: "engine", sessionId: saved.session.id })
    request.mockImplementation(async (method) => {
      if (method === "engineSession/list")
        return { sessions: [first, saved.session] }
      if (method === "engine/list") return { engines: [engine] }
      return saved
    })
    await initializeEngineSessions(first)
    expect(useEngineStore.getState().sessionId).toBe(saved.session.id)
    expect(
      request.mock.calls.filter(([method]) => method === "engineSession/read"),
    ).toEqual([["engineSession/read", { sessionId: saved.session.id }]])
  })

  it("uses pushed catalog refreshes without requesting the engine list after sending", async () => {
    const initial = Promise.withResolvers<{ engines: EngineDescriptor[] }>()
    const history = snapshot()
    let listing = initial.promise
    request.mockImplementation(async (method) => {
      if (method === "engine/list") return listing
      if (method === "engineSession/list")
        return { sessions: [history.session] }
      if (method === "engineSession/read") return history
      if (method === "engineSession/send")
        return { status: "accepted", turnId: "next" }
      throw new Error(`Unexpected ${method}`)
    })
    writeActiveSessionRecord({ kind: "engine", sessionId: history.session.id })
    const boot = initializeEngineSessions()
    const changed = subscribeToEngineSessionChanges.mock.lastCall?.[0]
    if (!changed) throw new Error("Missing catalog subscription")
    listing = Promise.resolve({
      engines: [{ ...engine, label: "Updated engine" }],
    })
    changed()
    await vi.waitFor(() =>
      expect(useEngineStore.getState().sessionId).toBe(history.session.id),
    )
    initial.resolve({ engines: [engine] })
    await boot
    expect(useEngineStore.getState().engines[0]?.label).toBe("Updated engine")

    request.mockClear()
    await sendEngineInput("next")
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "engineSession/send",
    ])
    listing = Promise.resolve({ engines: [{ ...engine, available: false }] })
    changed()
    await vi.waitFor(() =>
      expect(useEngineStore.getState().engines[0]?.available).toBe(false),
    )
    expect(useEngineStore.getState().engines[0]?.available).toBe(false)
    expect(useEngineStore.getState().sessionId).toBe(history.session.id)
  })

  it("executes workbench commands during an active external turn while configuration stays disabled", async () => {
    const running = snapshot([
      {
        type: "session.update",
        update: {
          sessionUpdate: "session_initialized",
          modes: {
            currentModeId: "ask",
            availableModes: [
              { id: "ask", name: "Ask" },
              { id: "execute", name: "Execute" },
            ],
          },
        },
      },
      { type: "turn.status", turnId: "turn", status: "running" },
    ])
    request.mockImplementation(async (method) => {
      if (method === "engineSession/read") return running
      if (method === "engineSession/warm") return {}
      if (method === "provider/configuration/read") return { providers: [] }
      throw new Error(`Unexpected ${method}`)
    })
    const workspace = useWorkspaceStore.getState()
    try {
      await selectEngineSession(running.session)
      workspace.setSession(running.session.id)
      render(<EngineConversation />)
      expect(
        screen.getByRole<HTMLButtonElement>("combobox", { name: "Mode: Ask" })
          .disabled,
      ).toBe(true)
      const editor = screen.getByRole("textbox", { name: "Message the Mate" })
      await pastePrompt(editor, "/usage")
      fireEvent.keyDown(editor, { key: "Enter" })
      expect(useUiOverlayStore.getState().settingsSection).toBe("subscriptions")
      await pastePrompt(editor, "/side")
      fireEvent.keyDown(editor, { key: "Enter" })
      if (editor.textContent) fireEvent.keyDown(editor, { key: "Enter" })
      expect(useWorkspaceStore.getState().tabs).toContainEqual(
        expect.objectContaining({
          kind: "chat",
          sourceSessionId: running.session.id,
        }),
      )
      expect(
        request.mock.calls.some(([method]) => method === "engineSession/send"),
      ).toBe(false)
    } finally {
      useUiOverlayStore.getState().closeSettings()
      useWorkspaceStore.setState(workspace, true)
    }
  })

  it("warms a selected history session once the user starts typing", async () => {
    request.mockImplementation(async (method) => {
      if (method === "engineSession/read") return snapshot()
      if (method === "engineSession/warm") return {}
      throw new Error(`Unexpected ${method}`)
    })
    await selectEngineSession(snapshot().session)
    render(<EngineConversation />)
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "engineSession/read",
    ])
    await userEvent.type(
      screen.getByRole("textbox", { name: "Message the Mate" }),
      "next",
    )
    expect(
      request.mock.calls.filter(([method]) => method === "engineSession/warm"),
    ).toEqual([["engineSession/warm", { sessionId: snapshot().session.id }]])
  })

  it("acknowledges and dismisses an unknown outcome notice and unlocks a blocked composer", async () => {
    const blocked: EngineSessionSnapshot = {
      ...snapshot(),
      requests: [
        {
          requestId: "req_blocked",
          input: { requestId: "req_blocked", text: "Blocked prompt" },
          status: "unknown",
        },
        {
          requestId: "req_interrupted",
          input: { requestId: "req_interrupted", text: "Interrupted prompt" },
          status: "unknown",
          turnId: "turn_prev",
        },
      ],
    }
    const acknowledged = new Set<string>()
    request.mockImplementation(async (method, params) => {
      if (method === "engineSession/acknowledgeRequest") {
        acknowledged.add((params as { requestId: string }).requestId)
        return true
      }
      return {
        ...blocked,
        requests: blocked.requests.map((entry) =>
          acknowledged.has(entry.requestId)
            ? { ...entry, acknowledged: true as const }
            : entry,
        ),
      }
    })
    useEngineStore.setState({
      engineId: engine.id,
      sessionId: blocked.session.id,
      snapshot: blocked,
      pendingRequestId: "req_blocked",
    })
    setClientState("enginePending:external_session", "req_blocked")
    render(<EngineConversation />)
    const user = userEvent.setup()

    expect(
      screen.getByText(
        "The engine's outcome is unknown. This input will not be sent again automatically.",
      ),
    ).toBeTruthy()
    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty(
      "disabled",
      true,
    )

    // Unlock the unknown receipt without turnId.
    await user.click(screen.getByRole("button", { name: "Continue typing" }))
    await waitFor(() =>
      expect(
        screen.queryByText(
          "The engine's outcome is unknown. This input will not be sent again automatically.",
        ),
      ).toBeNull(),
    )
    expect(useEngineStore.getState().pendingRequestId).toBeUndefined()
    expect(getClientState("enginePending:external_session")).toBeUndefined()

    // Dismiss the remaining unknown receipt with turnId.
    await user.click(screen.getByRole("button", { name: "Dismiss" }))
    await waitFor(() =>
      expect(
        screen.queryByText(
          "The engine accepted this input. Its final outcome is unknown.",
        ),
      ).toBeNull(),
    )
    expect(
      request.mock.calls.filter(
        ([method]) => method === "engineSession/acknowledgeRequest",
      ),
    ).toEqual([
      [
        "engineSession/acknowledgeRequest",
        { sessionId: blocked.session.id, requestId: "req_blocked" },
      ],
      [
        "engineSession/acknowledgeRequest",
        { sessionId: blocked.session.id, requestId: "req_interrupted" },
      ],
    ])
  })

  it("lets the user dismiss an engine error and clears stale errors on snapshot refresh", async () => {
    useEngineStore.setState({
      engineId: engine.id,
      sessionId: "external_session",
      snapshot: snapshot(),
      error: "Transient engine failure",
    })
    render(<EngineConversation />)
    const user = userEvent.setup()
    expect(screen.getByText("Transient engine failure")).toBeTruthy()
    await user.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(screen.queryByText("Transient engine failure")).toBeNull()
    expect(useEngineStore.getState().error).toBeUndefined()
  })
})
