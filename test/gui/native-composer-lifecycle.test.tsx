import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { App } from "../../src/gui/app.tsx"
import { Composer } from "../../src/gui/components/composer.tsx"
import { Transcript } from "../../src/gui/components/transcript.tsx"
import { ApiRequestError } from "../../src/gui/lib/rpc-client.ts"
import {
  useSessionStore,
  useSidebarStore,
} from "../../src/gui/store/renderer-stores.ts"
import { offerVisualizationSelection } from "../../src/gui/visualization-selection.ts"
import {
  createEventEnvelope,
  EventType,
  InputRole,
} from "../../src/kernel/events.ts"
import type { ApiAdmitInputRequest } from "../../src/protocol/application.ts"
import { createUserInput } from "../../src/protocol/user-input.ts"
import type { ApiSessionDetail } from "../../src/server/protocol.ts"
import { FakeRpcClient } from "./fake-rpc-client.ts"
import { pastePrompt } from "./prompt-editor-helpers.ts"

const fake = vi.hoisted(() => ({
  current: undefined as unknown as FakeRpcClient,
}))
vi.mock("../../src/gui/lib/rpc-client.ts", async (original) => ({
  ...(await original<object>()),
  getAppRpcClient: () => fake.current,
}))
beforeEach(() => {
  fake.current = new FakeRpcClient()
})
afterEach(cleanup)

const session: ApiSessionDetail = {
  id: "session_first",
  rolloutId: "rollout_first",
  conversationId: "conversation_first",
  title: "Untitled session",
  createdAt: "2026-10-09T00:00:00Z",
  updatedAt: "2026-10-09T00:00:00Z",
  seq: 1,
  pendingInputs: [],
  pendingPermissions: [],
  counts: {
    turns: 0,
    inputs: 0,
    tools: 0,
    pendingInputs: 0,
    items: 0,
    permissions: 0,
  },
}

const card = {
  apiBase: "http://api.test",
  threadId: session.id,
  sessionId: session.id,
  rolloutId: session.rolloutId,
  turnId: "turn_a",
  messageId: "answer",
  id: "viz_a",
  title: "Spacing",
  modelContent: "16 px",
  revision: 1,
  multiple: false,
}

function renderFollowup(working = false) {
  const { execution } = useSessionStore.getState()
  useSessionStore.setState({
    apiBase: card.apiBase,
    selection: { sessionId: session.id },
    selectedSession: session,
    promptDraft: createUserInput("Apply this"),
    execution: working ? { ...execution, activeTurnId: "current" } : execution,
  })
  fake.current.respond = (method, params) => {
    if (method === "session/input" || method === "session/input/queue") {
      const { requestId, content } = params as ApiAdmitInputRequest
      return { requestId, content, turnId: "next", inputId: "input_next" }
    }
    if (method === "session/queue/list") return { items: [] }
    throw new ApiRequestError("not found", "not_found")
  }
  render(
    <Transcript>
      <Composer />
    </Transcript>,
  )
  return userEvent.setup()
}

it("queues only the latest visible selection and keeps later changes for another input", async () => {
  const user = renderFollowup(true)
  act(() => {
    offerVisualizationSelection({ ...card, revision: 2, modelContent: "24 px" })
    offerVisualizationSelection(card)
  })
  expect(
    screen.getByRole("button", { name: /24 px/, pressed: true }),
  ).toBeTruthy()
  expect(fake.current.requestsFor("session/input")).toHaveLength(0)
  expect(fake.current.requestsFor("session/input/queue")).toHaveLength(0)
  await user.click(screen.getByRole("textbox", { name: "Message the Mate" }))
  await user.keyboard("{Control>}{Enter}{/Control}")
  expect(screen.queryByText("24 px")).toBeNull()
  act(() =>
    offerVisualizationSelection({
      ...card,
      revision: 3,
      modelContent: "32 px",
    }),
  )
  expect(
    screen.getByRole("button", { name: /32 px/, pressed: true }),
  ).toBeTruthy()
  expect(
    fake.current.requestsFor("session/input/queue")[0]?.params,
  ).toMatchObject({
    sessionId: session.id,
    content: createUserInput(
      "Apply this",
      [],
      [],
      [
        {
          id: "viz_a:2",
          text: "24 px",
          source: {
            kind: "message",
            label: "Spacing",
            messageId: "answer",
            sessionId: session.id,
          },
        },
      ],
    ),
  })
})

it("leaves a multi-card answer out of the input even if only one card was touched", async () => {
  const user = renderFollowup()
  act(() => offerVisualizationSelection({ ...card, multiple: true }))
  expect(
    screen.getByRole("button", { name: /16 px/, pressed: false }),
  ).toBeTruthy()
  await user.click(screen.getByRole("button", { name: "Send" }))
  expect(fake.current.requestsFor("session/input")[0]?.params).toHaveProperty(
    "content",
    createUserInput("Apply this"),
  )
})

it("requires choosing one card in a multi-card answer and preserves ordinary excerpts", async () => {
  const user = renderFollowup()
  const excerpt = {
    id: "original",
    text: "header",
    source: { kind: "file", label: "style.css", path: "/style.css" },
  } as const
  act(() => {
    useSessionStore.getState().addPromptExcerpt(excerpt)
    offerVisualizationSelection({ ...card, multiple: true })
    offerVisualizationSelection({
      ...card,
      multiple: true,
      id: "viz_b",
      title: "Border",
      modelContent: "1 px",
    })
  })
  const spacing = screen.getByRole("button", { name: /16 px/, pressed: false })
  const border = screen.getByRole("button", { name: /1 px/, pressed: false })
  await user.click(spacing)
  await user.click(border)
  expect(spacing.getAttribute("aria-pressed")).toBe("false")
  await user.click(screen.getByRole("button", { name: "Send" }))
  expect(fake.current.requestsFor("session/input")[0]?.params).toMatchObject({
    content: {
      text: "Apply this",
      references: [excerpt, { id: "viz_b:1", text: "1 px" }],
    },
  })
})

it("replaces the restored card snapshot after a failed submission and a newer choice", async () => {
  const user = renderFollowup()
  const respond = fake.current.respond
  fake.current.respond = (method, params) => {
    if (
      method === "session/input" &&
      fake.current.requestsFor(method).length === 1
    )
      throw new Error("Connection lost")
    return respond(method, params)
  }
  act(() => offerVisualizationSelection(card))
  await user.click(screen.getByRole("button", { name: "Send" }))
  expect(useSessionStore.getState().promptExcerpts).toMatchObject([
    { text: "16 px" },
  ])
  act(() =>
    offerVisualizationSelection({
      ...card,
      revision: 2,
      modelContent: "20 px",
    }),
  )
  await user.click(screen.getByRole("button", { name: "Send" }))
  expect(fake.current.requestsFor("session/input")[1]?.params).toMatchObject({
    content: {
      text: "Apply this",
      references: [{ id: "viz_a:2", text: "20 px" }],
    },
  })
})

it("omits dismissed selections, old rollouts and hidden references in recalled history", async () => {
  const user = renderFollowup()
  act(() => {
    useSessionStore.getState().setPromptDraft(
      createUserInput(
        "Apply this",
        [],
        [],
        [
          {
            id: "old",
            text: "hidden",
            source: {
              kind: "message",
              label: "Previous",
              sessionId: session.id,
              messageId: "old",
            },
          },
        ],
      ),
    )
    offerVisualizationSelection({
      ...card,
      id: "viz_old",
      title: "Old",
      rolloutId: "old",
    })
    offerVisualizationSelection({
      ...card,
      id: "viz_other",
      title: "Other pane",
      threadId: "other",
    })
    offerVisualizationSelection(card)
  })
  expect(
    screen.getByRole("button", { name: /Spacing/, pressed: true }),
  ).toBeTruthy()
  await user.click(
    screen.getByRole("button", { name: "Remove selection from Spacing" }),
  )
  expect(
    screen.queryByRole("group", { name: "Visualization selections" }),
  ).toBeNull()
  await user.click(screen.getByRole("button", { name: "Send" }))
  expect(fake.current.requestsFor("session/input")[0]?.params).toHaveProperty(
    "content",
    createUserInput("Apply this"),
  )
})

it("keeps an unallocated native draft and its quotes when switching engines", async () => {
  const { chooseNewEngine } = await import(
    "../../src/gui/store/engine-store.ts"
  )
  useSessionStore.getState().setPromptDraft({
    kind: "input",
    text: "Keep the native draft",
    attachments: [],
    elements: [],
  })
  useSessionStore.getState().addPromptExcerpt({
    id: "quote_native",
    text: "Quoted passage",
    source: {
      kind: "message",
      label: "Assistant message",
      sessionId: "earlier",
      messageId: "answer",
    },
  })
  chooseNewEngine("external")
  chooseNewEngine("")
  expect(useSessionStore.getState().promptDraft?.text).toBe(
    "Keep the native draft",
  )
  expect(useSessionStore.getState().promptExcerpts).toMatchObject([
    { id: "quote_native", text: "Quoted passage" },
  ])
})

it.each([
  "composing",
  "committed",
])("keeps a %s local edit in the same editor through first send and replay", async (editState) => {
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  let releaseInput!: () => void
  const pendingInput = new Promise<void>((resolve) => {
    releaseInput = resolve
  })
  fake.current.respond = async (method, params) => {
    if (method === "session/create") {
      await pending
      return {
        session,
        event: createEventEnvelope({
          sessionId: session.id,
          seq: 1,
          event: { type: EventType.SessionCreated, data: {} },
        }),
      }
    }
    if (method === "session/input") {
      await pendingInput
      const { requestId, content } = params as ApiAdmitInputRequest
      return {
        requestId,
        content,
        turnId: "turn_first",
        inputId: "input_first",
      }
    }
    if (method === "session/queue/list") return { items: [] }
    throw new ApiRequestError("not found", "not_found")
  }
  render(<App />)
  fireEvent.click(screen.getByRole("button", { name: "New session" }))
  const editor = screen.getByRole("textbox", { name: "Message the Mate" })
  await pastePrompt(editor, "Check")
  editor.focus()
  if (editState === "composing") {
    fireEvent.compositionStart(editor)
    const paragraph = editor.querySelector("p")
    if (!paragraph) throw new Error("Editor paragraph missing")
    paragraph.textContent = "Check"
  } else {
    await pastePrompt(editor, "Check the CI smoke flow.", true)
  }
  fireEvent.click(screen.getByRole("button", { name: "New session" }))
  expect(screen.getByRole("textbox", { name: "Message the Mate" })).toBe(editor)
  expect(editor.textContent).toBe(
    editState === "composing" ? "Check" : "Check the CI smoke flow.",
  )
  expect(fake.current.requestsFor("session/create")).toHaveLength(0)
  expect(fake.current.streams).toHaveLength(0)
  expect(useSessionStore.getState().selection.sessionId).toBeUndefined()
  if (editState === "composing") {
    fireEvent.keyDown(editor, { key: "Enter", isComposing: true })
    expect(fake.current.requestsFor("session/create")).toHaveLength(0)
    // The browser delivers the rest of the edit to the original editing target.
    await act(async () => {
      const paragraph = editor.querySelector("p")
      if (!paragraph) throw new Error("Editor paragraph missing")
      paragraph.textContent = "Check the CI smoke flow."
      fireEvent.input(editor, { inputType: "insertCompositionText" })
    })
    // happy-dom cannot commit native input; use the real clipboard transaction.
    fireEvent.compositionEnd(editor)
    await pastePrompt(editor, "Check the CI smoke flow.", true)
  }
  expect(
    screen.getByRole("textbox", { name: "Message the Mate" }).textContent,
  ).toBe("Check the CI smoke flow.")
  expect(screen.getByRole("textbox", { name: "Message the Mate" })).toBe(editor)
  fireEvent.click(screen.getByRole("button", { name: "Send" }))
  expect(fake.current.requestsFor("session/create")).toHaveLength(1)
  expect(fake.current.requestsFor("session/input")).toHaveLength(0)
  expect(screen.getByRole("textbox", { name: "Message the Mate" })).toBe(editor)
  expect(editor.textContent).toBe("Check the CI smoke flow.")
  await act(async () => release())
  expect(fake.current.requestsFor("session/input")).toHaveLength(1)
  expect(editor.textContent).toBe("")
  expect(useSessionStore.getState().promptDraft).toBeUndefined()
  expect(fake.current.requestsFor("session/input")[0]?.params).toMatchObject({
    sessionId: session.id,
    content: { text: "Check the CI smoke flow." },
  })
  const stream = fake.current.streams.at(-1)
  if (!stream) throw new Error("Session stream missing")
  act(() => stream.emitSnapshot({ session }))
  expect(screen.getByRole("textbox", { name: "Message the Mate" })).toBe(editor)
  expect(screen.getByRole("button", { name: "Sending" })).toHaveProperty(
    "disabled",
    true,
  )
  fireEvent.keyDown(editor, { key: "Enter" })
  expect(fake.current.requestsFor("session/input")).toHaveLength(1)
  act(() => stream.emitReady())
  expect(screen.getByRole("textbox", { name: "Message the Mate" })).toBe(editor)
  expect(document.activeElement).toBe(editor)
  await act(async () => releaseInput())
  expect(screen.getByRole("textbox", { name: "Message the Mate" })).toBe(editor)
  expect(editor.textContent).toBe("")
  expect(fake.current.requestsFor("session/create")).toHaveLength(1)
  expect(fake.current.requestsFor("session/input")).toHaveLength(1)
  await pastePrompt(editor, "The next task")
  // An explicit new-session intent still owns a fresh editor and parks the
  // previous conversation's draft rather than leaking it into the new one.
  await act(async () => {
    useSessionStore.getState().clearSessionSelection()
  })
  const next = screen.getByRole("textbox", { name: "Message the Mate" })
  expect(next).not.toBe(editor)
  expect(next.textContent).toBe("")
  expect(
    useSessionStore.getState().sessionDrafts[session.id]?.content?.text,
  ).toBe("The next task")
})

it("keeps the welcome layout for a local draft until its first send creates the conversation", async () => {
  const projectSession = {
    ...session,
    projectId: "project_default",
    workingDirectory: "/default",
  }
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  let releaseInput!: () => void
  const pendingInput = new Promise<void>((resolve) => {
    releaseInput = resolve
  })
  fake.current.respond = async (method, params) => {
    if (method === "session/create") {
      await pending
      return {
        session: projectSession,
        event: createEventEnvelope({
          sessionId: session.id,
          seq: 1,
          event: { type: EventType.SessionCreated, data: {} },
        }),
      }
    }
    if (method === "session/input") {
      await pendingInput
      const { requestId, content } = params as ApiAdmitInputRequest
      return {
        requestId,
        content,
        turnId: "turn_first",
        inputId: "input_first",
      }
    }
    throw new ApiRequestError("not found", "not_found")
  }
  render(<App />)
  fireEvent.click(screen.getByRole("button", { name: "New session" }))
  const editor = screen.getByRole("textbox", { name: "Message the Mate" })
  const surface = editor.closest(".conversation-surface")
  const expectWelcomeLayout = (heading = "What should we build?") => {
    expect(surface?.getAttribute("data-empty")).toBe("true")
    expect(
      screen.getByRole("heading", {
        name: heading,
      }),
    ).toBeDefined()
    expect(
      screen.queryByRole("heading", { name: "Untitled session" }),
    ).toBeNull()
    expect(screen.getByRole("textbox", { name: "Message the Mate" })).toBe(
      editor,
    )
  }
  expectWelcomeLayout()
  act(() =>
    useSidebarStore.setState({
      currentProject: "project_default",
      projects: [
        {
          id: "project_default",
          name: "Default project",
          roots: ["/default"],
          metadata: {},
          position: 0,
          pinned: false,
          createdAt: 0,
          updatedAt: 0,
        },
      ],
    }),
  )
  expectWelcomeLayout("What should we build in Default project?")
  expect(
    screen.getByRole("button", { name: "New session project" }),
  ).toHaveProperty("disabled", false)
  expect(
    screen.getByRole("button", { name: "New session project" }).textContent,
  ).toBe("Default project")
  await pastePrompt(editor, "Begin")
  expectWelcomeLayout("What should we build in Default project?")
  expect(fake.current.requestsFor("session/create")).toHaveLength(0)
  expect(fake.current.streams).toHaveLength(0)
  fireEvent.click(screen.getByRole("button", { name: "Send" }))
  expect(fake.current.requestsFor("session/create")).toHaveLength(1)
  expect(fake.current.requestsFor("session/create")[0]?.params).toEqual({
    projectId: "project_default",
    workingDirectory: "/default",
  })
  expect(fake.current.requestsFor("session/input")).toHaveLength(0)
  expect(editor.textContent).toBe("Begin")
  expectWelcomeLayout("What should we build in Default project?")
  await act(async () => release())
  expect(fake.current.requestsFor("session/input")).toHaveLength(1)
  expect(editor.textContent).toBe("")
  expect(useSessionStore.getState().promptDraft).toBeUndefined()
  expect(surface?.hasAttribute("data-empty")).toBe(false)
  expect(
    screen.getByRole("heading", { name: "Untitled session" }),
  ).toBeDefined()
  expect(
    screen.queryByRole("button", { name: "New session project" }),
  ).toBeNull()
  const stream = fake.current.streams.at(-1)
  if (!stream) throw new Error("Session stream missing")
  act(() => stream.emitSnapshot({ session: projectSession }))
  expect(surface?.hasAttribute("data-empty")).toBe(false)
  act(() => stream.emitReady())
  expect(surface?.hasAttribute("data-empty")).toBe(false)
  const input = fake.current.requestsFor("session/input")[0]
    ?.params as ApiAdmitInputRequest
  act(() =>
    stream.emitEvent(
      createEventEnvelope({
        sessionId: session.id,
        seq: 2,
        event: {
          type: EventType.InputAdmitted,
          data: {
            requestId: input.requestId,
            inputId: "input_first",
            role: InputRole.User,
            content: {
              kind: "input",
              text: "Begin",
              elements: [],
              attachments: [],
            },
          },
        },
      }),
    ),
  )
  expect(surface?.hasAttribute("data-empty")).toBe(false)
  expect(
    screen.getByRole("heading", { name: "Untitled session" }),
  ).toBeDefined()
  expect(screen.getByRole("textbox", { name: "Message the Mate" })).toBe(editor)
  await act(async () => releaseInput())
})

it("keeps the composer docked until the first Turn page is ready", async () => {
  render(<App />)
  await act(async () => useSessionStore.getState().selectSession(session.id))
  const stream = fake.current.streams.at(-1)
  if (!stream) throw new Error("Session stream missing")
  const editor = screen.getByRole("textbox", { name: "Message the Mate" })
  const surface = editor.closest(".conversation-surface")
  expect(surface?.hasAttribute("data-empty")).toBe(false)
  expect(screen.getByRole("status").textContent).toBe("Loading conversation…")
  act(() =>
    stream.emitSnapshot({
      session: { ...session, counts: { ...session.counts, inputs: 1 } },
    }),
  )
  expect(surface?.hasAttribute("data-empty")).toBe(false)
  expect(screen.queryByText("Loading conversation…")).toBeNull()
  expect(screen.getByRole("textbox", { name: "Message the Mate" })).toBe(editor)
})
