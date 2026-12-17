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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createUserInput, type InputDraft } from "../../src/core/user-input.ts"
import { Composer } from "../../src/gui/components/composer.tsx"
import { skillMentionText } from "../../src/gui/components/prompt-document.ts"
import {
  createExecutionViewState,
  prependExecutionHistory,
  reduceExecutionView,
} from "../../src/gui/execution-view.ts"
import { ConversationScrollContext } from "../../src/gui/hooks/conversation-scroll-context.ts"
import { rememberGoalReviewer } from "../../src/gui/lib/goal-reviewer.ts"
import { ApiRequestError } from "../../src/gui/lib/rpc-client.ts"
import { getClientState } from "../../src/gui/store/client-state-store.ts"
import {
  defaultPreferences,
  usePreferencesStore,
} from "../../src/gui/store/preferences-store.ts"
import {
  useProvidersStore,
  useSessionStore,
  useUiOverlayStore,
} from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import { removeThreadScope } from "../../src/gui/store/thread-scope-store.ts"
import {
  selectWorkspacePresentation,
  useWorkspaceStore,
} from "../../src/gui/store/workspace-store.ts"
import {
  createEventEnvelope,
  EventType,
  type InputContent,
  InputRole,
} from "../../src/kernel/events.ts"
import type { SessionSidebar } from "../../src/protocol/sidebar.ts"
import type { ApiSessionDetail } from "../../src/server/protocol.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"
import { FakeRpcClient } from "./fake-rpc-client.ts"
import { inputParts } from "./input-fixtures.ts"
import { pastePrompt, selectPrompt } from "./prompt-editor-helpers.ts"

const fakeRef = vi.hoisted(() => ({
  current: undefined as unknown as FakeRpcClient,
}))

vi.mock("../../src/gui/lib/rpc-client.ts", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../src/gui/lib/rpc-client.ts")>()
  return {
    ...original,
    getAppRpcClient: () => fakeRef.current,
  }
})

beforeEach(() => {
  usePreferencesStore.setState(defaultPreferences)
  fakeRef.current = new FakeRpcClient()
  fakeRef.current.respond = (method, params) => {
    if (method === "userPreference/write") {
      return { userPreference: params }
    }
    throw new ApiRequestError("not found", "not_found")
  }
  useSessionStore.setState(createInitialSessionState())
  Object.defineProperty(window, "yakitoriDesktop", {
    configurable: true,
    value: {
      pickAttachments: vi.fn(async () => ({ selectionId: "selection_1" })),
      importPickedAttachments: vi.fn(async () => [draftImage("high")]),
      discardPickedAttachments: vi.fn(async () => {}),
      importAttachmentFiles: vi.fn(async () => [draftImage("high")]),
      discardDraftAttachments: vi.fn(async () => {}),
      openFile: vi.fn(async () => {}),
      openUrl: vi.fn(async () => {}),
    },
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe("composer", () => {
  it("keeps an explicit effort and blocks the unavailable image combination before admission", async () => {
    setTestRendererState({
      selection: { sessionId: "session_1" },
      modelSelections: {
        session_1: { provider: "vendor", model: "shared", effort: "low" },
      },
      providers: [
        {
          name: "vendor",
          models: [
            {
              id: "shared",
              instructionProfileId: "default",
              efforts: ["low", "high"],
              inputModalities: ["text", "image"],
            },
          ],
        },
      ],
      promptDraft: inputParts("Review this", [draftImage("high")]),
    })
    fakeRef.current.respond = (method) => {
      if (method === "model/preview")
        return {
          available: false,
          efforts: ["high"],
          speeds: [],
          inputModalities: [],
          imageDetailModes: [],
          rejections: [
            {
              accountId: "vision",
              model: "shared",
              code: "unsupported_effort",
              message: "This account does not support effort low.",
            },
          ],
        }
      throw new Error(`Unexpected RPC: ${method}`)
    }
    render(<Composer />)
    await screen.findByText("This account does not support effort low.")
    expect(
      (screen.getByRole("button", { name: "Send" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    expect(useSessionStore.getState().modelSelections.session_1?.effort).toBe(
      "low",
    )
    expect(fakeRef.current.requestsFor("session/input/admit")).toEqual([])
    expect(
      fakeRef.current.requestsFor("model/preview")[0]?.params,
    ).toMatchObject({
      selection: { effort: "low" },
      requirements: { inputModalities: ["image"] },
    })
  })

  it("keeps image quality internal and allows original source images on high-only models", async () => {
    setTestRendererState({
      selection: { sessionId: "session_1" },
      modelSelections: {
        session_1: { provider: "vendor", model: "shared" },
      },
      providers: [
        {
          name: "vendor",
          models: [
            {
              id: "shared",
              instructionProfileId: "default",
              inputModalities: ["text", "image"],
              imageDetailModes: ["high"],
            },
          ],
        },
      ],
      promptDraft: inputParts("Review this", [draftImage("original")]),
    })
    fakeRef.current.respond = (method) => {
      if (method === "model/preview")
        return {
          available: true,
          efforts: [],
          speeds: [],
          inputModalities: ["text", "image"],
          imageDetailModes: ["high"],
          rejections: [],
        }
      throw new Error(`Unexpected RPC: ${method}`)
    }
    render(<Composer />)
    await waitFor(() =>
      expect(
        fakeRef.current.requestsFor("model/preview").length,
      ).toBeGreaterThan(0),
    )
    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty(
      "disabled",
      false,
    )
    expect(screen.queryByRole("button", { name: /detail/i })).toBeNull()
    expect(screen.queryByText(/Original detail/)).toBeNull()
    expect(
      fakeRef.current.requestsFor("model/preview")[0]?.params,
    ).toMatchObject({
      requirements: { inputModalities: ["image"] },
    })
    expect(
      fakeRef.current.requestsFor("model/preview")[0]?.params,
    ).not.toHaveProperty("requirements.imageDetail")
    expect(
      useSessionStore.getState().promptDraft?.attachments[0],
    ).toMatchObject({
      detail: "original",
    })
  })

  it.each([
    false,
    true,
  ])("resumes the latest interrupted turn without submitting or clearing a user message (earlier history: %s)", async (earlierHistory) => {
    const execution = reduceExecutionView(createExecutionViewState(), {
      type: "durable",
      event: createEventEnvelope({
        sessionId: "session_1",
        seq: 20,
        createdAt: "2026-07-24T00:01:00.000Z",
        event: {
          type: EventType.TurnCompleted,
          data: {
            turnId: "turn_interrupted",
            outcome: { status: "interrupted" },
          },
        },
      }),
    })
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      execution: earlierHistory
        ? prependExecutionHistory(execution, [
            createEventEnvelope({
              sessionId: "session_1",
              seq: 2,
              createdAt: "2026-07-24T00:01:00.000Z",
              event: {
                type: EventType.TurnCompleted,
                data: {
                  turnId: "turn_earlier",
                  outcome: { status: "completed" },
                },
              },
            }),
          ])
        : execution,
    })
    fakeRef.current.respond = (method, params) => {
      if (method === "session/turn/resume")
        return {
          requestId: (params as { requestId: string }).requestId,
          turnId: "turn_resumed",
        }
      throw new Error(`Unexpected RPC: ${method}`)
    }
    render(<Composer />)
    const button = screen.getByRole("button", { name: "Resume" })
    fireEvent.click(button)
    fireEvent.click(button)
    await waitFor(() =>
      expect(fakeRef.current.requestsFor("session/turn/resume")).toHaveLength(
        1,
      ),
    )
    expect(
      fakeRef.current.requestsFor("session/turn/resume")[0]?.params,
    ).toMatchObject({
      sessionId: "session_1",
      expectedTurnId: "turn_interrupted",
    })
    expect(fakeRef.current.requestsFor("session/input")).toHaveLength(0)
    act(() =>
      useSessionStore.getState().setPromptDraft(inputParts("A new request")),
    )
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull()
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy()
  })

  it("does not offer Resume for a quota failure", () => {
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      execution: {
        ...createExecutionViewState(),
        turnTimings: {
          turn_quota: {
            outcome: {
              status: "failed",
              error: {
                code: "model.rate_limited",
                message: "Quota exhausted",
                details: { serverShouldRetry: false },
              },
            },
          },
        },
      },
    })
    render(<Composer />)
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull()
  })
  it("pairs the context snapshot with the sampled model's window across selection changes", () => {
    setTestRendererState({
      selection: { sessionId: "session_1" },
      defaultProvider: "kimi-code",
      defaultModel: "k3",
      providers: [
        {
          name: "kimi-code",
          models: [
            {
              id: "k3",
              instructionProfileId: "kimi-code",
              effectiveContextWindowTokens: 258_000,
            },
            {
              id: "k4",
              instructionProfileId: "kimi-code",
              effectiveContextWindowTokens: 100_000,
            },
          ],
        },
      ],
      execution: {
        ...createExecutionViewState(),
        contextTokens: {
          activeContextTokens: 108_000,
          capacityTokens: 258_000,
          provider: "kimi-code",
          model: "k3",
        },
      },
    })
    render(<Composer />)

    expect(
      screen.getByRole("button", {
        name: "Context window: 42% used, 58% remaining",
      }),
    ).toBeTruthy()

    // The sampled capacity travels with the snapshot, so switching the
    // selected model never re-pairs old tokens with a new window.
    act(() => useProvidersStore.setState({ defaultModel: "k4" }))
    expect(
      screen.getByRole("button", {
        name: "Context window: 42% used, 58% remaining",
      }),
    ).toBeTruthy()
  })

  it("falls back to the catalog window only while the sampled model is selected", () => {
    setTestRendererState({
      selection: { sessionId: "session_1" },
      defaultProvider: "kimi-code",
      defaultModel: "k3",
      providers: [
        {
          name: "kimi-code",
          models: [
            {
              id: "k3",
              instructionProfileId: "kimi-code",
              effectiveContextWindowTokens: 258_000,
            },
            {
              id: "k4",
              instructionProfileId: "kimi-code",
              effectiveContextWindowTokens: 100_000,
            },
          ],
        },
      ],
      execution: {
        ...createExecutionViewState(),
        contextTokens: {
          activeContextTokens: 108_000,
          provider: "kimi-code",
          model: "k3",
        },
      },
    })
    render(<Composer />)

    expect(
      screen.getByRole("button", {
        name: "Context window: 42% used, 58% remaining",
      }),
    ).toBeTruthy()

    act(() => useProvidersStore.setState({ defaultModel: "k4" }))
    expect(
      screen.getByRole("button", {
        name: "Context window usage unavailable",
      }),
    ).toBeTruthy()
    expect(screen.getByRole("tooltip").textContent).toContain(
      "108k tokens used",
    )
  })

  it("sends the trimmed draft on Enter", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn((_parts: InputDraft) => Promise.resolve())
    useSessionStore.setState({
      admitInput,
      selection: { sessionId: "session_1" },
      promptDraft: inputParts("  hello mate  "),
    })
    render(<Composer />)

    const textarea = screen.getByRole("textbox")
    await user.click(textarea)
    await user.keyboard("{Enter}")

    expect(admitInput).toHaveBeenCalledTimes(1)
    expect(admitInput).toHaveBeenCalledWith(inputParts("hello mate"), undefined)
  })

  it.each([
    ["enter", "{Control>}{Enter}{/Control}"],
    ["mod-enter", "{Shift>}{Control>}{Enter}{/Control}{/Shift}"],
  ] as const)("uses the %s queue shortcut only while working", async (sendShortcut, shortcut) => {
    const user = userEvent.setup()
    const admitInput = vi.fn(async (_parts: InputDraft) => {})
    usePreferencesStore.setState({ sendShortcut })
    useSessionStore.setState({
      admitInput,
      selection: { sessionId: "session_1" },
      promptDraft: inputParts("next task"),
    })
    render(<Composer />)
    await user.click(screen.getByRole("textbox"))
    await user.keyboard(shortcut)
    expect(admitInput).toHaveBeenLastCalledWith(
      inputParts("next task"),
      undefined,
    )

    act(() =>
      useSessionStore.setState({
        execution: { ...createExecutionViewState(), activeTurnId: "turn_1" },
      }),
    )
    await user.keyboard(shortcut)
    expect(admitInput).toHaveBeenLastCalledWith(
      inputParts("next task"),
      "queue",
    )
    expect(admitInput).toHaveBeenCalledTimes(2)
  })

  it("resumes latest-output following when the reader sends", async () => {
    const user = userEvent.setup()
    const jumpToBottom = vi.fn()
    const admitInput = vi.fn(async () => {})
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      promptDraft: inputParts("Continue"),
      admitInput,
    })
    render(
      <ConversationScrollContext.Provider value={{ jumpToBottom }}>
        <Composer />
      </ConversationScrollContext.Provider>,
    )
    await user.click(screen.getByRole("button", { name: "Send" }))
    expect(admitInput).toHaveBeenCalledWith(inputParts("Continue"), undefined)
    expect(jumpToBottom).toHaveBeenCalledOnce()
  })

  it("does not send on Shift+Enter", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn((_parts: InputDraft) => Promise.resolve())
    useSessionStore.setState({
      admitInput,
      selection: { sessionId: "session_1" },
      promptDraft: inputParts("hello"),
    })
    render(<Composer />)

    const textarea = screen.getByRole("textbox")
    await user.click(textarea)
    await user.keyboard("{Shift>}{Enter}{/Shift}")

    expect(admitInput).not.toHaveBeenCalled()
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("hello\n"),
    )
  })

  it.each([
    "Control",
    "Meta",
  ])("inserts Enter and Shift+Enter newlines, then sends with %s+Enter when configured", async (modifier) => {
    const user = userEvent.setup()
    const admitInput = vi.fn(async (_parts: InputDraft) => {})
    usePreferencesStore.setState({ sendShortcut: "mod-enter" })
    useSessionStore.setState({
      admitInput,
      selection: { sessionId: "session_1" },
      promptDraft: inputParts("hello"),
    })
    render(<Composer />)

    await user.click(screen.getByRole("textbox"))
    await user.keyboard("{Enter}")
    expect(admitInput).not.toHaveBeenCalled()
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("hello\n"),
    )

    await user.keyboard("{Shift>}{Enter}{/Shift}")
    expect(admitInput).not.toHaveBeenCalled()
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("hello\n\n"),
    )

    await user.keyboard(`{${modifier}>}{Enter}{/${modifier}}`)
    expect(admitInput).toHaveBeenCalledExactlyOnceWith(
      inputParts("hello"),
      undefined,
    )
  })

  it("keeps the send button disabled for an empty draft", () => {
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      promptDraft: inputParts("   "),
    })
    render(<Composer />)

    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty(
      "disabled",
      true,
    )
  })

  it("keeps sending disabled until an old Session model is restored", () => {
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      promptDraft: inputParts("hello"),
      restoringModelSelectionFor: "session_1",
    })
    render(<Composer />)

    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty(
      "disabled",
      true,
    )
  })

  it("keeps a first prompt's image until creation settles", async () => {
    const user = userEvent.setup()
    const bridge = window.yakitoriDesktop
    if (bridge === undefined) throw new Error("Expected the desktop bridge")
    let rejectCreate!: (error: Error) => void
    fakeRef.current.respond = (method) => {
      if (method === "session/create")
        return new Promise((_resolve, reject) => {
          rejectCreate = reject
        })
      throw new ApiRequestError("not found", "not_found")
    }
    useSessionStore.getState().startNewSession()
    useSessionStore
      .getState()
      .setPromptDraft(inputParts("", [draftImage("high")]))
    render(<Composer />)

    await user.click(screen.getByRole("button", { name: "Send" }))
    const remove = screen.getByRole("button", {
      name: "Remove screenshot.png",
    })
    expect(remove).toHaveProperty("disabled", true)
    await user.click(remove)
    expect(bridge.discardDraftAttachments).not.toHaveBeenCalled()
    expect(
      (useSessionStore.getState().promptDraft?.attachments ?? []).filter(
        (attachment) => attachment.mediaType !== "application/pdf",
      ),
    ).toEqual(inputParts("", [draftImage("high")]).attachments)

    rejectCreate(new Error("creation failed"))
    await waitFor(() => expect(remove).toHaveProperty("disabled", false))
    expect(
      (useSessionStore.getState().promptDraft?.attachments ?? []).filter(
        (attachment) => attachment.mediaType !== "application/pdf",
      ),
    ).toEqual(inputParts("", [draftImage("high")]).attachments)
  })

  it("creates a local draft only when its first input is sent", async () => {
    const user = userEvent.setup()
    let rejectCreate!: (error: Error) => void
    fakeRef.current.respond = (method) => {
      if (method === "session/create")
        return new Promise((_resolve, reject) => {
          rejectCreate = reject
        })
      throw new ApiRequestError("not found", "not_found")
    }
    useSessionStore.getState().startNewSession()
    useSessionStore.getState().setPromptDraft(inputParts("hello"))
    render(<Composer />)

    expect(fakeRef.current.requestsFor("session/create")).toHaveLength(0)
    expect(screen.queryByRole("status")).toBeNull()
    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty(
      "disabled",
      false,
    )
    expect(screen.getByRole("textbox").getAttribute("contenteditable")).toBe(
      "true",
    )
    expect(screen.getByRole("button", { name: "Add context" })).toHaveProperty(
      "disabled",
      false,
    )
    await user.click(screen.getByRole("button", { name: "Send" }))
    expect(fakeRef.current.requestsFor("session/create")).toHaveLength(1)
    const sending = screen.getByRole("button", { name: "Sending" })
    expect(sending).toHaveProperty("disabled", true)
    expect(sending.getAttribute("aria-busy")).toBe("true")
    expect(screen.queryByRole("status")).toBeNull()
    await act(async () => rejectCreate(new Error("creation failed")))
    expect(screen.queryByRole("status")).toBeNull()
    expect(useSessionStore.getState().promptDraft).toEqual(inputParts("hello"))
  })

  it("allows sending while unrelated application work is busy", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn(() => Promise.resolve())
    useSessionStore.setState({
      admitInput,
      selection: { sessionId: "session_1" },
      promptDraft: inputParts("new direction"),
      busy: true,
      inFlightActions: new Set(["admit:other_session"]),
    })
    render(<Composer />)
    await user.click(screen.getByRole("button", { name: "Send" }))
    expect(admitInput).toHaveBeenCalledOnce()
  })

  it("blocks send and slash execution while this session is submitting", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn((_parts: InputDraft) => Promise.resolve())
    useSessionStore.setState({
      admitInput,
      selection: { sessionId: "session_1" },
      promptDraft: inputParts("hello"),
      inFlightActions: new Set(["admit:session_1"]),
    })
    render(<Composer />)

    expect(screen.getByRole("button", { name: "Sending" })).toHaveProperty(
      "disabled",
      true,
    )
    await user.click(screen.getByRole("textbox"))
    await user.keyboard("{Enter}")
    expect(admitInput).not.toHaveBeenCalled()

    // An in-flight submission prevents replacing its editor content.
    await pastePrompt(screen.getByRole("textbox"), "/com", true)
    await user.keyboard("{Enter}")
    expect(admitInput).not.toHaveBeenCalled()
    expect(useSessionStore.getState().promptDraft).toEqual(inputParts("hello"))
  })

  it("attaches an image and sends without exposing image quality", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn(() => Promise.resolve())
    useSessionStore.setState({
      admitInput,
      selection: { sessionId: "session_1" },
    })
    render(<Composer />)
    await user.click(screen.getByRole("button", { name: "Add context" }))
    await user.click(screen.getByRole("option", { name: "Add images or PDFs" }))
    await screen.findByRole("button", { name: "Preview screenshot.png" })
    expect(screen.queryByRole("button", { name: /detail/i })).toBeNull()
    await user.click(screen.getByRole("button", { name: "Send" }))

    expect(admitInput).toHaveBeenCalledWith(
      createUserInput("", [draftImage("high")]),
      undefined,
    )
  })

  it("opens the unified context list and invokes the existing image picker only after selection", async () => {
    const user = userEvent.setup()
    const bridge = window.yakitoriDesktop
    if (bridge === undefined) throw new Error("Expected the desktop bridge")
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      promptDraft: inputParts("Keep this draft"),
      sessionSkills: [
        {
          name: "Review",
          description: "Inspect changes",
          path: "/repo/.agents/skills/review/SKILL.md",
          scope: "repo",
        },
      ],
    })
    render(<Composer />)

    await user.click(screen.getByRole("button", { name: "Add context" }))

    expect(bridge.pickAttachments).not.toHaveBeenCalled()
    const menu = screen.getByRole("listbox", { name: "Add context" })
    expect(menu.textContent).toContain("Files and folders")
    expect(menu.textContent).toContain("Images or PDFs")
    expect(menu.textContent).toContain("Goal")
    expect(menu.textContent).toContain("New side chat")
    expect(menu.textContent).toContain("Review")
    expect(screen.queryByRole("combobox")).toBeNull()

    await user.keyboard("{Escape}")
    expect(screen.queryByRole("listbox", { name: "Add context" })).toBeNull()
    expect(bridge.pickAttachments).not.toHaveBeenCalled()
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("Keep this draft"),
    )

    await user.click(screen.getByRole("button", { name: "Add context" }))
    await user.click(screen.getByRole("option", { name: "Add images or PDFs" }))
    await waitFor(() => {
      expect(bridge.pickAttachments).toHaveBeenCalledOnce()
    })
  })

  it("shows why file context is unavailable until a project is selected", async () => {
    const user = userEvent.setup()
    render(<Composer />)
    await user.click(screen.getByRole("button", { name: "Add context" }))
    expect(
      screen.getByRole("option", { name: "Files and folders" }),
    ).toHaveProperty("disabled", true)
    expect(screen.getByText("Select a project to browse")).toBeDefined()
    expect(
      screen.getByRole("option", { name: "Add images or PDFs" }),
    ).toHaveProperty("disabled", false)
  })

  it("switches from the add list to editor shortcuts when typing @ or /", async () => {
    const user = userEvent.setup()
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      selectedSession: { ...createdSession, workingDirectory: "/repo" },
    })
    render(<Composer />)
    const editor = screen.getByRole("textbox", { name: "Message the Mate" })
    await user.click(screen.getByRole("button", { name: "Add context" }))
    await pastePrompt(editor, "/")
    expect(screen.queryByRole("listbox", { name: "Add context" })).toBeNull()
    expect(
      screen.getByRole("listbox", { name: "Slash commands" }),
    ).toBeDefined()
    await pastePrompt(editor, "@", true)
    expect(screen.getByRole("listbox", { name: "Context" })).toBeDefined()
  })

  it("inserts @ at the editor selection on keyboard action and searches folders in the shared picker", async () => {
    const user = userEvent.setup()
    const bridge = window.yakitoriDesktop
    if (bridge === undefined) throw new Error("Expected the desktop bridge")
    fakeRef.current.respond = (method) => {
      if (method === "workspace/findFiles")
        return {
          paths: [
            "src/gui/app.tsx",
            "src/gui/composer.tsx",
            "test/gui/app.test.tsx",
          ],
          truncated: false,
        }
      throw new ApiRequestError("not found", "not_found")
    }
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      selectedSession: { ...createdSession, workingDirectory: "/repo" },
      promptDraft: inputParts("Checkplease"),
    })
    render(<Composer />)

    const editor = screen.getByRole("textbox", { name: "Message the Mate" })
    await selectPrompt(editor, 5)
    await user.click(screen.getByRole("button", { name: "Add context" }))
    await user.keyboard("{Enter}")
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("Check @ please"),
    )
    expect(screen.queryByRole("listbox", { name: "Add context" })).toBeNull()
    expect(screen.getByRole("listbox", { name: "Context" })).toBeDefined()
    expect(document.activeElement).toBe(editor)
    expect(screen.queryByRole("combobox")).toBeNull()
    await pastePrompt(editor, "gui")
    await waitFor(() =>
      expect(
        screen
          .getAllByRole("option", { name: /gui/ })
          .some((option) => option.getAttribute("title") === "src/gui"),
      ).toBe(true),
    )
    const folder = screen
      .getAllByRole("option", { name: /gui/ })
      .find((option) => option.getAttribute("title") === "src/gui")
    if (!folder) throw new Error("Expected src/gui folder")
    await user.click(folder)
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("Check [@gui](src/gui) please"),
    )
    expect(editor.querySelector('[data-file-path="src/gui"]')).not.toBeNull()
    expect(bridge.pickAttachments).not.toHaveBeenCalled()
  })

  it("clicks Files and folders, searches in the editor, and selects a file with Enter", async () => {
    const user = userEvent.setup()
    fakeRef.current.respond = (method) => {
      if (method === "workspace/findFiles")
        return { paths: ["src/gui/composer.tsx"], truncated: false }
      throw new ApiRequestError("not found", "not_found")
    }
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      selectedSession: { ...createdSession, workingDirectory: "/repo" },
    })
    render(<Composer />)
    await user.click(screen.getByRole("button", { name: "Add context" }))
    await user.click(screen.getByRole("option", { name: "Files and folders" }))
    const editor = screen.getByRole("textbox", { name: "Message the Mate" })
    expect(useSessionStore.getState().promptDraft).toEqual(inputParts("@"))
    expect(document.activeElement).toBe(editor)
    expect(screen.queryByRole("combobox")).toBeNull()
    await pastePrompt(editor, "composer")
    await waitFor(() =>
      expect(
        screen.getByRole("listbox", { name: "Context" }).textContent,
      ).toContain("composer.tsx"),
    )
    await user.keyboard("{Enter}")
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("[@composer.tsx](src/gui/composer.tsx) "),
    )
    expect(
      editor.querySelector('[data-file-path="src/gui/composer.tsx"]'),
    ).not.toBeNull()
  })

  it("replaces selected draft text with a file context trigger without losing nearby text", async () => {
    const user = userEvent.setup()
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      selectedSession: { ...createdSession, workingDirectory: "/repo" },
      promptDraft: inputParts("Check review please"),
    })
    render(<Composer />)
    const editor = screen.getByRole("textbox", { name: "Message the Mate" })
    await act(async () => {
      editor.focus()
      const text = editor.querySelector("p")?.firstChild
      if (!text) throw new Error("Expected a draft paragraph")
      window.getSelection()?.setBaseAndExtent(text, 6, text, 12)
      document.dispatchEvent(new Event("selectionchange"))
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    await user.click(screen.getByRole("button", { name: "Add context" }))
    await user.click(screen.getByRole("option", { name: "Files and folders" }))
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("Check @ please"),
    )
    expect(screen.getByRole("listbox", { name: "Context" })).toBeDefined()
  })

  it("closes the image preview on native dialog cancellation", async () => {
    const user = userEvent.setup()
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      promptDraft: inputParts("", [draftImage("high")]),
    })
    render(<Composer />)

    await user.click(
      screen.getByRole("button", {
        name: "Preview screenshot.png",
      }),
    )
    fireEvent(
      screen.getByRole("dialog"),
      new Event("cancel", { cancelable: true }),
    )
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("releases a removed image immediately since images have no Undo path", async () => {
    const user = userEvent.setup()
    const bridge = window.yakitoriDesktop
    if (bridge === undefined) throw new Error("Expected the desktop bridge")
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      promptDraft: inputParts("", [draftImage("high")]),
    })
    render(<Composer />)

    await user.click(
      screen.getByRole("button", { name: "Remove screenshot.png" }),
    )

    expect(
      (useSessionStore.getState().promptDraft?.attachments ?? []).filter(
        (attachment) => attachment.mediaType !== "application/pdf",
      ),
    ).toEqual(inputParts("").attachments)
    expect(bridge.discardDraftAttachments).toHaveBeenCalledExactlyOnceWith([
      draftImage("high"),
    ])
    await user.click(screen.getByRole("textbox"))
    await user.keyboard("{Control>}z{/Control}")
    expect(
      screen.queryByRole("button", { name: "Remove screenshot.png" }),
    ).toBeNull()
  })

  it("explains request-only detail fallback and clears the unchanged original-detail draft", async () => {
    const user = userEvent.setup()
    window.localStorage.clear()
    fakeRef.current.respond = (method, params) => {
      if (method === "session/input") {
        const body = params as { requestId: string }
        const submitted = requestedInputContent(body.requestId)
        return {
          requestId: body.requestId,
          inputId: "input_1",
          content: {
            ...submitted,
            attachments: submitted.attachments.map((image) => ({
              ...image,
              file: {
                rolloutId: "session_1",
                path: "attachments/requests/detail_1/1.png",
              },
            })),
          },
        }
      }
      if (method === "workbench/list") return { sessions: [] }
      throw new ApiRequestError("not found", "not_found")
    }
    setTestRendererState({
      selection: { sessionId: "session_1" },
      defaultProvider: "kimi-code",
      defaultModel: "k3",
      providers: [
        {
          name: "kimi-code",
          models: [
            {
              id: "k3",
              instructionProfileId: "kimi-code",
              inputModalities: ["text", "image"],
              imageDetailModes: [],
            },
          ],
        },
      ],
      promptDraft: createUserInput("", [
        {
          name: "screenshot.png",
          mediaType: "image/png",
          detail: "original",
          sizeBytes: 9,
          file: {
            rolloutId: "session_1",
            path: "attachments/staging/detail_original/1.png",
          },
        },
      ]),
    })
    render(<Composer />)

    expect(screen.queryByText(/Original detail/)).toBeNull()
    expect(screen.queryByRole("button", { name: /detail/i })).toBeNull()
    await user.click(screen.getByRole("button", { name: "Send" }))

    expect(
      fakeRef.current.requestsFor("session/input")[0]?.params,
    ).toMatchObject({
      content: {
        attachments: [expect.objectContaining({ detail: "original" })],
      },
    })
    await waitFor(() => {
      expect(useSessionStore.getState().promptDraft).toBeUndefined()
      expect(
        screen.queryByRole("button", { name: "Remove screenshot.png" }),
      ).toBeNull()
    })
  })

  it("stages picked images without creating a session", async () => {
    const user = userEvent.setup()
    respondWithSessionCreate()
    render(<Composer />)

    const attach = screen.getByRole("button", { name: "Add context" })
    expect(attach).toHaveProperty("disabled", false)
    await user.click(attach)
    await user.click(screen.getByRole("option", { name: "Add images or PDFs" }))

    await waitFor(() => {
      expect(
        (useSessionStore.getState().promptDraft?.attachments ?? []).filter(
          (attachment) => attachment.mediaType !== "application/pdf",
        ),
      ).toHaveLength(1)
    })
    expect(useSessionStore.getState().selection.sessionId).toBeUndefined()
    expect(fakeRef.current.requestsFor("session/create")).toHaveLength(0)
    const bridge = window.yakitoriDesktop
    if (bridge === undefined) throw new Error("Expected the desktop bridge")
    expect(bridge.pickAttachments).toHaveBeenCalledWith()
    expect(bridge.importPickedAttachments).toHaveBeenCalledWith({
      selectionId: "selection_1",
    })
    expect(bridge.discardPickedAttachments).toHaveBeenCalledWith({
      selectionId: "selection_1",
    })
  })

  it("does not create a session when the image picker is canceled", async () => {
    const user = userEvent.setup()
    const bridge = window.yakitoriDesktop
    if (bridge === undefined) throw new Error("Expected the desktop bridge")
    vi.mocked(bridge.pickAttachments).mockResolvedValueOnce(undefined)
    respondWithSessionCreate()
    render(<Composer />)

    await user.click(screen.getByRole("button", { name: "Add context" }))
    await user.click(screen.getByRole("option", { name: "Add images or PDFs" }))
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Add context" }),
      ).toHaveProperty("disabled", false)
    })

    expect(fakeRef.current.requestsFor("session/create")).toHaveLength(0)
    expect(useSessionStore.getState().selection.sessionId).toBeUndefined()
  })

  it("keeps a new-session draft when picked-image import fails", async () => {
    const user = userEvent.setup()
    const bridge = window.yakitoriDesktop
    if (bridge === undefined) throw new Error("Expected the desktop bridge")
    vi.mocked(bridge.importPickedAttachments).mockRejectedValueOnce(
      new Error("Image import failed."),
    )
    respondWithSessionCreate()
    useSessionStore.setState({ promptDraft: inputParts("keep this draft") })
    render(<Composer />)

    await user.click(screen.getByRole("button", { name: "Add context" }))
    await user.click(screen.getByRole("option", { name: "Add images or PDFs" }))

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        "Image import failed.",
      ),
    )
    expect(useSessionStore.getState().selection.sessionId).toBeUndefined()
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("keep this draft"),
    )
    expect(fakeRef.current.requestsFor("session/create")).toHaveLength(0)
  })

  it("discards an image import when navigation supersedes the draft", async () => {
    const user = userEvent.setup()
    const bridge = window.yakitoriDesktop
    if (bridge === undefined) throw new Error("Expected the desktop bridge")
    let resolveImport!: (value: ReturnType<typeof draftImage>[]) => void
    vi.mocked(bridge.importPickedAttachments).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveImport = resolve
      }),
    )
    useSessionStore.getState().startNewSession()
    render(<Composer />)
    await user.click(screen.getByRole("button", { name: "Add context" }))
    await user.click(screen.getByRole("option", { name: "Add images or PDFs" }))
    await waitFor(() =>
      expect(bridge.importPickedAttachments).toHaveBeenCalledOnce(),
    )
    await act(async () => {
      await useSessionStore.getState().selectSession("session_existing")
      resolveImport([draftImage("high")])
    })
    await waitFor(() =>
      expect(bridge.discardDraftAttachments).toHaveBeenCalledWith([
        draftImage("high"),
      ]),
    )
    expect(
      (useSessionStore.getState().promptDraft?.attachments ?? []).filter(
        (attachment) => attachment.mediaType !== "application/pdf",
      ),
    ).toEqual(inputParts("").attachments)
  })

  it("queues repeated paste and drop imports in order without enabling Send between them", async () => {
    const bridge = window.yakitoriDesktop
    if (!bridge) throw new Error("Expected the desktop bridge")
    const first = Promise.withResolvers<ReturnType<typeof draftImage>[]>()
    const second = Promise.withResolvers<ReturnType<typeof draftImage>[]>()
    vi.mocked(bridge.importAttachmentFiles)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    render(<Composer />)
    const editor = screen.getByRole("textbox")
    const form = editor.closest("form")
    if (!form) throw new Error("Expected the composer form")
    const one = new File(["one"], "one.png", { type: "image/png" })
    const two = new File(["two"], "two.png", { type: "image/png" })
    fireEvent.paste(editor, {
      clipboardData: { files: [one], getData: () => "" },
    })
    await waitFor(() =>
      expect(bridge.importAttachmentFiles).toHaveBeenCalledOnce(),
    )
    fireEvent.drop(form, { dataTransfer: { types: ["Files"], files: [two] } })
    expect(bridge.importAttachmentFiles).toHaveBeenCalledOnce()
    const firstImage = { ...draftImage("high"), name: "one.png" }
    const secondImage = {
      ...draftImage("high"),
      name: "two.png",
      file: {
        rolloutId: "session_1",
        path: "attachments/staging/draft_2/1.png",
      },
    }
    await act(async () => first.resolve([firstImage]))
    await waitFor(() =>
      expect(bridge.importAttachmentFiles).toHaveBeenCalledTimes(2),
    )
    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty(
      "disabled",
      true,
    )
    expect(useSessionStore.getState().promptDraft?.attachments).toEqual([
      firstImage,
    ])
    await act(async () => second.resolve([secondImage]))
    await waitFor(() =>
      expect(useSessionStore.getState().promptDraft).toEqual(
        createUserInput("", [firstImage, secondImage]),
      ),
    )
    expect(bridge.importAttachmentFiles).toHaveBeenNthCalledWith(1, {
      files: [one],
    })
    expect(bridge.importAttachmentFiles).toHaveBeenNthCalledWith(2, {
      files: [two],
    })
  })

  it("discards a completed old import and skips its queued batch after navigation", async () => {
    const bridge = window.yakitoriDesktop
    if (!bridge) throw new Error("Expected the desktop bridge")
    const first = Promise.withResolvers<ReturnType<typeof draftImage>[]>()
    vi.mocked(bridge.importAttachmentFiles).mockReturnValueOnce(first.promise)
    render(<Composer />)
    const editor = screen.getByRole("textbox")
    const file = new File(["one"], "one.png", { type: "image/png" })
    fireEvent.paste(editor, {
      clipboardData: { files: [file], getData: () => "" },
    })
    await waitFor(() =>
      expect(bridge.importAttachmentFiles).toHaveBeenCalledOnce(),
    )
    fireEvent.paste(editor, {
      clipboardData: { files: [file], getData: () => "" },
    })
    await act(async () => {
      await useSessionStore.getState().selectSession("session_existing")
      first.resolve([draftImage("high")])
    })
    await waitFor(() =>
      expect(bridge.discardDraftAttachments).toHaveBeenCalledWith([
        draftImage("high"),
      ]),
    )
    expect(bridge.importAttachmentFiles).toHaveBeenCalledOnce()
    expect(useSessionStore.getState().promptDraft?.attachments ?? []).toEqual(
      [],
    )
  })

  it("continues queued imports after failure without clearing the failure notice", async () => {
    const bridge = window.yakitoriDesktop
    if (!bridge) throw new Error("Expected the desktop bridge")
    const first = Promise.withResolvers<ReturnType<typeof draftImage>[]>()
    vi.mocked(bridge.importAttachmentFiles)
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce([draftImage("high")])
    render(<Composer />)
    const editor = screen.getByRole("textbox")
    const file = new File(["one"], "one.png", { type: "image/png" })
    fireEvent.paste(editor, {
      clipboardData: { files: [file], getData: () => "" },
    })
    await waitFor(() =>
      expect(bridge.importAttachmentFiles).toHaveBeenCalledOnce(),
    )
    fireEvent.paste(editor, {
      clipboardData: { files: [file], getData: () => "" },
    })
    await act(async () => first.reject(new Error("First batch failed.")))
    await waitFor(() =>
      expect(useSessionStore.getState().promptDraft?.attachments).toHaveLength(
        1,
      ),
    )
    expect(screen.getByRole("alert").textContent).toBe("First batch failed.")
    expect(bridge.importAttachmentFiles).toHaveBeenCalledTimes(2)
  })

  it("stages dropped images without creating a session", async () => {
    respondWithSessionCreate()
    render(<Composer />)

    const form = screen.getByRole("textbox").closest("form")
    if (form === null) throw new Error("Expected the composer form")
    const file = new File(["image-bytes"], "shot.png", { type: "image/png" })
    fireEvent.drop(form, {
      dataTransfer: { types: ["Files"], files: [file] },
    })

    await waitFor(() => {
      expect(
        (useSessionStore.getState().promptDraft?.attachments ?? []).filter(
          (attachment) => attachment.mediaType !== "application/pdf",
        ),
      ).toHaveLength(1)
    })
    expect(useSessionStore.getState().selection.sessionId).toBeUndefined()
    expect(fakeRef.current.requestsFor("session/create")).toHaveLength(0)
    const bridge = window.yakitoriDesktop
    if (bridge === undefined) throw new Error("Expected the desktop bridge")
    expect(bridge.importAttachmentFiles).toHaveBeenCalledWith({
      files: [file],
    })
  })

  it("opens the browser picker and uploads its file without creating a session", async () => {
    const user = userEvent.setup()
    Object.defineProperty(window, "yakitoriDesktop", {
      configurable: true,
      value: undefined,
    })
    const id = "12345678-1234-4123-8123-123456789abc"
    vi.spyOn(crypto, "randomUUID").mockReturnValue(id)
    const uploaded = {
      ...draftImage("high"),
      file: {
        rolloutId: "draft_upload_12345678123441238123123456789abc",
        path: "attachments/staging/upload/1.png",
      },
    }
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ attachment: uploaded }))
    vi.stubGlobal("fetch", request)
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {})
    useSessionStore.setState({ apiBase: "http://127.0.0.1:8123" })
    render(<Composer />)
    await user.click(screen.getByRole("button", { name: "Add context" }))
    await user.click(screen.getByRole("option", { name: "Add images or PDFs" }))
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!input) throw new Error("Missing browser file picker")
    const file = new File(["png"], "shot.png", { type: "image/png" })
    fireEvent.change(input, { target: { files: [file] } })
    await waitFor(() =>
      expect(useSessionStore.getState().promptDraft?.attachments).toEqual([
        uploaded,
      ]),
    )
    expect(request.mock.calls[0]?.[1]?.body).toBe(file)
    expect(String(request.mock.calls[0]?.[0])).toBe(
      `http://127.0.0.1:8123/attachments/uploads/${id}`,
    )
    expect(fakeRef.current.requestsFor("session/create")).toHaveLength(0)
    expect(document.querySelector('input[type="file"]')).toBeNull()
  })

  it("discards a browser upload when navigation supersedes the draft", async () => {
    Object.defineProperty(window, "yakitoriDesktop", {
      configurable: true,
      value: undefined,
    })
    const id = "12345678-1234-4123-8123-123456789abc"
    vi.spyOn(crypto, "randomUUID").mockReturnValue(id)
    const pending = Promise.withResolvers<Response>()
    const request = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal("fetch", request)
    useSessionStore.setState({ apiBase: "http://127.0.0.1:8123" })
    render(<Composer />)
    fireEvent.paste(screen.getByRole("textbox"), {
      clipboardData: {
        files: [new File(["png"], "shot.png", { type: "image/png" })],
        getData: () => "",
      },
    })
    await waitFor(() => expect(request).toHaveBeenCalledOnce())
    await act(async () => {
      await useSessionStore.getState().selectSession("session_existing")
      pending.resolve(
        Response.json({
          attachment: {
            ...draftImage("high"),
            file: {
              rolloutId: "draft_upload_12345678123441238123123456789abc",
              path: "attachments/staging/upload/1.png",
            },
          },
        }),
      )
    })
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    expect(request.mock.calls[1]?.[1]?.method).toBe("DELETE")
    expect(useSessionStore.getState().promptDraft?.attachments ?? []).toEqual(
      [],
    )
  })

  it("turns the send button into an interrupt action while a turn runs", async () => {
    const user = userEvent.setup()
    const cancelTurn = vi.fn((_turnId: string) => Promise.resolve())
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      execution: executionWithActiveTurn(),
      cancelTurn,
      promptDraft: inputParts("follow up"),
    })
    render(<Composer />)

    expect(screen.queryByRole("button", { name: "Send" })).toBeNull()
    expect(screen.queryByRole("status")).toBeNull()
    const interrupt = screen.getByRole("button", { name: "Interrupt" })
    expect(interrupt).toHaveProperty("disabled", false)
    await user.click(interrupt)
    expect(cancelTurn).toHaveBeenCalledWith("turn_1")
  })

  it("disables the interrupt button while the cancel is in flight", () => {
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      execution: executionWithActiveTurn(),
      inFlightActions: new Set(["cancel:turn_1"]),
    })
    render(<Composer />)

    expect(screen.getByRole("button", { name: "Stopping" })).toHaveProperty(
      "disabled",
      true,
    )
  })

  it("still dispatches a follow-up on Enter while a turn runs", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn((_parts: InputDraft) => Promise.resolve())
    useSessionStore.setState({
      admitInput,
      selection: { sessionId: "session_1" },
      execution: executionWithActiveTurn(),
      promptDraft: inputParts("follow up"),
    })
    render(<Composer />)

    const textarea = screen.getByRole("textbox")
    await user.click(textarea)
    await user.keyboard("{Enter}")

    expect(admitInput).toHaveBeenCalledTimes(1)
    expect(admitInput).toHaveBeenCalledWith(inputParts("follow up"), undefined)
  })
})

function draftImage(detail: "high" | "original") {
  return {
    name: "screenshot.png",
    mediaType: "image/png" as const,
    detail,
    sizeBytes: 9,
    file: {
      rolloutId: "session_1",
      path: "attachments/staging/draft_1/1.png",
    },
  }
}

const createdSession: ApiSessionDetail = {
  id: "session_1",
  rolloutId: "rollout_1",
  conversationId: "conversation_1",
  seq: 1,
  createdAt: "2026-09-18T00:00:00.000Z",
  updatedAt: "2026-09-18T00:00:00.000Z",
  pendingInputs: [],
  pendingPermissions: [],
  counts: {
    inputs: 0,
    pendingInputs: 0,
    turns: 0,
    items: 0,
    permissions: 0,
    tools: 0,
  },
}

function respondWithSessionCreate() {
  fakeRef.current.respond = (method) => {
    if (method === "session/create") {
      return {
        session: createdSession,
        event: createEventEnvelope({
          sessionId: "session_1",
          seq: 1,
          event: { type: EventType.SessionCreated, data: {} },
        }),
      }
    }
    if (method === "workbench/list") return { sessions: [] }
    if (method === "session/skills") return { skills: [] }
    throw new ApiRequestError("not found", "not_found")
  }
}

function executionWithActiveTurn() {
  return reduceExecutionView(createExecutionViewState(), {
    type: "durable",
    event: createEventEnvelope({
      sessionId: "session_1",
      seq: 1,
      event: {
        type: EventType.TurnStarted,
        data: { turnId: "turn_1", inputId: "input_1" },
      },
    }),
  })
}

function executionWithHistory(...texts: readonly string[]) {
  return texts.reduce(
    (state, text, index) =>
      reduceExecutionView(state, {
        type: "durable",
        event: createEventEnvelope({
          sessionId: "session_1",
          seq: index + 1,
          event: {
            type: EventType.InputAdmitted,
            data: {
              requestId: `request_${index + 1}`,
              inputId: `input_${index + 1}`,
              role: InputRole.User,
              content: inputFixture(inputParts(text)),
            },
          },
        }),
      }),
    createExecutionViewState(),
  )
}

describe("history navigation", () => {
  it.each([
    "image",
    "document",
  ] as const)("retains the staged %s owner while recalling history and restores its exact placement", async (kind) => {
    const user = userEvent.setup()
    const image = {
      ...(kind === "image"
        ? draftImage("high")
        : {
            name: "history.pdf",
            mediaType: "application/pdf" as const,
            sizeBytes: 100,
          }),
      file: {
        rolloutId: "draft_history",
        path: `attachments/staging/history/1.${kind === "image" ? "png" : "pdf"}`,
      },
    }
    const parts: InputDraft = inputFixture([
      { type: "text", text: "before " },
      image.mediaType === "application/pdf"
        ? { ...image, type: "document" }
        : { ...image, type: "image" },
      { type: "text", text: " after" },
    ])
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      execution: executionWithHistory("earlier question"),
      promptDraft: parts,
    })
    const view = render(<Composer />)
    const editor = screen.getByRole("textbox")
    await user.click(editor)
    await selectPrompt(editor, 0)
    await user.keyboard("{ArrowUp}")
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("earlier question"),
    )
    expect(
      window.yakitoriDesktop?.discardDraftAttachments,
    ).not.toHaveBeenCalled()
    // The editor remounts for another selection, but the surface still owns
    // the history snapshot and can restore it when the user returns.
    act(() =>
      useSessionStore.setState({
        selection: { sessionId: "session_other" },
        sessionSelectionIntentRevision: 1,
        promptDraft: inputParts("another draft"),
      }),
    )
    expect(
      window.yakitoriDesktop?.discardDraftAttachments,
    ).not.toHaveBeenCalled()
    act(() =>
      useSessionStore.setState({
        selection: { sessionId: "session_1" },
        sessionSelectionIntentRevision: 2,
        promptDraft: inputParts("earlier question"),
      }),
    )
    await user.click(screen.getByRole("textbox"))
    await user.keyboard("{ArrowDown}")
    expect(useSessionStore.getState().promptDraft).toEqual(parts)
    expect(
      window.yakitoriDesktop?.discardDraftAttachments,
    ).not.toHaveBeenCalled()
    await user.click(
      screen.getByRole("button", { name: `Remove ${image.name}` }),
    )
    view.unmount()
    removeThreadScope(`${useSessionStore.getState().apiBase}:session_1`)
    expect(
      window.yakitoriDesktop?.discardDraftAttachments,
    ).toHaveBeenCalledExactlyOnceWith([image])
  })

  it("recalls admitted inputs with ArrowUp and restores the draft with ArrowDown", async () => {
    const user = userEvent.setup()
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      execution: executionWithHistory("first question", "second question"),
      promptDraft: inputParts("work in progress"),
    })
    render(<Composer />)

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.click(textarea)
    await selectPrompt(textarea, 0)
    await user.keyboard("{ArrowUp}")
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("second question"),
    )
    await user.keyboard("{ArrowUp}")
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("first question"),
    )
    // Already at the oldest entry: ArrowUp changes nothing.
    await user.keyboard("{ArrowUp}")
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("first question"),
    )
    await user.keyboard("{ArrowDown}")
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("second question"),
    )
    await user.keyboard("{ArrowDown}")
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("work in progress"),
    )
  })

  it("keeps ArrowUp for cursor movement when the cursor is not at the start", async () => {
    const user = userEvent.setup()
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      execution: executionWithHistory("first question"),
      promptDraft: inputParts("hello"),
    })
    render(<Composer />)

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.click(textarea)
    await selectPrompt(textarea, 2)
    await user.keyboard("{ArrowUp}")

    expect(useSessionStore.getState().promptDraft).toEqual(inputParts("hello"))
  })

  it("treats an edit during recall as the new in-progress draft", async () => {
    const user = userEvent.setup()
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      execution: executionWithHistory("first question"),
      promptDraft: inputParts("work in progress"),
    })
    render(<Composer />)

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.click(textarea)
    await selectPrompt(textarea, 0)
    await user.keyboard("{ArrowUp}")
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("first question"),
    )

    await pastePrompt(textarea, "edited", true)
    await selectPrompt(textarea, 0)
    await user.keyboard("{ArrowUp}")
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("first question"),
    )
    await user.keyboard("{ArrowDown}")
    expect(useSessionStore.getState().promptDraft).toEqual(inputParts("edited"))
  })
})

describe("slash command menu", () => {
  it("completes a local command without discarding staged image parts", async () => {
    const user = userEvent.setup()
    const image = {
      ...draftImage("high"),
      file: {
        rolloutId: "draft_command",
        path: "attachments/staging/command/1.png",
      },
    }
    const openModelPicker = vi.fn()
    setTestRendererState({
      selection: { sessionId: "session_1" },
      promptDraft: createUserInput("/mod", [image]),
      openModelPicker,
    })
    render(<Composer />)
    const editor = screen.getByRole("textbox")
    await user.click(editor)
    await selectPrompt(editor, 4)
    await user.keyboard("{Enter}")
    expect(useSessionStore.getState().promptDraft).toEqual(
      createUserInput("/model", [image]),
    )
    expect(openModelPicker).not.toHaveBeenCalled()
    expect(
      window.yakitoriDesktop?.discardDraftAttachments,
    ).not.toHaveBeenCalled()
  })

  it("executes the highlighted command on Enter and retains it until admission succeeds", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn((_parts: InputDraft) => Promise.resolve())
    useSessionStore.setState({
      admitInput,
      selection: { sessionId: "session_1" },
    })
    render(<Composer />)

    const textarea = screen.getByRole("textbox")
    await user.click(textarea)
    await pastePrompt(screen.getByRole("textbox"), "/com")

    const menu = screen.getByRole("listbox", { name: "Slash commands" })
    expect(menu.textContent).toContain("Compact")
    expect(menu.textContent).not.toContain("/compact")

    await user.keyboard("{Enter}")
    expect(admitInput).toHaveBeenCalledWith(inputParts("/compact"), undefined)
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("/compact"),
    )
    expect(screen.queryByRole("listbox")).toBeNull()
  })

  it("keeps the exact match selectable so Enter executes it", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn((_parts: InputDraft) => Promise.resolve())
    useSessionStore.setState({
      admitInput,
      selection: { sessionId: "session_1" },
    })
    render(<Composer />)

    await user.click(screen.getByRole("textbox"))
    await pastePrompt(screen.getByRole("textbox"), "/compact")
    expect(screen.getByRole("listbox")).toBeDefined()

    await user.keyboard("{Enter}")
    expect(admitInput).toHaveBeenCalledWith(inputParts("/compact"), undefined)
  })

  it("executes a clicked command", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn((_parts: InputDraft) => Promise.resolve())
    useSessionStore.setState({
      admitInput,
      selection: { sessionId: "session_1" },
    })
    render(<Composer />)

    await user.click(screen.getByRole("textbox"))
    await pastePrompt(screen.getByRole("textbox"), "/com")
    await user.click(screen.getByRole("option", { name: /Compact/ }))

    expect(admitInput).toHaveBeenCalledWith(inputParts("/compact"), undefined)
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("/compact"),
    )
  })

  it("keeps the wrapped highlight selectable with arrow keys", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn((_parts: InputDraft) => Promise.resolve())
    useSessionStore.setState({
      admitInput,
      selection: { sessionId: "session_1" },
    })
    render(<Composer />)

    await user.click(screen.getByRole("textbox"))
    await pastePrompt(screen.getByRole("textbox"), "/")
    // Cycle back to the first command.
    await user.keyboard("{ArrowDown}{ArrowUp}{Enter}")

    expect(useUiOverlayStore.getState().commandPanel?.kind).toBe("status")
  })

  it("routes status and MCP commands to data panels without sending a message", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn((_parts: InputDraft) => Promise.resolve())
    useSessionStore.setState({
      admitInput,
      selection: { sessionId: "session_1" },
    })
    render(<Composer />)
    expect(
      document.querySelector(".composer-suggestion-panel:not([hidden])"),
    ).toBeNull()

    await pastePrompt(screen.getByRole("textbox"), "/status")
    await user.keyboard("{Enter}")
    expect(useUiOverlayStore.getState().commandPanel).toEqual({
      kind: "status",
      sessionId: "session_1",
    })
    expect(
      screen
        .getByRole("region", { name: "Session status" })
        .closest(".composer-suggestion-panel"),
    ).not.toBeNull()
    expect(admitInput).not.toHaveBeenCalled()

    await pastePrompt(screen.getByRole("textbox"), "/mcp")
    await user.keyboard("{Enter}")
    expect(useUiOverlayStore.getState().commandPanel).toEqual({
      kind: "mcp",
      sessionId: "session_1",
    })
    expect(
      screen
        .getByRole("region", { name: "MCP status" })
        .closest(".composer-suggestion-panel"),
    ).not.toBeNull()
    expect(admitInput).not.toHaveBeenCalled()
  })

  it("opens the existing model picker from the command menu", async () => {
    const user = userEvent.setup()
    useSessionStore.setState({ selection: { sessionId: "session_1" } })
    render(<Composer />)

    await pastePrompt(screen.getByRole("textbox"), "/model")
    await user.keyboard("{Enter}")
    expect(useUiOverlayStore.getState().modelPickerRevision).toBe(1)
    expect(useSessionStore.getState().promptDraft).toEqual(inputParts(""))
  })

  it("completes compact as text instead of executing while images are staged", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn((_parts: InputDraft) => Promise.resolve())
    useSessionStore.setState({
      admitInput,
      selection: { sessionId: "session_1" },
      promptDraft: createUserInput("/com", [draftImage("high")]),
    })
    render(<Composer />)

    await selectPrompt(screen.getByRole("textbox"), 4)
    await user.keyboard("{Enter}")

    expect(admitInput).not.toHaveBeenCalled()
    expect(useSessionStore.getState().promptDraft).toEqual(
      createUserInput("/compact", [draftImage("high")]),
    )
    expect(screen.getByRole("button", { name: "Send" })).toHaveProperty(
      "disabled",
      true,
    )
    // The exact match stays listed, but executing again is still blocked.
    expect(screen.getByRole("listbox")).toBeDefined()
    await user.keyboard("{Enter}")
    expect(admitInput).not.toHaveBeenCalled()
  })

  it("completes the command as text while the session model is restoring", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn((_parts: InputDraft) => Promise.resolve())
    useSessionStore.setState({
      admitInput,
      selection: { sessionId: "session_1" },
      restoringModelSelectionFor: "session_1",
    })
    render(<Composer />)

    await user.click(screen.getByRole("textbox"))
    await pastePrompt(screen.getByRole("textbox"), "/com")
    await user.keyboard("{Enter}")

    expect(admitInput).not.toHaveBeenCalled()
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("/compact"),
    )
  })

  it("dismisses with Escape until the query changes", async () => {
    const user = userEvent.setup()
    useSessionStore.setState({ selection: { sessionId: "session_1" } })
    render(<Composer />)

    const textarea = screen.getByRole("textbox")
    await user.click(textarea)
    await pastePrompt(screen.getByRole("textbox"), "/")
    expect(screen.getByRole("listbox")).toBeDefined()

    expect(fireEvent.keyDown(textarea, { key: "Escape", keyCode: 27 })).toBe(
      false,
    )
    expect(screen.queryByRole("listbox")).toBeNull()

    await pastePrompt(screen.getByRole("textbox"), "c")
    expect(screen.getByRole("listbox")).toBeDefined()
  })

  it("stays closed once the draft takes arguments", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn((_parts: InputDraft) => Promise.resolve())
    useSessionStore.setState({
      admitInput,
      selection: { sessionId: "session_1" },
    })
    render(<Composer />)

    await user.click(screen.getByRole("textbox"))
    await pastePrompt(screen.getByRole("textbox"), "/compact now")

    expect(screen.queryByRole("listbox")).toBeNull()

    await user.keyboard("{Enter}")
    expect(admitInput).toHaveBeenCalledWith(
      inputParts("/compact now"),
      undefined,
    )
  })

  it("lets Shift+Enter insert a newline while the menu is open", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn((_parts: InputDraft) => Promise.resolve())
    useSessionStore.setState({
      admitInput,
      selection: { sessionId: "session_1" },
    })
    render(<Composer />)

    await user.click(screen.getByRole("textbox"))
    await pastePrompt(screen.getByRole("textbox"), "/com")
    await user.keyboard("{Shift>}{Enter}{/Shift}")

    expect(admitInput).not.toHaveBeenCalled()
    expect(useSessionStore.getState().promptDraft).toEqual(inputParts("/com\n"))
  })
})

describe("goal command", () => {
  beforeEach(() => localStorage.clear())

  it.each([
    "/goal",
    "/goal Ship the feature",
  ])("retains unsent images when handling %s locally", async (command) => {
    const user = userEvent.setup()
    const image = {
      ...draftImage("high"),
      file: {
        rolloutId: "draft_goal",
        path: `attachments/staging/goal/${command.length}.png`,
      },
    }
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      promptDraft: createUserInput(command, [image]),
      setGoal: vi.fn(async () => true),
    })
    render(<Composer />)
    await user.click(screen.getByRole("button", { name: "Send" }))
    await waitFor(() =>
      expect(useSessionStore.getState().promptDraft).toEqual(
        createUserInput("", [image]),
      ),
    )
    expect(
      window.yakitoriDesktop?.discardDraftAttachments,
    ).not.toHaveBeenCalled()
  })

  it("creates a session for a goal entered in a new draft without admitting a user message", async () => {
    const user = userEvent.setup()
    respondWithSessionCreate()
    const respond = fakeRef.current.respond
    fakeRef.current.respond = (method, params) => {
      if (method === "goal/set") {
        return {
          goal: {
            id: "goal_1",
            threadId: createdSession.id,
            objective: "Ship the feature",
            status: "active",
            tokensUsed: 0,
            timeUsedSeconds: 0,
            createdAt: createdSession.createdAt,
            updatedAt: createdSession.updatedAt,
          },
        }
      }
      return respond(method, params)
    }
    useSessionStore.setState({
      promptDraft: inputParts("/goal Ship the feature"),
    })
    render(<Composer />)
    await user.click(screen.getByRole("button", { name: "Send" }))
    await waitFor(() => {
      expect(useSessionStore.getState().selectedSession?.goal?.objective).toBe(
        "Ship the feature",
      )
    })
    expect(fakeRef.current.requestsFor("session/create")).toHaveLength(1)
    expect(fakeRef.current.requestsFor("goal/set")[0]?.params).toEqual({
      sessionId: createdSession.id,
      objective: "Ship the feature",
      reviewer: { kind: "self" },
      status: "active",
      inputId: null,
    })
    for (const method of [
      "session/input",
      "session/input/queue",
      "session/input/steer",
    ]) {
      expect(fakeRef.current.requestsFor(method)).toHaveLength(0)
    }
    expect(useSessionStore.getState().promptDraft ?? []).toEqual(inputParts(""))
  })

  it("completes /goal from the menu and sets the session goal on submit", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn((_parts: InputDraft) => Promise.resolve())
    const setGoal = vi.fn().mockResolvedValue(true)
    const reviewer = {
      kind: "native",
      selection: { provider: "test", model: "review", effort: "high" },
    } as const
    rememberGoalReviewer(reviewer)
    useSessionStore.setState({
      admitInput,
      setGoal,
      selection: { sessionId: "session_1" },
    })
    render(<Composer />)

    const textarea = screen.getByRole("textbox")
    await user.click(textarea)
    await pastePrompt(textarea, "/g")

    const menu = screen.getByRole("listbox", { name: "Slash commands" })
    expect(menu.textContent).toContain("Goal")
    expect(menu.textContent).not.toContain("/goal")
    await user.keyboard("{Enter}")
    expect(useSessionStore.getState().promptDraft).toEqual(inputParts("/goal "))

    await user.keyboard("ship the feature")
    await user.keyboard("{Enter}")
    expect(setGoal).toHaveBeenCalledWith({
      sessionId: "session_1",
      objective: "ship the feature",
      reviewer,
      status: "active",
      inputId: null,
    })
    expect(admitInput).not.toHaveBeenCalled()
    expect(useSessionStore.getState().promptDraft ?? []).toEqual(inputParts(""))
  })

  it.each([
    ["complete", "native"],
    ["budget_limited", "native"],
    ["paused", "self"],
  ] as const)("selects the reviewer for /goal text after a %s goal", async (status, expectedKind) => {
    const setGoal = vi.fn().mockResolvedValue(true)
    rememberGoalReviewer({
      kind: "native",
      selection: { provider: "test", model: "preferred" },
    })
    useSessionStore.setState({
      setGoal,
      promptDraft: inputParts("/goal Check the layout"),
      selection: { sessionId: createdSession.id },
      selectedSession: {
        ...createdSession,
        goal: {
          id: "previous",
          threadId: createdSession.id,
          status,
          objective: "Build the layout",
          reviewer: { kind: "self" },
          tokensUsed: 100,
          timeUsedSeconds: 1,
          createdAt: createdSession.createdAt,
          updatedAt: createdSession.updatedAt,
        },
      },
    })
    render(<Composer />)
    await userEvent.setup().click(screen.getByRole("button", { name: "Send" }))
    expect(setGoal.mock.calls[0]?.[0]).toMatchObject({
      objective: "Check the layout",
      reviewer: { kind: expectedKind },
      status: "active",
    })
  })

  it("opens the goal editor on a bare /goal submit", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn((_parts: InputDraft) => Promise.resolve())
    useSessionStore.setState({
      admitInput,
      selection: { sessionId: "session_1" },
      promptDraft: inputParts("/goal"),
    })
    render(<Composer />)

    await user.click(screen.getByRole("textbox"))
    // The first Enter lets the open command menu complete "/goal "; the
    // second submits the bare directive.
    await user.keyboard("{Enter}")
    await user.keyboard("{Enter}")
    const workspace = useWorkspaceStore.getState()
    const { open, activeId } = selectWorkspacePresentation(workspace)
    expect(open).toBe(true)
    expect(workspace.tabs.find((tab) => tab.id === activeId)).toMatchObject({
      kind: "goal",
      mode: "edit",
    })
    expect(admitInput).not.toHaveBeenCalled()
  })
})

describe("file mention popup", () => {
  it("picks a file with Enter, replacing the @token with a chip", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn((_parts: InputDraft) => Promise.resolve())
    fakeRef.current.respond = (method, params) => {
      if (method === "workspace/findFiles") {
        // The picker caches a one-shot index fetch and filters client-side.
        expect((params as { query: string }).query).toBe("")
        return {
          paths: [
            "src/gui/app.tsx",
            "src/gui/app-store.ts",
            "src/gui/app.test.tsx",
          ],
          truncated: false,
        }
      }
      throw new ApiRequestError("not found", "not_found")
    }
    useSessionStore.setState({
      admitInput,
      selection: { sessionId: "session_1" },
      selectedSession: { ...createdSession, workingDirectory: "/repo" },
    })
    render(<Composer />)

    await user.click(screen.getByRole("textbox"))
    await pastePrompt(screen.getByRole("textbox"), "review @app")

    const menu = await screen.findByRole("listbox", {
      name: "Context",
    })
    await waitFor(() => expect(menu.textContent).toContain("app.tsx"))

    await user.keyboard("{ArrowDown}{Enter}")
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("review [@app-store.ts](src/gui/app-store.ts) "),
    )
    expect(admitInput).not.toHaveBeenCalled()
    expect(
      screen
        .getByRole("textbox")
        .querySelector("[data-file-path]")
        ?.getAttribute("data-file-path"),
    ).toBe("src/gui/app-store.ts")
  })

  it("unifies actions, side chats, skills, conversations, browser tabs, and cross-category search under @", async () => {
    const user = userEvent.setup()
    fakeRef.current.respond = (method) => {
      if (method === "session/listSideChats")
        return {
          sideChats: [
            {
              id: "side_cache",
              rolloutId: "r_side_cache",
              title: "Investigate cache expiry",
              running: true,
              updatedAt: "2026-12-18T01:30:00.000Z",
            },
          ],
        }
      if (method === "workbench/list")
        return {
          sessions: [
            {
              id: "sess_other",
              title: "ACP transport cleanup",
              workingDirectory: "/repo",
              createdAt: "2026-12-17T10:00:00.000Z",
              updatedAt: "2026-12-18T00:10:00.000Z",
            },
          ],
        }
      if (method === "workspace/findFiles")
        return {
          paths: ["src/core/session-cache-expiry.ts"],
          truncated: false,
        }
      throw new ApiRequestError("not found", "not_found")
    }
    useWorkspaceStore.setState({
      sessionId: "session_1",
      presentationBySession: {
        "": { open: false, expanded: false, activeId: undefined },
        session_1: { open: true, expanded: false, activeId: "tab_browser_1" },
      },
      tabs: [
        {
          id: "tab_browser_1",
          kind: "browser",
          workspaceSessionId: "session_1",
          title: "ACP Spec",
          initialUrl: "https://agentclientprotocol.com/spec",
        },
      ],
    })
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      selectedSession: { ...createdSession, workingDirectory: "/repo" },
      sessionSkills: [
        {
          name: "review",
          description: "Inspect changes",
          path: "/repo/.agents/skills/review/SKILL.md",
          scope: "repo",
        },
      ],
    })

    render(<Composer />)
    const editor = screen.getByRole("textbox", { name: "Message the Mate" })
    await user.click(editor)
    await pastePrompt(editor, "@")

    const menu = await screen.findByRole("listbox", { name: "Context" })
    await waitFor(() => {
      expect(menu.textContent).toContain("Side chats")
      expect(menu.textContent).toContain("Investigate cache expiry")
      expect(menu.textContent).toContain("Conversations")
      expect(menu.textContent).toContain("ACP transport cleanup")
      expect(menu.textContent).toContain("Tabs")
      expect(menu.textContent).toContain("ACP Spec")
      expect(menu.textContent).toContain("Review")
      expect(menu.textContent).toContain(
        "Type to search files or conversations",
      )
    })

    await user.click(
      within(menu).getByRole("option", { name: /Investigate cache expiry/ }),
    )
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("[@Investigate cache expiry](yakitori://side-chat/side_cache) "),
    )
    expect(
      editor
        .querySelector('[data-mention-kind="side_chat"]')
        ?.getAttribute("data-session-id"),
    ).toBe("side_cache")

    // Filtering after @ matches across categories (conversations + files).
    await pastePrompt(editor, "@cache")
    await waitFor(() => {
      const filtered = screen.getByRole("listbox", { name: "Context" })
      expect(filtered.textContent).toContain("session-cache-expiry.ts")
    })
  })
})

describe("skill mention popup", () => {
  const templateCreator = {
    name: "Template Creator",
    description: "Creates project templates",
    path: "/repo/.agents/skills/template-creator/SKILL.md",
    scope: "repo" as const,
  }
  const changelogWriter = {
    name: "Changelog Writer",
    description: "Writes changelogs",
    path: "/repo/.agents/skills/changelog-writer/SKILL.md",
    scope: "repo" as const,
  }

  function skillsState() {
    return {
      selection: { sessionId: "session_1" },
      sessionSkills: [templateCreator, changelogWriter],
    }
  }

  it("picks a skill with Enter, replacing the $token with a chip", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn((_parts: InputDraft) => Promise.resolve())
    useSessionStore.setState({ ...skillsState(), admitInput })
    render(<Composer />)

    const textarea = screen.getByRole("textbox")
    await user.click(textarea)
    await pastePrompt(screen.getByRole("textbox"), "use $tem")

    const menu = screen.getByRole("listbox", { name: "Skills" })
    expect(menu.textContent).toContain("Template Creator")
    expect(menu.textContent).not.toContain("Changelog Writer")

    await user.keyboard("{Enter}")
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts(
        "use [$Template Creator](/repo/.agents/skills/template-creator/SKILL.md) ",
      ),
    )
    expect(admitInput).not.toHaveBeenCalled()
    expect(
      screen
        .getByRole("textbox")
        .querySelector("[data-skill-path]")
        ?.getAttribute("data-skill-path"),
    ).toBe("/repo/.agents/skills/template-creator/SKILL.md")
  })

  it("sends a skill-only draft and clears the chips after admission", async () => {
    const user = userEvent.setup()
    window.localStorage.clear()
    fakeRef.current.respond = (method, params) => {
      if (method === "session/input") {
        const body = params as { requestId: string }
        return {
          content: requestedInputContent(body.requestId),
          requestId: body.requestId,
          inputId: "input_1",
          event: createEventEnvelope({
            sessionId: "session_1",
            seq: 1,
            event: {
              type: EventType.InputAdmitted,
              data: {
                requestId: body.requestId,
                inputId: "input_1",
                role: InputRole.User,
                content: inputFixture(
                  inputParts(skillMentionText(templateCreator)),
                ),
              },
            },
          }),
        }
      }
      if (method === "workbench/list") {
        return { sessions: [] }
      }
      throw new ApiRequestError("not found", "not_found")
    }
    useSessionStore.setState(skillsState())
    render(<Composer />)

    await user.click(screen.getByRole("textbox"))
    await pastePrompt(screen.getByRole("textbox"), "$tem")
    await user.keyboard("{Enter}")
    expect(
      screen.getByRole("textbox").querySelector("[data-skill-path]"),
    ).not.toBeNull()

    await user.click(screen.getByRole("button", { name: "Send" }))

    await waitFor(() => {
      expect(useSessionStore.getState().promptDraft).toBeUndefined()
      expect(
        screen.getByRole("textbox").querySelector("[data-skill-path]"),
      ).toBeNull()
    })
    const admissions = fakeRef.current.requestsFor("session/input")
    expect(admissions).toHaveLength(1)
    expect(admissions[0]?.params).toMatchObject({
      sessionId: "session_1",
      content: inputFixture(inputParts(skillMentionText(templateCreator))),
    })
  })

  it("cycles the sorted skill list and inserts the selected skill with Tab", async () => {
    const user = userEvent.setup()
    useSessionStore.setState(skillsState())
    render(<Composer />)

    await user.click(screen.getByRole("textbox"))
    await pastePrompt(screen.getByRole("textbox"), "$")
    await user.keyboard("{ArrowDown}{Tab}")

    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts(`${skillMentionText(templateCreator)} `),
    )
  })

  it("does not list an already picked skill again", async () => {
    const user = userEvent.setup()
    useSessionStore.setState({
      ...skillsState(),
      promptDraft: inputParts(`${skillMentionText(templateCreator)} `),
    })
    render(<Composer />)

    await user.click(screen.getByRole("textbox"))
    await pastePrompt(screen.getByRole("textbox"), "$")

    const menu = screen.getByRole("listbox", { name: "Skills" })
    expect(menu.textContent).toContain("Changelog Writer")
    expect(menu.textContent).not.toContain("Template Creator")
  })

  it("dismisses with Escape until the query changes", async () => {
    const user = userEvent.setup()
    useSessionStore.setState(skillsState())
    render(<Composer />)

    await user.click(screen.getByRole("textbox"))
    await pastePrompt(screen.getByRole("textbox"), "$")
    expect(screen.getByRole("listbox", { name: "Skills" })).toBeDefined()

    await user.keyboard("{Escape}")
    expect(screen.queryByRole("listbox", { name: "Skills" })).toBeNull()

    await pastePrompt(screen.getByRole("textbox"), "t")
    expect(screen.getByRole("listbox", { name: "Skills" })).toBeDefined()
  })

  it("closes the mention popup when the cursor leaves the trailing token", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn((_parts: InputDraft) => Promise.resolve())
    useSessionStore.setState({ ...skillsState(), admitInput })
    render(<Composer />)

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.click(textarea)
    await pastePrompt(screen.getByRole("textbox"), "use $tem")
    expect(screen.getByRole("listbox", { name: "Skills" })).toBeDefined()

    await selectPrompt(textarea, 2)
    expect(screen.queryByRole("listbox", { name: "Skills" })).toBeNull()

    await user.keyboard("{Enter}")
    expect(admitInput).toHaveBeenCalledWith(inputParts("use $tem"), undefined)
  })

  it("treats a command with inline skills as ordinary message text", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn(async () => {})
    const draft = `/compact ${skillMentionText(templateCreator)}`
    useSessionStore.setState({
      ...skillsState(),
      admitInput,
      promptDraft: inputParts(draft),
    })
    render(<Composer />)
    await user.click(screen.getByRole("button", { name: "Send" }))
    expect(admitInput).toHaveBeenCalledWith(inputParts(draft), undefined)
  })
})

describe("model selector", () => {
  function selectModelState() {
    return {
      selection: { sessionId: "session_1" },
      providers: [
        {
          name: "openai",
          displayName: "OpenAI",
          defaultModel: "gpt-5.1-codex",
          models: [
            {
              id: "gpt-5.1-codex",
              displayName: "GPT 5.1 Codex",
              instructionProfileId: "codex",
              efforts: ["low", "medium", "high"],
              speeds: ["standard", "fast"],
            },
            {
              id: "gpt-5",
              displayName: "GPT-5",
              instructionProfileId: "codex",
              efforts: ["low", "medium", "high"],
              speeds: ["standard", "fast"],
            },
          ],
        },
        {
          name: "codex",
          displayName: "Codex",
          models: [
            {
              id: "gpt-5.6-sol",
              displayName: "GPT-5.6 Sol",
              instructionProfileId: "codex",
              efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
              defaultEffort: "low",
              speeds: ["standard", "fast"],
            },
          ],
        },
        {
          name: "kimi-code",
          displayName: "Kimi Code",
          models: [
            {
              id: "kimi-for-coding",
              displayName: "K2.7 Coding",
              instructionProfileId: "kimi-code",
            },
            {
              id: "k3",
              displayName: "K3",
              instructionProfileId: "kimi-code",
              efforts: ["low", "high", "max"],
              defaultEffort: "max",
            },
          ],
        },
        {
          name: "anthropic",
          displayName: "Anthropic",
          models: [
            {
              id: "claude-sonnet-4-6",
              displayName: "Claude Sonnet 4.6",
              instructionProfileId: "anthropic",
              efforts: ["low", "medium", "high"],
            },
          ],
        },
        {
          name: "grok",
          displayName: "xAI",
          models: [
            {
              id: "grok-4.20-non-reasoning",
              displayName: "Grok 4.20 Non-Reasoning",
              instructionProfileId: "default",
            },
          ],
        },
      ],
      defaultProvider: "openai",
      defaultModel: "gpt-5.1-codex",
    }
  }

  const combinedSelector = () =>
    screen.getByRole("button", { name: "Select model and effort" })

  async function openEffortMenu(user: ReturnType<typeof userEvent.setup>) {
    if (screen.queryByRole("slider", { name: "Reasoning effort" }) === null)
      await user.click(combinedSelector())
  }

  async function openModelMenu(user: ReturnType<typeof userEvent.setup>) {
    let modelStep = screen.queryByRole("button", { name: "Select model" })
    if (modelStep === null) {
      await user.click(combinedSelector())
      modelStep = screen.queryByRole("button", { name: "Select model" })
    }
    if (modelStep !== null) await user.click(modelStep)
  }

  it("labels the pill with session current instead of the last started turn", () => {
    const started = createEventEnvelope({
      sessionId: "session_1",
      seq: 2,
      event: {
        type: EventType.TurnStarted,
        data: {
          turnId: "turn_1",
          inputId: "input_1",
        },
      },
    })
    setTestRendererState({
      ...selectModelState(),
      execution: reduceExecutionView(createExecutionViewState(), {
        type: "durable",
        event: started,
      }),
      modelSelections: {
        session_1: {
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          effort: "low",
        },
      },
    })
    render(<Composer />)

    expect(combinedSelector().textContent).toContain("Claude Sonnet 4.6")
    expect(combinedSelector().textContent).toContain("Low")
  })

  it("groups model choices under vendor names without a Default action", async () => {
    const user = userEvent.setup()
    window.localStorage.clear()
    setTestRendererState({ ...selectModelState(), modelSelections: {} })
    const { container } = render(<Composer />)

    await openModelMenu(user)

    expect(
      container.querySelector("[data-model-picker]")?.textContent,
    ).toContain("Select model")
    expect(screen.queryByRole("button", { name: /^Default/ })).toBeNull()
    expect(screen.getAllByRole("group")).toHaveLength(5)
    expect(
      within(screen.getByRole("group", { name: "Kimi Code" })).getByRole(
        "button",
        { name: "K3" },
      ),
    ).toBeDefined()
    expect(
      within(screen.getByRole("group", { name: "OpenAI" })).getByRole(
        "button",
        { name: "GPT 5.1 Codex" },
      ),
    ).toBeDefined()
    expect(screen.queryByText("anthropic")).toBeNull()
    expect(
      screen.getByRole("button", { name: "Claude Sonnet 4.6" }),
    ).toBeDefined()
    expect(
      screen.getByRole("button", { name: "Grok 4.20 Non-Reasoning" }),
    ).toBeDefined()
  })

  it("guides an empty model picker to account settings", async () => {
    const user = userEvent.setup()
    setTestRendererState({
      ...selectModelState(),
      providers: [],
      modelSelections: {},
    })
    render(<Composer />)

    expect(combinedSelector().textContent).toBe("Select model")
    await user.click(combinedSelector())
    expect(screen.queryByRole("group")).toBeNull()
    await user.click(screen.getByRole("button", { name: "Manage accounts" }))
    expect(useUiOverlayStore.getState().settingsSection).toBe("providers")
  })

  it.each([
    "preference",
    "session",
  ])("recovers an unavailable %s choice only after an explicit model selection", async (source) => {
    const user = userEvent.setup()
    const unavailable = {
      provider: "removed-account",
      model: "old-model",
      effort: "max",
    }
    setTestRendererState({
      ...selectModelState(),
      modelSelections: source === "session" ? { session_1: unavailable } : {},
      userPreference: source === "preference" ? unavailable : undefined,
    })
    render(<Composer />)

    expect(combinedSelector().textContent).toBe("Select model")
    expect(combinedSelector().textContent).not.toContain("removed-account")
    expect(
      source === "session"
        ? useSessionStore.getState().modelSelections.session_1
        : useProvidersStore.getState().userPreference,
    ).toEqual(unavailable)
    await user.click(combinedSelector())
    expect(screen.queryByRole("button", { name: /^Default/ })).toBeNull()
    expect(useUiOverlayStore.getState().settingsSection).toBeUndefined()
    await user.click(screen.getByRole("button", { name: "GPT 5.1 Codex" }))
    expect(useSessionStore.getState().modelSelections.session_1).toEqual({
      provider: "openai",
      model: "gpt-5.1-codex",
    })
    await waitFor(() => {
      expect(useProvidersStore.getState().userPreference).toEqual({
        provider: "openai",
        model: "gpt-5.1-codex",
      })
    })
  })

  it("keeps a selected hidden model usable while omitting it from new choices", async () => {
    const user = userEvent.setup()
    const state = selectModelState()
    setTestRendererState({
      ...state,
      modelSelections: {
        session_1: { provider: "openai", model: "gpt-5.1-codex" },
      },
      providers: state.providers.map((provider) => ({
        ...provider,
        models: provider.models.map((model) =>
          model.id === "gpt-5.1-codex" ? { ...model, visible: false } : model,
        ),
      })),
    })
    render(<Composer />)

    expect(combinedSelector().textContent).toContain("GPT 5.1 Codex")
    await openModelMenu(user)
    expect(screen.queryByRole("button", { name: "GPT 5.1 Codex" })).toBeNull()
    expect(
      screen.getByRole("button", { name: "Claude Sonnet 4.6" }),
    ).toBeDefined()
  })

  it("does not offer providers that require login", async () => {
    const user = userEvent.setup()
    window.localStorage.clear()
    const state = selectModelState()
    setTestRendererState({
      ...state,
      providers: state.providers.map((provider) =>
        provider.name === "codex"
          ? { ...provider, availability: "requires_login" as const }
          : provider,
      ),
      modelSelections: {},
    })
    render(<Composer />)

    await openModelMenu(user)

    expect(screen.queryByText("codex")).toBeNull()
    expect(screen.queryByRole("button", { name: "GPT-5.6 Sol" })).toBeNull()
    expect(screen.getByRole("button", { name: "GPT 5.1 Codex" })).toBeDefined()
  })

  it("persists a clicked model per session, keeping a supported effort", async () => {
    const user = userEvent.setup()
    window.localStorage.clear()
    setTestRendererState({
      ...selectModelState(),
      modelSelections: {
        session_1: { provider: "openai", model: "gpt-5", effort: "low" },
      },
    })
    render(<Composer />)

    await openModelMenu(user)
    await user.click(screen.getByRole("button", { name: "GPT 5.1 Codex" }))

    expect(combinedSelector().getAttribute("aria-expanded")).toBe("true")
    expect(
      screen.getByRole("slider", { name: "Reasoning effort" }),
    ).toBeDefined()
    expect(useSessionStore.getState().modelSelections).toEqual({
      session_1: { provider: "openai", model: "gpt-5.1-codex", effort: "low" },
    })
    await waitFor(() => {
      expect(fakeRef.current.requestsFor("userPreference/write")).toEqual([
        {
          method: "userPreference/write",
          params: {
            provider: "openai",
            model: "gpt-5.1-codex",
            effort: "low",
          },
        },
      ])
    })
    expect(JSON.parse(getClientState("modelSelections") ?? "{}")).toEqual({
      session_1: { provider: "openai", model: "gpt-5.1-codex", effort: "low" },
    })

    // Claude offers the same effort levels, so the pinned effort survives.
    await openModelMenu(user)
    await user.click(screen.getByRole("button", { name: "Claude Sonnet 4.6" }))

    expect(useSessionStore.getState().modelSelections).toEqual({
      session_1: {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        effort: "low",
      },
    })
    expect(
      screen.getByRole("slider", { name: "Reasoning effort" }),
    ).toBeDefined()
    expect(screen.queryByRole("button", { name: /speed/ })).toBeNull()

    // K3 does not offer OpenAI's "medium", so switching drops that effort.
    useSessionStore.setState({
      modelSelections: {
        session_1: {
          provider: "openai",
          model: "gpt-5.1-codex",
          effort: "medium",
        },
      },
    })
    await openModelMenu(user)
    await user.click(screen.getByRole("button", { name: "K3" }))

    expect(useSessionStore.getState().modelSelections).toEqual({
      session_1: { provider: "kimi-code", model: "k3" },
    })
  })

  it("rebuilds the effort stops from the newly selected model", async () => {
    const user = userEvent.setup()
    window.localStorage.clear()
    setTestRendererState({ ...selectModelState(), modelSelections: {} })
    const { container } = render(<Composer />)

    await openEffortMenu(user)
    const popover = container.querySelector("[data-model-picker]")
    expect(popover).not.toBeNull()
    expect(
      screen.getByRole("slider", { name: "Reasoning effort" }),
    ).toBeDefined()
    expect(screen.getByRole("button", { name: "low" })).toBeDefined()
    expect(screen.getByRole("button", { name: "medium" })).toBeDefined()
    expect(screen.getByRole("button", { name: "high" })).toBeDefined()
    expect(screen.getByRole("button", { name: "Use fast speed" })).toBeDefined()
    await user.click(screen.getByRole("button", { name: "Select model" }))
    expect(container.querySelector("[data-model-picker]")).toBe(popover)
    await user.click(screen.getByRole("button", { name: "K3" }))

    expect(container.querySelector("[data-model-picker]")).toBe(popover)
    expect(combinedSelector().getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByRole("button", { name: "low" })).toBeDefined()
    expect(screen.getByRole("button", { name: "high" })).toBeDefined()
    expect(screen.getByRole("button", { name: "max" })).toBeDefined()
    expect(screen.queryByRole("button", { name: "medium" })).toBeNull()
    const slider = screen.getByRole("slider", { name: "Reasoning effort" })
    expect(slider.getAttribute("aria-valuetext")).toBe("max")
    expect(document.activeElement).toBe(slider)
    expect(useSessionStore.getState().modelSelections.session_1).toEqual({
      provider: "kimi-code",
      model: "k3",
    })
  })

  it("pins an effort for the effective model without a reset action", async () => {
    const user = userEvent.setup()
    window.localStorage.clear()
    setTestRendererState({ ...selectModelState(), modelSelections: {} })
    render(<Composer />)

    await openEffortMenu(user)
    await user.click(screen.getByRole("button", { name: "high" }))

    expect(useSessionStore.getState().modelSelections).toEqual({
      session_1: { provider: "openai", model: "gpt-5.1-codex", effort: "high" },
    })
    expect(combinedSelector().textContent).toBe("Select effort")
    await user.click(combinedSelector())
    expect(combinedSelector().textContent).toContain("High")

    expect(
      screen.queryByRole("button", { name: "Reset effort to default" }),
    ).toBeNull()
  })

  it("gives each model's top effort stop its dedicated animated presentation", async () => {
    const user = userEvent.setup()
    window.localStorage.clear()
    setTestRendererState({
      ...selectModelState(),
      modelSelections: {
        session_1: {
          provider: "codex",
          model: "gpt-5.6-sol",
          effort: "ultra",
        },
      },
    })
    render(<Composer />)

    await openEffortMenu(user)

    expect(
      screen
        .getByRole("slider", { name: "Reasoning effort" })
        .getAttribute("data-peak"),
    ).toBe("true")
    expect(
      screen
        .getByRole("button", { name: "Select model" })
        .querySelector(".effort-peak-label")?.textContent,
    ).toContain("Ultra")

    // One stop below the top loses the presentation.
    await user.click(screen.getByRole("button", { name: "max" }))
    expect(
      screen
        .getByRole("slider", { name: "Reasoning effort" })
        .getAttribute("data-peak"),
    ).toBe("false")

    // K3's top stop is max: the effect follows the stop, not the ultra name.
    await user.click(screen.getByRole("button", { name: "Select model" }))
    await user.click(screen.getByRole("button", { name: "K3" }))
    expect(
      screen
        .getByRole("slider", { name: "Reasoning effort" })
        .getAttribute("data-peak"),
    ).toBe("true")
    expect(
      screen
        .getByRole("button", { name: "Select model" })
        .querySelector(".effort-peak-label")?.textContent,
    ).toContain("Max")
  })

  it("shows the model's catalog default stop when no effort is pinned", async () => {
    const user = userEvent.setup()
    window.localStorage.clear()
    setTestRendererState({
      ...selectModelState(),
      modelSelections: {
        session_1: { provider: "codex", model: "gpt-5.6-sol" },
      },
    })
    render(<Composer />)

    expect(combinedSelector().textContent).toContain("Low")

    await openEffortMenu(user)
    const slider = screen.getByRole("slider", { name: "Reasoning effort" })
    expect(slider.getAttribute("aria-valuenow")).toBe("0")
    expect(slider.getAttribute("aria-valuetext")).toBe("low")
    expect(slider.getAttribute("data-peak")).toBe("false")

    // The default is display-only: nothing is pinned.
    expect(useSessionStore.getState().modelSelections.session_1).toEqual({
      provider: "codex",
      model: "gpt-5.6-sol",
    })
    expect(
      screen.queryByRole("button", { name: "Reset effort to default" }),
    ).toBeNull()
  })

  it("opens model selection directly when the effective model offers no effort", async () => {
    const user = userEvent.setup()
    window.localStorage.clear()
    setTestRendererState({
      ...selectModelState(),
      modelSelections: {
        session_1: { provider: "grok", model: "grok-4.20-non-reasoning" },
      },
    })
    render(<Composer />)

    await user.click(combinedSelector())
    expect(
      screen.queryByRole("slider", { name: "Reasoning effort" }),
    ).toBeNull()
    expect(
      screen
        .getByRole("button", { name: "Grok 4.20 Non-Reasoning" })
        .getAttribute("aria-pressed"),
    ).toBe("true")
    expect(
      screen
        .getByRole("button", { name: "GPT 5.1 Codex" })
        .getAttribute("aria-pressed"),
    ).toBe("false")
    await user.click(screen.getByRole("button", { name: "GPT 5.1 Codex" }))
    expect(
      screen.getByRole("slider", { name: "Reasoning effort" }),
    ).toBeDefined()

    await user.click(screen.getByRole("button", { name: "Select model" }))
    await user.click(
      screen.getByRole("button", { name: "Grok 4.20 Non-Reasoning" }),
    )
    expect(combinedSelector().getAttribute("aria-expanded")).toBe("false")
  })

  it("pins and clears a speed tier for codex models", async () => {
    const user = userEvent.setup()
    window.localStorage.clear()
    setTestRendererState({
      ...selectModelState(),
      modelSelections: {
        session_1: { provider: "codex", model: "gpt-5.6-sol", effort: "high" },
      },
    })
    render(<Composer />)

    await openEffortMenu(user)
    expect(combinedSelector().textContent).toBe("Select effort")
    await user.click(screen.getByRole("button", { name: "Use fast speed" }))
    expect(combinedSelector().textContent).toBe("Select effort")

    // Picking a speed keeps the pinned effort.
    expect(useSessionStore.getState().modelSelections).toEqual({
      session_1: {
        provider: "codex",
        model: "gpt-5.6-sol",
        effort: "high",
        speed: "fast",
      },
    })
    expect(JSON.parse(getClientState("modelSelections") ?? "{}")).toEqual({
      session_1: {
        provider: "codex",
        model: "gpt-5.6-sol",
        effort: "high",
        speed: "fast",
      },
    })

    await user.click(screen.getByRole("button", { name: "Use standard speed" }))

    expect(useSessionStore.getState().modelSelections).toEqual({
      session_1: { provider: "codex", model: "gpt-5.6-sol", effort: "high" },
    })
  })

  it("shows the standard speed state for an explicit standard speed", async () => {
    const user = userEvent.setup()
    window.localStorage.clear()
    setTestRendererState({
      ...selectModelState(),
      modelSelections: {
        session_1: {
          provider: "codex",
          model: "gpt-5.6-sol",
          speed: "standard",
        },
      },
    })
    render(<Composer />)

    await openEffortMenu(user)

    expect(screen.getByRole("button", { name: "Use fast speed" })).toBeDefined()
    expect(
      screen.queryByRole("button", { name: "Use standard speed" }),
    ).toBeNull()
  })

  it("checks the effective model and records each explicit choice without a Default action", async () => {
    const user = userEvent.setup()
    window.localStorage.clear()
    setTestRendererState({ ...selectModelState(), modelSelections: {} })
    render(<Composer />)

    await openModelMenu(user)

    expect(screen.queryByRole("button", { name: /^Default/ })).toBeNull()
    expect(
      screen
        .getByRole("button", { name: "GPT 5.1 Codex" })
        .getAttribute("aria-pressed"),
    ).toBe("true")

    await user.click(screen.getByRole("button", { name: "GPT-5" }))

    expect(useSessionStore.getState().modelSelections).toEqual({
      session_1: { provider: "openai", model: "gpt-5" },
    })
    expect(combinedSelector().textContent).toBe("Select effort")
    await user.click(combinedSelector())
    expect(combinedSelector().textContent).toContain("GPT-5")

    await openModelMenu(user)
    expect(
      screen
        .getByRole("button", { name: "GPT-5" })
        .getAttribute("aria-pressed"),
    ).toBe("true")
    await user.click(screen.getByRole("button", { name: "GPT 5.1 Codex" }))
    expect(useSessionStore.getState().modelSelections.session_1).toEqual({
      provider: "openai",
      model: "gpt-5.1-codex",
    })
  })
})

describe("unified composer suggestions", () => {
  const skill = {
    name: "review",
    description: "Review changes",
    path: "/skills/review/SKILL.md",
    scope: "user" as const,
  }

  it("selects a skill through slash without submitting a message", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn(async () => {})
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      sessionSkills: [skill],
      admitInput,
    })
    render(<Composer />)
    await pastePrompt(screen.getByRole("textbox"), "/rev")
    await user.keyboard("{Enter}")
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts(`${skillMentionText(skill)} `),
    )
    expect(admitInput).not.toHaveBeenCalled()
  })

  it("selects commands with Tab like the inline Codex command menu", async () => {
    const user = userEvent.setup()
    const admitInput = vi.fn(async () => {})
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      admitInput,
    })
    render(<Composer />)
    await pastePrompt(screen.getByRole("textbox"), "/com")
    await user.keyboard("{Tab}")
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("/compact"),
    )
    expect(admitInput).toHaveBeenCalledWith(inputParts("/compact"), undefined)
  })

  it("replaces a skill token at the caret without deleting surrounding text", async () => {
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      sessionSkills: [skill],
      promptDraft: inputParts("Please $rev then test"),
    })
    render(<Composer />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    textarea.focus()
    await selectPrompt(textarea, 11)
    fireEvent.keyDown(textarea, { key: "Enter" })
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts(`Please ${skillMentionText(skill)}  then test`),
    )
  })

  it("dismisses suggestions and removes the last skill chip with Backspace on empty input", async () => {
    const user = userEvent.setup()
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      sessionSkills: [skill],
    })
    render(<Composer />)
    await pastePrompt(screen.getByRole("textbox"), "/")
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("listbox")).toBeNull()
    await pastePrompt(screen.getByRole("textbox"), "", true)
    await pastePrompt(screen.getByRole("textbox"), "$rev")
    await user.keyboard("{Enter}")
    expect(
      screen.getByRole("textbox").querySelector("[data-skill-path]"),
    ).not.toBeNull()
    await pastePrompt(
      screen.getByRole("textbox"),
      skillMentionText(skill),
      true,
    )
    await user.keyboard("{Backspace}")
    expect(
      screen.getByRole("textbox").querySelector("[data-skill-path]"),
    ).toBeNull()
  })
})

function requestedInputContent(requestId: string): InputContent {
  const request = fakeRef.current.requests.find(
    ({ method, params }) =>
      method.startsWith("session/input") &&
      (params as { requestId?: string }).requestId === requestId,
  )
  if (!request) throw new Error("Missing test input request")
  return structuredClone((request.params as { content: InputContent }).content)
}

describe("PDF attachment composer", () => {
  const pdf = {
    name: "manual.pdf",
    mediaType: "application/pdf" as const,
    sizeBytes: 100,
    file: {
      rolloutId: "draft_pdf_composer",
      path: "attachments/staging/draft_pdf/manual.pdf",
    },
  }
  it("clears a PDF-only draft before its reply and retains its bytes until promotion", async () => {
    const user = userEvent.setup()
    let resolveAdmission!: (response: unknown) => void
    const admission = new Promise((resolve) => {
      resolveAdmission = resolve
    })
    const original: InputContent = inputFixture([{ ...pdf, type: "document" }])
    const accepted: InputContent = inputFixture([
      {
        ...pdf,
        type: "document",
        file: {
          rolloutId: "session_1",
          path: "attachments/requests/pdf/manual.pdf",
        },
      },
    ])
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      promptDraft: original,
    })
    fakeRef.current.respond = (method) => {
      if (method === "session/input") return admission
      if (method === "workbench/list") return { sessions: [] }
      throw new ApiRequestError("not found", "not_found")
    }
    render(<Composer />)
    expect(
      screen.getByRole("button", { name: "Send" }).hasAttribute("disabled"),
    ).toBe(false)
    expect(
      screen.queryByText("The selected model does not support images.", {
        exact: false,
      }),
    ).toBeNull()
    await user.click(screen.getByRole("button", { name: "Send" }))
    await waitFor(() =>
      expect(
        (
          fakeRef.current.requestsFor("session/input")[0]?.params as
            | { content?: InputContent }
            | undefined
        )?.content,
      ).toEqual(original),
    )
    await waitFor(() =>
      expect(useSessionStore.getState().promptDraft).toBeUndefined(),
    )
    expect(
      screen.queryByRole("button", { name: "Remove manual.pdf" }),
    ).toBeNull()
    expect(
      window.yakitoriDesktop?.discardDraftAttachments,
    ).not.toHaveBeenCalled()
    await act(async () =>
      resolveAdmission({
        requestId: (
          fakeRef.current.requestsFor("session/input")[0]?.params as {
            requestId: string
          }
        ).requestId,
        inputId: "input_pdf",
        turnId: "turn_pdf",
        content: accepted,
      }),
    )
    expect(useSessionStore.getState().promptDraft).toBeUndefined()
    expect(
      window.yakitoriDesktop?.discardDraftAttachments,
    ).not.toHaveBeenCalled()
  })
  it("keeps a removed PDF for Undo without deleting its bytes", async () => {
    const user = userEvent.setup()
    const undoPdf = {
      ...pdf,
      file: { ...pdf.file, path: "attachments/staging/undo_pdf/manual.pdf" },
    }
    const parts: InputDraft = inputFixture([
      { type: "text", text: "before" },
      { ...undoPdf, type: "document" },
      { type: "text", text: "after" },
    ])
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      promptDraft: parts,
    })
    const view = render(<Composer />)
    const bridge = window.yakitoriDesktop
    await user.click(screen.getByRole("button", { name: "Remove manual.pdf" }))
    expect(bridge?.discardDraftAttachments).not.toHaveBeenCalled()
    await user.click(screen.getByRole("textbox"))
    await user.keyboard("{Control>}z{/Control}")
    expect(useSessionStore.getState().promptDraft).toEqual(parts)
    await user.click(screen.getByRole("button", { name: "Remove manual.pdf" }))
    view.unmount()
    removeThreadScope(`${useSessionStore.getState().apiBase}:session_1`)
    expect(bridge?.discardDraftAttachments).toHaveBeenCalledExactlyOnceWith([
      undoPdf,
    ])
  })
})

it.each([
  "/pin",
  "/archive",
])("keeps another session's restored %s draft when a local command finishes", async (command) => {
  let finish!: (sidebar: SessionSidebar) => void
  const pending = new Promise<SessionSidebar>((resolve) => {
    finish = resolve
  })
  fakeRef.current.respond = (method) => {
    if (method === "sidebar/update") return pending
    if (method === "session/queue/list") return { items: [] }
    if (method === "session/skills") return { skills: [] }
    throw new ApiRequestError("not found", "not_found")
  }
  useSessionStore.setState({
    selection: { sessionId: "session_1" },
    selectedSession: createdSession,
    promptDraft: inputParts(command),
    sessionDrafts: {
      session_b: { content: inputParts(command), excerpts: [] },
    },
  })
  render(<Composer />)
  fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" })
  await waitFor(() => expect(useSessionStore.getState().busy).toBe(true))
  await act(() => useSessionStore.getState().selectSession("session_b"))
  act(() => {
    const stream = fakeRef.current.streams.at(-1)
    stream?.emitSnapshot({ session: { ...createdSession, id: "session_b" } })
    stream?.emitReady()
  })
  expect(useSessionStore.getState().promptDraft).toEqual(inputParts(command))
  await act(async () => {
    finish({ sections: [], entries: {} })
    await pending
  })
  await waitFor(() => expect(useSessionStore.getState().busy).toBe(false))
  expect(useSessionStore.getState().selection.sessionId).toBe("session_b")
  expect(useSessionStore.getState().promptDraft).toEqual(inputParts(command))
})
