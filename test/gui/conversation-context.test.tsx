// @vitest-environment happy-dom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { Composer } from "../../src/gui/components/composer.tsx"
import type { ContextExcerpt } from "../../src/gui/conversation-context.ts"
import { ApiRequestError } from "../../src/gui/lib/rpc-client.ts"
import {
  createInitialAppState,
  useAppStore,
} from "../../src/gui/store/app-store.ts"
import {
  createEventEnvelope,
  EventType,
  type InputContent,
  InputRole,
} from "../../src/kernel/events.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"
import { FakeRpcClient } from "./fake-rpc-client.ts"
import { inputParts } from "./input-fixtures.ts"

const fakeRef = vi.hoisted(() => ({
  current: undefined as unknown as FakeRpcClient,
}))
vi.mock("../../src/gui/lib/rpc-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/gui/lib/rpc-client.ts")>()),
  getAppRpcClient: () => fakeRef.current,
}))

const excerpt: ContextExcerpt = {
  id: "excerpt-first",

  text: "const result = await run()",
  comment: "Check the error handling.",
  anchor: { startOffset: 0, endOffset: 25 },
  source: {
    kind: "file",
    label: "main.ts",
    path: "/repo/main.ts",
    sessionId: "session_1",
  },
}

beforeEach(() => {
  window.localStorage.clear()
  fakeRef.current = new FakeRpcClient()
  fakeRef.current.respond = (method) => {
    if (method === "session/skills") return { skills: [] }
    if (method === "session/list") return { sessions: [] }
    throw new ApiRequestError("Unavailable", "not_found")
  }
  setTestRendererState({
    ...createInitialAppState(),
    selection: { sessionId: "session_1" },
    apiBase: "http://api.test",
    promptDraft: inputParts("Please review"),
  })
})
afterEach(() => {
  cleanup()
  useAppStore.setState(createInitialAppState())
})

function holdAdmission() {
  let resolve!: (value: unknown) => void
  let reject!: (cause: unknown) => void
  const pending = new Promise<unknown>((complete, fail) => {
    resolve = complete
    reject = fail
  })
  const fallback = fakeRef.current.respond
  fakeRef.current.respond = (method, params) =>
    method === "session/input" ? pending : fallback(method, params)
  return {
    reject,
    acknowledge() {
      const body = fakeRef.current.requestsFor("session/input")[0]?.params as {
        sessionId: string
        requestId: string
        content: InputContent
      }
      resolve({
        requestId: body.requestId,
        inputId: "input_1",
        content: body.content,
        event: createEventEnvelope({
          sessionId: body.sessionId,
          seq: 2,
          event: {
            type: EventType.InputAdmitted,
            data: {
              requestId: body.requestId,
              inputId: "input_1",
              role: InputRole.User,
              content: body.content,
            },
          },
        }),
      })
    },
  }
}

it("captures excerpt text, comments, and source metadata and clears the draft before acknowledgement", async () => {
  const held = holdAdmission()
  useAppStore.getState().addPromptExcerpt(excerpt)
  const user = userEvent.setup()
  render(<Composer />)
  expect(screen.getByRole("button", { name: "1 annotation" })).toBeDefined()
  await user.click(screen.getByRole("button", { name: "Send" }))
  await waitFor(() =>
    expect(fakeRef.current.requestsFor("session/input")).toHaveLength(1),
  )
  expect(fakeRef.current.requestsFor("session/input")[0]?.params).toMatchObject(
    {
      sessionId: "session_1",
      content: inputFixture(
        inputParts("Please review"),
        { references: [excerpt] }.references,
      ),
    },
  )
  expect(useAppStore.getState().promptDraft).toBeUndefined()
  expect(useAppStore.getState().promptExcerpts).toEqual([])
  expect(screen.queryByRole("button", { name: "1 annotation" })).toBeNull()
  await act(async () => held.acknowledge())
  await waitFor(() =>
    expect(useAppStore.getState().promptDraft).toBeUndefined(),
  )
  expect(useAppStore.getState().promptExcerpts).toEqual([])
  expect(screen.queryByRole("button", { name: "1 annotation" })).toBeNull()
})

it("retains the draft and annotations when admission fails", async () => {
  const held = holdAdmission()
  useAppStore.getState().addPromptExcerpt(excerpt)
  const sending = useAppStore.getState().admitInput(inputParts("Please review"))
  await waitFor(() =>
    expect(fakeRef.current.requestsFor("session/input")).toHaveLength(1),
  )
  held.reject(new ApiRequestError("Connection lost", "not_found"))
  await sending
  expect(useAppStore.getState().promptDraft).toEqual(
    inputParts("Please review"),
  )
  expect(useAppStore.getState().promptExcerpts).toEqual([excerpt])
})

it("preserves annotations added while the submitted snapshot is pending", async () => {
  const held = holdAdmission()
  useAppStore.getState().addPromptExcerpt(excerpt)
  const sending = useAppStore.getState().admitInput(inputParts("Please review"))
  await waitFor(() =>
    expect(fakeRef.current.requestsFor("session/input")).toHaveLength(1),
  )
  useAppStore
    .getState()
    .addPromptExcerpt({ ...excerpt, comment: "A revised comment" })
  const later = { ...excerpt, id: "excerpt-later", text: "Additional context" }
  useAppStore.getState().addPromptExcerpt(later)
  held.acknowledge()
  await sending
  expect(useAppStore.getState().promptExcerpts).toEqual([
    { ...excerpt, comment: "A revised comment" },
    later,
  ])
})

it("preserves a comment being typed on a new annotation while the submitted snapshot is acknowledged", async () => {
  const held = holdAdmission()
  useAppStore.getState().addPromptExcerpt(excerpt)
  const user = userEvent.setup()
  render(<Composer />)
  await user.click(screen.getByRole("button", { name: "Send" }))
  await waitFor(() =>
    expect(fakeRef.current.requestsFor("session/input")).toHaveLength(1),
  )
  act(() => useAppStore.getState().addPromptExcerpt(excerpt))
  await user.click(screen.getByRole("button", { name: "1 annotation" }))
  await user.click(
    screen.getByRole("button", { name: "Edit excerpt 1: main.ts" }),
  )
  const comment = screen.getByRole("textbox", {
    name: "Excerpt comment (optional)",
  })
  await user.clear(comment)
  await user.type(comment, "Still editing")
  await act(async () => held.acknowledge())
  expect((comment as HTMLTextAreaElement).value).toBe("Still editing")
  expect(useAppStore.getState().promptExcerpts[0]?.comment).toBe(
    "Still editing",
  )
})

it("keeps annotations with their session when another session is selected during admission", async () => {
  const held = holdAdmission()
  useAppStore.getState().addPromptExcerpt(excerpt)
  const sending = useAppStore.getState().admitInput(inputParts("Please review"))
  await waitFor(() =>
    expect(fakeRef.current.requestsFor("session/input")).toHaveLength(1),
  )
  await useAppStore.getState().selectSession("session_2")
  expect(useAppStore.getState().promptExcerpts).toEqual([])
  const second = {
    ...excerpt,
    id: "excerpt-second",
    text: "Another session's draft",
  }
  useAppStore.getState().addPromptExcerpt(second)
  held.acknowledge()
  await sending
  expect(useAppStore.getState().promptExcerpts).toEqual([second])
  await useAppStore.getState().selectSession("session_1")
  expect(useAppStore.getState().promptExcerpts).toEqual([])
})

it("lets the composer preview and remove annotations without expanding an inline inspector", async () => {
  useAppStore.setState({ promptDraft: undefined })
  useAppStore.getState().addPromptExcerpt({ ...excerpt, comment: "" })
  const user = userEvent.setup()
  render(<Composer />)
  expect(
    (screen.getByRole("button", { name: "Send" }) as HTMLButtonElement)
      .disabled,
  ).toBe(false)
  await user.click(screen.getByRole("button", { name: "1 annotation" }))
  expect(screen.getAllByText("const result = await run()")).toHaveLength(1)
  expect(
    screen.queryByRole("textbox", { name: "Excerpt comment (optional)" }),
  ).toBeNull()
  await user.click(screen.getByRole("button", { name: "Remove excerpt 1" }))
  expect(
    (screen.getByRole("button", { name: "Send" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true)
  expect(useAppStore.getState().promptExcerpts).toEqual([])
})

it("keeps new-conversation excerpts separate and carries them through the first admission", async () => {
  useAppStore.getState().addPromptExcerpt(excerpt)
  useAppStore.getState().startNewSession()
  const newExcerpt = {
    ...excerpt,
    id: "excerpt-new",
    text: "A new task's context",
  }
  useAppStore.getState().addPromptExcerpt(newExcerpt)
  await useAppStore.getState().selectSession("session_1")
  expect(useAppStore.getState().promptExcerpts).toEqual([excerpt])

  const fallback = fakeRef.current.respond
  fakeRef.current.respond = (method, params) =>
    method === "session/create"
      ? {
          session: {
            id: "session_created",
            conversationId: "conversation_created",
            seq: 1,
            createdAt: "2026-09-19T00:00:00Z",
            updatedAt: "2026-09-19T00:00:00Z",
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
          },
          event: createEventEnvelope({
            sessionId: "session_created",
            seq: 1,
            event: { type: EventType.SessionCreated, data: {} },
          }),
        }
      : fallback(method, params)
  const held = holdAdmission()
  useAppStore.getState().startNewSession()
  expect(useAppStore.getState().promptExcerpts).toEqual([newExcerpt])
  const sending = useAppStore.getState().admitInput(inputParts(""))
  await waitFor(() =>
    expect(fakeRef.current.requestsFor("session/input")).toHaveLength(1),
  )
  expect(fakeRef.current.requestsFor("session/input")[0]?.params).toMatchObject(
    {
      sessionId: "session_created",
      content: inputFixture([], { references: [newExcerpt] }.references),
    },
  )
  expect(useAppStore.getState().promptExcerpts).toEqual([])
  held.acknowledge()
  await sending
  expect(useAppStore.getState().promptExcerpts).toEqual([])
  await useAppStore.getState().selectSession("session_1")
  expect(useAppStore.getState().promptExcerpts).toEqual([excerpt])
})
