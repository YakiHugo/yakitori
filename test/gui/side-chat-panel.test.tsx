// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { StrictMode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Composer } from "../../src/gui/components/composer.tsx"
import { SideChatPanel } from "../../src/gui/components/side-chat-panel.tsx"
import {
  createExecutionViewState,
  projectExecutionView,
} from "../../src/gui/execution-view.ts"
import {
  useProvidersStore,
  useSessionStore,
} from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import {
  selectWorkspacePresentation,
  useWorkspaceStore,
} from "../../src/gui/store/workspace-store.ts"
import type { InputContent } from "../../src/protocol/user-input.ts"
import type {
  SideChatSend,
  SideChatSnapshot,
} from "../../src/server/side-chat.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"
import { inputParts } from "./input-fixtures.ts"
import { pastePrompt, selectPrompt } from "./prompt-editor-helpers.ts"

const client = vi.hoisted(() => ({
  request:
    vi.fn<
      (method: string, params: Record<string, unknown>) => Promise<unknown>
    >(),
  subscribeToSideChatChanges:
    vi.fn<
      (listener: (snapshot: SideChatSnapshot | undefined) => void) => () => void
    >(),
}))
vi.mock("../../src/gui/lib/rpc-client.ts", () => ({
  getAppRpcClient: () => client,
}))

const listeners = new Set<(snapshot: SideChatSnapshot | undefined) => void>()
const modelA = { provider: "test", model: "a" }
const modelB = { provider: "test", model: "b" }
type MessageFixture = { id: string; turnId: string; streaming: boolean } & (
  | { role: "user"; content: InputContent }
  | { role: "assistant"; text: string }
)
type SnapshotFixture = Partial<SideChatSnapshot> & {
  messages?: MessageFixture[]
}

function snapshot(revision = 0, extra: SnapshotFixture = {}): SideChatSnapshot {
  return {
    id: "side-chat",
    revision,
    cwd: "/repo",
    modelSelection: modelA,
    expiresAt: "2099-01-01T00:00:00.000Z",
    ...extra,
    execution: extra.execution ?? {
      ...projectExecutionView(createExecutionViewState()),
      ...(extra.activeTurnId === undefined
        ? {}
        : { activeTurnId: extra.activeTurnId }),
      entries: (extra.messages ?? []).map((message) =>
        message.role === "user"
          ? {
              kind: "user_input",
              inputId: message.id,
              requestId: message.id,
              content: message.content,
              text: message.content.text,
              ...(message.content.references === undefined
                ? {}
                : { contextAttachments: message.content.references }),
              at: "2026-01-01T00:00:00Z",
            }
          : {
              kind: "assistant",
              itemId: message.id,
              turnId: message.turnId,
              text: message.text,
              status: message.streaming ? "streaming" : "completed",
              at: "2026-01-01T00:00:00Z",
            },
      ),
      turnTimings: Object.fromEntries(
        (extra.messages ?? [])
          .filter(
            (message) =>
              message.role === "assistant" &&
              !message.streaming &&
              message.turnId !== extra.activeTurnId,
          )
          .map((message) => [
            message.turnId,
            {
              startedAt: "2026-01-01T00:00:00Z",
              completedAt: "2026-01-01T00:00:01Z",
            },
          ]),
      ),
    },
  }
}

function acceptedSnapshot(
  revision = 1,
  extra: SnapshotFixture = {},
): SideChatSnapshot {
  const request = requests("sideChat/send").at(-1) as SideChatSend | undefined
  if (!request) throw new Error("Missing test side-chat send request")
  return snapshot(revision, {
    ...extra,
    messages: [
      {
        id: request.requestId,
        turnId: extra.activeTurnId ?? "turn",
        role: "user",
        content: structuredClone(request.content),
        streaming: false,
      },
      ...(extra.messages ?? []),
    ],
  })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function Panel() {
  const tab = useWorkspaceStore((state) =>
    state.tabs.find((entry) => entry.id === "chat-tab"),
  )
  if (tab?.kind !== "chat") throw new Error("Missing chat tab")
  return (
    <SideChatPanel tab={tab} cwd="/repo" apiBase="http://api.test" active />
  )
}

function requests(method: string) {
  return client.request.mock.calls
    .filter(([name]) => name === method)
    .map(([, params]) => params)
}

beforeEach(() => {
  listeners.clear()
  client.request.mockReset()
  client.subscribeToSideChatChanges.mockReset()
  client.subscribeToSideChatChanges.mockImplementation((listener) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  })
  setTestRendererState({
    ...createInitialSessionState(),
    selection: { sessionId: "main-session" },
    modelSelections: { "main-session": modelA },
    userPreference: modelA,
    defaultProvider: "test",
    defaultModel: "a",
    promptDraft: inputParts("Main conversation draft"),
    providers: [
      {
        name: "test",
        models: ["a", "b", "c"].map((id) => ({
          id,
          displayName: `Model ${id.toUpperCase()}`,
          instructionProfileId: "codex",
          effortStyle: "none",
        })),
      },
    ],
  })
  useWorkspaceStore.setState({
    tabs: [
      {
        id: "chat-tab",
        kind: "chat",
        draft: inputParts("Explain"),
        excerpts: [],
        sourceSessionId: "main-session",
      },
    ],
    sessionId: undefined,
    presentationBySession: {
      "": { open: false, expanded: false, activeId: "chat-tab" },
    },
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  useWorkspaceStore.setState({
    tabs: [],
    sessionId: undefined,
    presentationBySession: {
      "": { open: false, expanded: false, activeId: undefined },
    },
  })
  useSessionStore.setState(createInitialSessionState())
})

describe("side chat panel", () => {
  it("copies authored user text and completed assistant Markdown, not a partial response", async () => {
    const writeText = vi.fn(async (_text: string) => {})
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } })
    const messages: MessageFixture[] = [
      {
        id: "user",
        turnId: "turn",
        role: "user",
        content: inputFixture([{ type: "text", text: "Explain **this**" }]),
        streaming: false,
      },
      {
        id: "answer",
        turnId: "turn",
        role: "assistant",
        text: "A **formatted** answer",
        streaming: true,
      },
    ]
    client.request.mockImplementation(async (method) =>
      method === "sideChat/create" ? snapshot(1, { messages }) : {},
    )
    render(<Panel />)
    fireEvent.click(await screen.findByRole("button", { name: "Copy message" }))
    await waitFor(() =>
      expect(writeText).toHaveBeenLastCalledWith("Explain **this**"),
    )
    expect(screen.queryByRole("button", { name: "Copy response" })).toBeNull()
    await act(async () => {
      for (const listener of listeners)
        listener(
          snapshot(2, {
            messages: messages.map((message) => ({
              ...message,
              streaming: false,
            })),
          }),
        )
    })
    fireEvent.click(
      await screen.findByRole("button", { name: "Copy response" }),
    )
    await waitFor(() =>
      expect(writeText).toHaveBeenLastCalledWith("A **formatted** answer"),
    )
    expect(
      await screen.findByRole("button", { name: "Copied response" }),
    ).toBeTruthy()
  })

  it("routes Escape only to the side turn and remains stopping after its acknowledgement", async () => {
    const mainCancel = vi.fn(async () => {})
    useSessionStore.setState({ cancelTurn: mainCancel })
    client.request.mockImplementation(async (method) => {
      if (method === "sideChat/create")
        return snapshot(1, { activeTurnId: "side_turn" })
      if (method === "sideChat/cancel")
        return snapshot(2, { activeTurnId: "side_turn" })
      return {}
    })
    render(
      <>
        <Composer />
        <Panel />
      </>,
    )
    await screen.findByRole("button", { name: "Stop side chat" })
    const editor = screen.getByRole("textbox", { name: "Message side chat" })
    const user = userEvent.setup()
    await user.click(editor)
    fireEvent.keyDown(editor, { key: "Escape", keyCode: 27 })
    await waitFor(() =>
      expect(requests("sideChat/cancel")).toEqual([
        { sideChatId: "side-chat", turnId: "side_turn" },
      ]),
    )
    expect(screen.getByRole("button", { name: "Stopping" })).toHaveProperty(
      "disabled",
      true,
    )
    await user.keyboard("{Escape}{Escape}")
    expect(requests("sideChat/cancel")).toHaveLength(1)
    expect(mainCancel).not.toHaveBeenCalled()
    expect(editor.textContent).toBe("Explain")
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("Main conversation draft"),
    )
    await act(async () => {
      for (const listener of listeners)
        listener(snapshot(3, { activeTurnId: "next_turn" }))
    })
    expect(
      screen.getByRole("button", { name: "Stop side chat" }),
    ).toHaveProperty("disabled", false)
  })

  it("allows retrying a failed side-chat interrupt", async () => {
    client.request.mockImplementation(async (method) => {
      if (method === "sideChat/create")
        return snapshot(1, { activeTurnId: "side_turn" })
      if (method === "sideChat/cancel") throw new Error("Cancel unavailable")
      return {}
    })
    render(<Panel />)
    const button = await screen.findByRole("button", { name: "Stop side chat" })
    const user = userEvent.setup()
    await user.click(button)
    await screen.findByText("Cancel unavailable")
    expect(button).toHaveProperty("disabled", false)
    await user.click(button)
    expect(requests("sideChat/cancel")).toHaveLength(2)
  })

  it("previews its own attachment requirements and blocks an unavailable effort combination", async () => {
    setTestRendererState({
      modelSelections: { "main-session": { ...modelA, effort: "low" } },
      providers: [
        {
          name: "test",
          models: [
            {
              id: "a",
              displayName: "Model A",
              instructionProfileId: "default",
              effortStyle: "levels",
              efforts: ["low", "high"],
              inputModalities: ["text", "image"],
              imageDetailModes: ["high", "original"],
            },
          ],
        },
      ],
    })
    useWorkspaceStore.getState().updateChatDraft(
      "chat-tab",
      inputParts("Review", [
        {
          name: "diagram.png",
          mediaType: "image/png",
          sizeBytes: 20,
          detail: "original",
          file: {
            rolloutId: "side-chat",
            path: "attachments/staging/images/diagram.png",
          },
        },
      ]),
      [],
    )
    client.request.mockImplementation(async (method, params) => {
      if (method === "sideChat/create") return snapshot()
      if (method === "sideChat/send") return acceptedSnapshot(1)
      if (method === "model/preview") {
        const selection = params.selection as { effort?: string }
        const available = selection.effort === "high"
        return {
          available,
          efforts: ["high"],
          speeds: [],
          inputModalities: available ? ["text", "image"] : [],
          imageDetailModes: available ? ["high", "original"] : [],
          rejections: available
            ? []
            : [
                {
                  accountId: "vision",
                  model: "a",
                  code: "unsupported_effort",
                  message: "The image connection requires high effort.",
                },
              ],
        }
      }
      return {}
    })
    const user = userEvent.setup()
    render(<Panel />)
    await screen.findByText("The image connection requires high effort.")
    const send = screen.getByRole("button", {
      name: "Send side chat message",
    }) as HTMLButtonElement
    expect(send.disabled).toBe(true)
    expect(requests("sideChat/send")).toEqual([])
    await waitFor(() =>
      expect(requests("model/preview")).toContainEqual({
        selection: { ...modelA, effort: "low" },
        requirements: {
          inputModalities: ["image"],
        },
        sessionId: "side-chat",
      }),
    )
    expect(
      requests("model/preview").some(
        (request) => request.sessionId === "main-session",
      ),
    ).toBe(false)
    await user.click(
      screen.getByRole("button", { name: "Select model and effort" }),
    )
    await user.click(screen.getByRole("button", { name: "high" }))
    await waitFor(() => expect(send.disabled).toBe(false))
    await user.click(send)
    await waitFor(() =>
      expect(requests("sideChat/send")[0]).toMatchObject({
        sideChatId: "side-chat",
        modelSelection: { ...modelA, effort: "high" },
      }),
    )
    expect(useSessionStore.getState().modelSelections["main-session"]).toEqual({
      ...modelA,
      effort: "low",
    })
  })

  it("keeps a streaming Mermaid response readable without attempting a diagram", async () => {
    client.request.mockImplementation(async (method) =>
      method === "sideChat/create"
        ? snapshot(1, {
            activeTurnId: "turn",
            messages: [
              {
                id: "answer",
                turnId: "turn",
                role: "assistant",
                text: "```mermaid\nflowchart LR\nA[",
                streaming: true,
              },
            ],
          })
        : {},
    )
    const { container } = render(<Panel />)
    await screen.findByRole("button", { name: "Copy Mermaid source" })
    expect(container.querySelector("pre")?.textContent).toContain("A[")
    expect(screen.queryByText(/Rendering Mermaid diagram/)).toBeNull()
    expect(screen.queryByText(/Could not render Mermaid diagram/)).toBeNull()
    expect(screen.queryByRole("img", { name: "Mermaid diagram" })).toBeNull()
  })

  it("keeps expired history readable and opens a new chat in the original parent session", async () => {
    const history = snapshot(1, {
      expiresAt: "2020-01-01T00:00:00.000Z",
      messages: [
        {
          id: "answer",
          turnId: "turn",
          role: "assistant",
          text: "An earlier answer",
          streaming: false,
        },
      ],
    })
    client.request.mockImplementation(async (method) =>
      method === "sideChat/create" ? history : {},
    )
    render(<Panel />)
    expect(await screen.findByText("An earlier answer")).toBeDefined()
    expect(
      screen.getByText("Side chat expired. Start a new side chat to continue."),
    ).toBeDefined()
    expect(
      screen.queryByRole("textbox", { name: "Message side chat" }),
    ).toBeNull()
    expect(
      (
        screen.getByRole("textbox", {
          name: "Unsent side chat draft",
        }) as HTMLElement
      ).textContent,
    ).toBe("Explain")
    expect(
      screen
        .getByRole("textbox", { name: "Unsent side chat draft" })
        .getAttribute("contenteditable"),
    ).toBe("false")
    expect(requests("sideChat/send")).toEqual([])
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Start new side chat" }))
    const tabs = useWorkspaceStore.getState().tabs
    expect(tabs).toHaveLength(2)
    expect(tabs[1]).toMatchObject({
      kind: "chat",
      sourceSessionId: "main-session",
      draft: inputParts(""),
    })
    expect(
      selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
    ).toBe(tabs[1]?.id)
    expect(screen.getByText("An earlier answer")).toBeDefined()
  })

  it("expires on its timer while a response is active without canceling it", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"))
    client.request.mockImplementation(async (method) =>
      method === "sideChat/create"
        ? snapshot(1, {
            expiresAt: "2026-01-01T00:00:01.000Z",
            activeTurnId: "turn",
            messages: [
              {
                id: "partial",
                turnId: "turn",
                role: "assistant",
                text: "Partial answer",
                streaming: true,
              },
            ],
          })
        : {},
    )
    await act(async () => {
      render(<Panel />)
    })
    expect(
      screen.getByRole("textbox", { name: "Message side chat" }),
    ).toBeDefined()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_001)
    })
    expect(
      screen.queryByRole("textbox", { name: "Message side chat" }),
    ).toBeNull()
    expect(screen.getByText("Partial answer")).toBeDefined()
    expect(screen.getByText("Working")).toBeDefined()
    expect(requests("sideChat/cancel")).toEqual([])
    expect(screen.getByRole("button", { name: "Stop response" })).toBeDefined()
    await act(async () => {
      for (const listener of listeners)
        listener(
          snapshot(2, {
            expiresAt: "2026-01-01T00:00:01.000Z",
            messages: [
              {
                id: "partial",
                turnId: "turn",
                role: "assistant",
                text: "Completed answer",
                streaming: false,
              },
            ],
          }),
        )
    })
    expect(screen.getByText("Completed answer")).toBeDefined()
    expect(requests("sideChat/cancel")).toEqual([])
  })

  it("still permits an explicit stop after expiry", async () => {
    client.request.mockImplementation(async (method) => {
      if (method === "sideChat/create")
        return snapshot(1, {
          expiresAt: "2020-01-01T00:00:00.000Z",
          activeTurnId: "turn",
        })
      if (method === "sideChat/cancel")
        return snapshot(2, { expiresAt: "2020-01-01T00:00:00.000Z" })
      return {}
    })
    render(<Panel />)
    fireEvent.click(
      await screen.findByRole("button", { name: "Stop response" }),
    )
    expect(requests("sideChat/cancel")).toEqual([
      { sideChatId: "side-chat", turnId: "turn" },
    ])
    expect(requests("sideChat/send")).toEqual([])
  })

  it("guards a send when creation returns an already expired snapshot", async () => {
    const creating = deferred<SideChatSnapshot>()
    client.request.mockImplementation(async (method) =>
      method === "sideChat/create" ? creating.promise : {},
    )
    render(<Panel />)
    fireEvent.click(
      screen.getByRole("button", { name: "Send side chat message" }),
    )
    await act(async () =>
      creating.resolve(snapshot(1, { expiresAt: "2020-01-01T00:00:00.000Z" })),
    )
    expect(requests("sideChat/send")).toEqual([])
    expect(
      screen.getByText("Side chat expired. Start a new side chat to continue."),
    ).toBeDefined()
  })

  it("keeps a server expiry rejection authoritative when the client clock lags", async () => {
    client.request.mockImplementation(async (method) => {
      if (method === "sideChat/create") return snapshot()
      if (method === "sideChat/send")
        throw new Error(
          "This side conversation is read-only after 24 hours of inactivity.",
        )
      if (method === "sideChat/read")
        return snapshot(2, {
          messages: [
            {
              id: "previous",
              turnId: "earlier",
              role: "assistant",
              text: "Previous answer",
              streaming: false,
            },
          ],
        })
      return {}
    })
    render(<Panel />)
    fireEvent.click(
      screen.getByRole("button", { name: "Send side chat message" }),
    )
    expect(
      await screen.findByText(
        "This side conversation is read-only after 24 hours of inactivity.",
      ),
    ).toBeDefined()
    expect(await screen.findByText("Previous answer")).toBeDefined()
    expect(requests("sideChat/read")).toEqual([{ sideChatId: "side-chat" }])
    expect(
      screen.queryByRole("textbox", { name: "Message side chat" }),
    ).toBeNull()
    expect(useWorkspaceStore.getState().tabs[0]).toMatchObject({
      draft: inputParts("Explain"),
    })
    act(() => {
      useWorkspaceStore.getState().askInSideChat(
        {
          id: "next-question",

          text: "Explain another detail",
          source: {
            sessionId: "session_1",
            messageId: "response_1",
            kind: "message",
            label: "Main response",
          },
        },
        "main-session",
      )
    })
    expect(
      selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
    ).not.toBe("chat-tab")
    expect(useWorkspaceStore.getState().tabs[0]).toMatchObject({ excerpts: [] })
    expect(useWorkspaceStore.getState().tabs[1]).toMatchObject({
      kind: "chat",
      excerpts: [{ id: "next-question" }],
    })
  })

  it("resumes the composer when a newer snapshot extends the expiry", async () => {
    client.request.mockImplementation(async (method) => {
      if (method === "sideChat/create") return snapshot()
      if (method === "sideChat/send")
        throw new Error(
          "This side conversation is read-only after 24 hours of inactivity.",
        )
      if (method === "sideChat/read")
        return snapshot(2, {
          expiresAt: "2099-02-01T00:00:00.000Z",
        })
      return {}
    })
    render(<Panel />)
    fireEvent.click(
      screen.getByRole("button", { name: "Send side chat message" }),
    )
    await waitFor(() => expect(requests("sideChat/read")).toHaveLength(1))
    expect(
      screen.getByRole("textbox", { name: "Message side chat" }),
    ).toBeDefined()
    expect(
      screen.queryByRole("button", { name: "Start new side chat" }),
    ).toBeNull()
    act(() => {
      useWorkspaceStore.getState().askInSideChat(
        {
          id: "renewed-question",

          text: "Continue here",
          source: {
            sessionId: "session_1",
            messageId: "response_1",
            kind: "message",
            label: "Main response",
          },
        },
        "main-session",
      )
    })
    expect(
      selectWorkspacePresentation(useWorkspaceStore.getState()).activeId,
    ).toBe("chat-tab")
    expect(useWorkspaceStore.getState().tabs).toHaveLength(1)
    expect(useWorkspaceStore.getState().tabs[0]).toMatchObject({
      excerpts: [{ id: "renewed-question" }],
    })
  })

  it("renders consecutive turns with the shared user bubbles and assistant Markdown", async () => {
    client.request.mockImplementation(async (method) =>
      method === "sideChat/create"
        ? snapshot(1, {
            messages: [
              {
                id: "input",
                turnId: "turn",
                role: "user",
                content: inputFixture(inputParts("First question")),
                streaming: false,
              },
              {
                id: "answer",
                turnId: "turn",
                role: "assistant",
                text: "First paragraph\n\nSecond paragraph",
                streaming: false,
              },
              {
                id: "followup",
                turnId: "next-turn",
                role: "user",
                content: inputFixture(inputParts("Follow up")),
                streaming: false,
              },
            ],
          })
        : {},
    )
    render(<Panel />)
    const log = await screen.findByRole("log", { name: "Side chat messages" })
    await waitFor(() => expect(log.children).toHaveLength(3))
    const messages = [...log.children]
    expect(messages[0]?.textContent).toContain("First question")
    expect(messages[2]?.textContent).toContain("Follow up")
    expect(messages[0]?.querySelector(".message-bubble")).not.toBeNull()
    expect(
      [...(messages[1]?.querySelectorAll(".markdown p") ?? [])].map(
        (paragraph) => paragraph.textContent?.trim(),
      ),
    ).toEqual(["First paragraph", "Second paragraph"])
    expect(messages[2]?.querySelector(".message-bubble")).not.toBeNull()
  })

  it("renders side execution activity and failures without enabling main-session actions", async () => {
    const execution = {
      ...projectExecutionView(createExecutionViewState()),
      workingDirectory: "/side-workspace",
      entries: [
        {
          kind: "user_input" as const,
          inputId: "u",
          requestId: "r",
          text: "Inspect",
          content: inputParts("Inspect"),
          at: "2026-01-01T00:00:00Z",
        },
        {
          kind: "reasoning" as const,
          itemId: "thought",
          turnId: "turn",
          text: "Investigating side files",
          status: "completed" as const,
          at: "2026-01-01T00:00:00Z",
        },
        {
          kind: "tool" as const,
          toolCallId: "side-tool",
          turnId: "turn",
          execution: {
            type: "dynamic_tool_call" as const,
            itemId: "tool-item",
            toolCallId: "side-tool",
            name: "request_user_input_async",
            input: {},
            requiresPermission: false,
          },
          state: "completed",
          output: {
            questions: [
              { title: "Which environment?", options: ["Local", "CI"] },
            ],
          },
        },
        {
          kind: "turn_terminal" as const,
          turnId: "turn",
          state: "failed" as const,
          message: "Side failure",
        },
      ],
    }
    client.request.mockImplementation(async (method) =>
      method === "sideChat/create" ? snapshot(1, { execution }) : {},
    )
    render(<Panel />)
    await screen.findByText("Turn failed — Side failure")
    expect(screen.getByRole("button", { name: "Copy message" })).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Edit & resubmit" })).toBeNull()
    expect(
      screen.queryByRole("form", { name: "Questions from your Mate" }),
    ).toBeNull()
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "Reasoning" }))
    await screen.findByText("Investigating side files")
    expect(
      document.querySelector('[data-context-session-id="side-chat"]'),
    ).not.toBeNull()
    expect(
      document.querySelector('[data-context-session-id="main-session"]'),
    ).toBeNull()
    expect(requests("session/question/answer")).toHaveLength(0)
  })

  it("creates its fork on mount without sending and reuses pending creation for the first send", async () => {
    const creating = deferred<SideChatSnapshot>()
    client.request.mockImplementation(async (method) => {
      if (method === "sideChat/create") return creating.promise
      if (method === "sideChat/send") return acceptedSnapshot(1)
      return {}
    })
    const user = userEvent.setup()
    render(
      <StrictMode>
        <Panel />
      </StrictMode>,
    )
    expect(requests("sideChat/create")).toEqual([
      { cwd: "/repo", sourceSessionId: "main-session", modelSelection: modelA },
    ])
    expect(requests("sideChat/send")).toEqual([])
    expect(useWorkspaceStore.getState().tabs[0]).toMatchObject({
      draft: inputParts("Explain"),
    })
    await user.click(
      screen.getByRole("button", { name: "Send side chat message" }),
    )
    expect(requests("sideChat/create")).toHaveLength(1)
    expect(requests("sideChat/send")).toEqual([])
    await act(async () => creating.resolve(snapshot()))
    expect(requests("sideChat/send")).toHaveLength(1)
    expect(requests("sideChat/send")[0]).toMatchObject({
      sideChatId: "side-chat",
      content: inputFixture(inputParts("Explain")),
    })
  })

  it("closes an untouched fork that finishes creation after its tab closes", async () => {
    const creating = deferred<SideChatSnapshot>()
    client.request.mockImplementation(async (method) =>
      method === "sideChat/create" ? creating.promise : {},
    )
    const view = render(<Panel />)
    expect(requests("sideChat/create")).toHaveLength(1)
    view.unmount()
    await act(async () => creating.resolve(snapshot()))
    expect(requests("sideChat/close")).toEqual([{ sideChatId: "side-chat" }])
    expect(requests("sideChat/send")).toEqual([])
    expect(listeners.size).toBe(0)
  })

  it("keeps newer streamed snapshots over send and reconnect responses, stops, and closes its chat", async () => {
    const sending = deferred<SideChatSnapshot>()
    client.request.mockImplementation(async (method) => {
      if (method === "sideChat/create") return snapshot()
      if (method === "sideChat/send") return sending.promise
      if (method === "sideChat/read") return snapshot(2)
      if (method === "sideChat/cancel")
        return snapshot(5, {
          messages: [
            {
              id: "assistant",
              turnId: "turn",
              role: "assistant",
              text: "Streamed prefix",
              streaming: false,
            },
          ],
        })
      return {}
    })
    const user = userEvent.setup()
    const view = render(<Panel />)
    await user.click(
      screen.getByRole("button", { name: "Send side chat message" }),
    )
    expect(requests("sideChat/create")).toEqual([
      { cwd: "/repo", modelSelection: modelA, sourceSessionId: "main-session" },
    ])
    await act(async () => {
      for (const listener of listeners)
        listener(
          snapshot(4, {
            activeTurnId: "turn",
            messages: [
              {
                id: "assistant",
                turnId: "turn",
                role: "assistant",
                text: "Streamed prefix",
                streaming: true,
              },
            ],
          }),
        )
    })
    expect(screen.getByText("Streamed prefix")).toBeDefined()
    expect(
      useWorkspaceStore.getState().tabs.find((tab) => tab.id === "chat-tab"),
    ).toMatchObject({ hasMessages: true, activeTurnId: "turn" })
    await act(async () => sending.resolve(acceptedSnapshot(1)))
    expect(screen.queryByRole("alert")).toBeNull()
    expect(screen.getByText("Streamed prefix")).toBeDefined()
    expect(
      (
        screen.getByRole("textbox", {
          name: "Message side chat",
        }) as HTMLElement
      ).textContent,
    ).toBe("")
    await act(async () => {
      for (const listener of listeners) listener(undefined)
    })
    expect(requests("sideChat/read")).toEqual([{ sideChatId: "side-chat" }])
    expect(screen.getByText("Streamed prefix")).toBeDefined()
    await user.click(screen.getByRole("button", { name: "Stop side chat" }))
    expect(requests("sideChat/cancel")).toEqual([
      { sideChatId: "side-chat", turnId: "turn" },
    ])
    expect(screen.queryByText("Working")).toBeNull()
    expect(screen.getByText("Streamed prefix")).toBeDefined()
    view.unmount()
    expect(requests("sideChat/close")).toEqual([{ sideChatId: "side-chat" }])
    expect(listeners.size).toBe(0)
  })

  it("retries the same model identity but creates a new request after a local model change", async () => {
    client.request.mockImplementation(async (method) => {
      if (method === "sideChat/create") return snapshot()
      if (method === "sideChat/send") throw new Error("Connection lost")
      return {}
    })
    const user = userEvent.setup()
    render(<Panel />)
    await user.click(
      screen.getByRole("button", { name: "Send side chat message" }),
    )
    await screen.findByRole("alert")
    await user.click(
      screen.getByRole("button", { name: "Send side chat message" }),
    )
    const [first, retry] = requests("sideChat/send")
    expect(retry).toEqual(first)
    await user.click(
      screen.getByRole("button", { name: "Select model and effort" }),
    )
    await user.click(screen.getByRole("button", { name: "Model B" }))
    expect(useSessionStore.getState().modelSelections["main-session"]).toEqual(
      modelA,
    )
    expect(useProvidersStore.getState().userPreference).toEqual(modelA)
    await user.click(
      screen.getByRole("button", { name: "Send side chat message" }),
    )
    const changed = requests("sideChat/send")[2]
    expect(changed?.requestId).not.toBe(first?.requestId)
    expect(changed).toMatchObject({
      content: inputFixture(inputParts("Explain")),
      modelSelection: modelB,
    })
    await act(async () =>
      useSessionStore.setState({
        modelSelections: { "main-session": { provider: "test", model: "c" } },
      }),
    )
    expect(
      screen.getByRole("button", { name: "Select model and effort" })
        .textContent,
    ).toContain("Model B")
    await user.click(
      screen.getByRole("button", { name: "Select model and effort" }),
    )
    await user.click(screen.getByRole("button", { name: "Model A" }))
    await user.click(
      screen.getByRole("button", { name: "Send side chat message" }),
    )
    const reselected = requests("sideChat/send")[3]
    expect(reselected?.requestId).not.toBe(changed?.requestId)
    expect(reselected?.modelSelection).toEqual(modelA)
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("Main conversation draft"),
    )
  })

  it("closes a chat created after its tab unmounts without sending the pending message", async () => {
    const creating = deferred<SideChatSnapshot>()
    client.request.mockImplementation(async (method) =>
      method === "sideChat/create" ? creating.promise : {},
    )
    const user = userEvent.setup()
    const view = render(<Panel />)
    await user.click(
      screen.getByRole("button", { name: "Send side chat message" }),
    )
    view.unmount()
    await act(async () => creating.resolve(snapshot()))
    await waitFor(() =>
      expect(requests("sideChat/close")).toEqual([{ sideChatId: "side-chat" }]),
    )
    expect(requests("sideChat/send")).toEqual([])
    expect(listeners.size).toBe(0)
  })

  it("sends the captured excerpts without clearing newer context or changing the main draft", async () => {
    const sending = deferred<SideChatSnapshot>()
    client.request.mockImplementation(async (method) => {
      if (method === "sideChat/create") return snapshot()
      if (method === "sideChat/send") return sending.promise
      return {}
    })
    const original = {
      id: "excerpt-1",

      anchor: { startOffset: 0, endOffset: 15 },
      text: "const value = 1",
      comment: "Why?",
      source: {
        kind: "file" as const,
        label: "example.ts",
        path: "/repo/example.ts",
      },
    }
    useWorkspaceStore
      .getState()
      .updateChatDraft("chat-tab", inputParts("Explain"), [original])
    const user = userEvent.setup()
    render(<Panel />)
    await user.click(
      screen.getByRole("button", { name: "Send side chat message" }),
    )
    expect(requests("sideChat/send")[0]).toMatchObject({
      content: inputFixture(
        inputParts("Explain"),
        { references: [original] }.references,
      ),
    })
    await act(async () =>
      useWorkspaceStore.getState().askInSideChat(
        {
          id: "excerpt-2",

          text: "new context",
          source: {
            sessionId: "session_1",
            messageId: "response_1",
            kind: "message",
            label: "New response",
          },
        },
        "main-session",
      ),
    )
    await act(async () => sending.resolve(acceptedSnapshot(1)))
    expect(screen.queryByRole("alert")).toBeNull()
    expect(
      useWorkspaceStore.getState().tabs.find((tab) => tab.id === "chat-tab"),
    ).toMatchObject({
      excerpts: [original, expect.objectContaining({ id: "excerpt-2" })],
    })
    expect(
      (
        screen.getByRole("textbox", {
          name: "Message side chat",
        }) as HTMLElement
      ).textContent,
    ).toBe("Explain")
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("Main conversation draft"),
    )
  })

  it("uploads browser drops to the side chat API without changing the main draft", async () => {
    Object.defineProperty(window, "yakitoriDesktop", {
      configurable: true,
      value: undefined,
    })
    const id = "12345678-1234-4123-8123-123456789abc"
    vi.spyOn(crypto, "randomUUID").mockReturnValue(id)
    const image = {
      name: "diagram.png",
      mediaType: "image/png" as const,
      sizeBytes: 5,
      file: {
        rolloutId: "draft_upload_12345678123441238123123456789abc",
        path: "attachments/staging/upload/1.png",
      },
    }
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ attachment: image }))
    vi.stubGlobal("fetch", request)
    client.request.mockImplementation(async (method) =>
      method === "sideChat/create" ? snapshot() : {},
    )
    render(<Panel />)
    const form = screen
      .getByRole("textbox", { name: "Message side chat" })
      .closest("form")
    if (!form) throw new Error("Missing side chat form")
    const file = new File(["image"], "diagram.png", { type: "image/png" })
    fireEvent.drop(form, { dataTransfer: { types: ["Files"], files: [file] } })
    await screen.findByRole("button", { name: "Preview diagram.png" })
    expect(String(request.mock.calls[0]?.[0])).toBe(
      `http://api.test/attachments/uploads/${id}`,
    )
    expect(request.mock.calls[0]?.[1]?.body).toBe(file)
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("Main conversation draft"),
    )
  })

  it("uploads images to the temporary chat and retains them across a failed admission", async () => {
    const image = {
      type: "image" as const,
      name: "diagram.png",
      mediaType: "image/png" as const,
      sizeBytes: 20,
      width: 4,
      height: 5,
      detail: "high" as const,
      file: {
        rolloutId: "side-chat",
        path: "attachments/staging/images/diagram.png",
      },
    }
    const importAttachmentFiles = vi.fn(async () => [image])
    const discardDraftAttachments = vi.fn(async () => {})
    Object.defineProperty(window, "yakitoriDesktop", {
      configurable: true,
      value: { importAttachmentFiles, discardDraftAttachments },
    })
    client.request.mockImplementation(async (method) => {
      if (method === "sideChat/create") return snapshot()
      if (method === "sideChat/send") throw new Error("Connection lost")
      return {}
    })
    const user = userEvent.setup()
    render(<Panel />)
    const editor = screen.getByRole("textbox", { name: "Message side chat" })
    const file = new File(["image"], "diagram.png", { type: "image/png" })
    fireEvent.paste(editor, {
      clipboardData: {
        files: [file],
        items: [{ kind: "file", type: file.type, getAsFile: () => file }],
        getData: () => "",
      },
    })
    await screen.findByRole("button", { name: "Preview diagram.png" })
    expect(importAttachmentFiles).toHaveBeenCalledWith({
      sessionId: "side-chat",
      files: [file],
    })
    await user.click(
      screen.getByRole("button", { name: "Send side chat message" }),
    )
    await screen.findByRole("alert")
    expect(requests("sideChat/send")[0]).toMatchObject({
      content: inputFixture(inputParts("Explain ", [image])),
    })
    expect(
      screen.getByRole("button", { name: "Preview diagram.png" }),
    ).toBeDefined()
    await user.click(
      screen.getByRole("button", { name: "Send side chat message" }),
    )
    expect(requests("sideChat/send")[1]).toEqual(requests("sideChat/send")[0])
    expect(
      (useSessionStore.getState().promptDraft?.attachments ?? []).filter(
        (attachment) => attachment.mediaType !== "application/pdf",
      ),
    ).toEqual(inputParts("").attachments)
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("Main conversation draft"),
    )
  })

  it("shares skill insertion and prompt history without crossing composer state", async () => {
    const skill = {
      name: "review",
      description: "Review changes",
      path: "/repo/review/SKILL.md",
      scope: "repo" as const,
    }
    useSessionStore.setState({ sessionSkills: [skill] })
    client.request.mockImplementation(async (method) => {
      if (method === "sideChat/create") return snapshot()
      if (method === "sideChat/send") return acceptedSnapshot(1)
      return {}
    })
    const user = userEvent.setup()
    render(
      <>
        <Composer />
        <Panel />
      </>,
    )
    await user.click(
      screen.getByRole("button", { name: "Send side chat message" }),
    )
    const editor = screen.getByRole("textbox", { name: "Message side chat" })
    await waitFor(() => expect(editor.textContent).toBe(""))
    expect(editor.getAttribute("contenteditable")).toBe("true")
    await pastePrompt(editor, "new draft", true)
    await user.click(editor)
    await selectPrompt(editor, 0)
    fireEvent.keyDown(editor, { key: "ArrowUp" })
    expect(editor.textContent).toBe("Explain")
    fireEvent.keyDown(editor, { key: "ArrowDown" })
    expect(editor.textContent).toBe("new draft")
    await pastePrompt(editor, "$rev", true)
    await user.keyboard("{Enter}")
    expect(editor.textContent).toContain("review")
    const side = useWorkspaceStore
      .getState()
      .tabs.find((tab) => tab.id === "chat-tab")
    expect(side?.kind === "chat" && side.draft).toMatchObject({
      text: expect.stringContaining("/repo/review/SKILL.md"),
    })
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("Main conversation draft"),
    )
    expect(requests("sideChat/send")).toHaveLength(1)
  })

  it("resolves tool permission requests in the side session", async () => {
    const permission = {
      permissionRequestId: "permission-side",
      sessionId: "side-chat",
      turnId: "turn-side",
      toolCallId: "call-side",
      action: "write",
      subject: "/repo/file",
      reason: "Requested edit",
      createdAt: "2026-09-20T00:00:00.000Z",
    }
    client.request.mockImplementation(async (method) => {
      if (method === "sideChat/create") return snapshot()
      if (method === "sideChat/send")
        return acceptedSnapshot(1, {
          activeTurnId: "turn-side",
          pendingPermissions: [permission],
        })
      if (method === "sideChat/resolvePermission")
        return snapshot(2, {
          activeTurnId: "turn-side",
          pendingPermissions: [],
        })
      return {}
    })
    const user = userEvent.setup()
    render(<Panel />)
    await user.click(
      screen.getByRole("button", { name: "Send side chat message" }),
    )
    await user.click(await screen.findByRole("button", { name: "Allow" }))
    expect(requests("sideChat/resolvePermission")).toEqual([
      {
        sideChatId: "side-chat",
        turnId: "turn-side",
        permissionRequestId: "permission-side",
        behavior: "allow",
      },
    ])
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull()
    expect(useSessionStore.getState().promptDraft).toEqual(
      inputParts("Main conversation draft"),
    )
  })

  it("captures the parent on opening and changes retry identity when context changes", async () => {
    client.request.mockImplementation(async (method) => {
      if (method === "sideChat/create") return snapshot()
      if (method === "sideChat/send") throw new Error("Connection lost")
      return {}
    })
    const user = userEvent.setup()
    render(<Panel />)
    await act(async () =>
      useSessionStore.setState({
        selection: { sessionId: "other-main" },
        modelSelections: { "other-main": modelB },
      }),
    )
    await user.click(
      screen.getByRole("button", { name: "Send side chat message" }),
    )
    expect(requests("sideChat/create")).toEqual([
      { cwd: "/repo", sourceSessionId: "main-session", modelSelection: modelA },
    ])
    await screen.findByRole("alert")
    const original = requests("sideChat/send")[0]
    const context = {
      id: "later-context",

      text: "More context",
      source: {
        sessionId: "session_1",
        messageId: "response_1",
        kind: "message" as const,
        label: "Response",
      },
    }
    await act(async () =>
      useWorkspaceStore
        .getState()
        .updateChatDraft("chat-tab", inputParts("Explain"), [context]),
    )
    await user.click(
      screen.getByRole("button", { name: "Send side chat message" }),
    )
    expect(requests("sideChat/send")[1]).toMatchObject({
      content: inputFixture(
        inputParts("Explain"),
        { references: [context] }.references,
      ),
    })
    expect(requests("sideChat/send")[1]?.requestId).not.toBe(
      original?.requestId,
    )
  })
})
