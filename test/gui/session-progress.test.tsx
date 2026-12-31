// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { UserQuestionsCell } from "../../src/gui/components/cells/session-progress-cell.tsx"
import { createExecutionViewState } from "../../src/shared/execution-view.ts"
import { ApiRequestError } from "../../src/gui/lib/rpc-client.ts"
import { questionAnswerMemory } from "../../src/gui/question-answer-memory.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { clearThreadScopes } from "../../src/gui/store/thread-scope-store.ts"
import { inputParts } from "./input-fixtures.ts"

const request = vi.hoisted(() => vi.fn())
vi.mock("../../src/gui/lib/rpc-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/gui/lib/rpc-client.ts")>()),
  getAppRpcClient: () => ({ request }),
}))
beforeEach(() => {
  questionAnswerMemory.clear()
  clearThreadScopes()
  useSessionStore.setState({ execution: createExecutionViewState() })
})
afterEach(() => {
  cleanup()
  request.mockReset()
})

it("advances a choice locally, keeps drafts when going back, and sends only the final selection and its note", async () => {
  useSessionStore.setState({
    selection: { sessionId: "session_questions" },
    execution: {
      ...createExecutionViewState(),
      pendingQuestionIds: ["ask_pages"],
    },
  })
  request.mockResolvedValue({})
  const user = userEvent.setup()
  render(
    <UserQuestionsCell
      toolCallId="ask_pages"
      itemId="item_pages"
      request={{
        kind: "user_questions",
        questions: [
          { title: "Which release?", options: ["Stable", "Preview"] },
          { title: "Where?", options: ["Workspace", "Downloads"] },
        ],
      }}
    />,
  )
  expect(screen.queryByText("Where?")).toBeNull()
  await user.click(screen.getByRole("radio", { name: "Preview" }))
  await user.click(await screen.findByRole("radio", { name: "Workspace" }))
  await user.click(
    screen.getByRole("button", { name: /Previous question.*Preview/ }),
  )
  expect(screen.getByRole("radio", { name: "Preview" })).toHaveProperty(
    "checked",
    true,
  )
  await user.click(
    screen.getByRole("button", { name: "Add details to Stable" }),
  )
  await user.keyboard("version 1")
  await user.click(screen.getByRole("button", { name: "Next question" }))
  expect(screen.getByRole("radio", { name: "Workspace" })).toHaveProperty(
    "checked",
    true,
  )
  await user.click(
    screen.getByRole("radio", { name: "Other, write my own answer" }),
  )
  await user.keyboard("Directory 2")
  await user.click(screen.getByRole("radio", { name: "Downloads" }))
  expect(request).not.toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "Send answers" }))
  expect(request).toHaveBeenCalledExactlyOnceWith("session/question/answer", {
    sessionId: "session_questions",
    toolCallId: "ask_pages",
    answers: ["Stable · version 1", "Downloads"],
  })
})

it("retries the same correlated answer and waits for durable confirmation", async () => {
  useSessionStore.setState({
    selection: {
      ...useSessionStore.getState().selection,
      sessionId: "session_questions",
    },
    execution: {
      ...createExecutionViewState(),
      pendingQuestionIds: ["ask_1"],
    },
  })
  request
    .mockRejectedValueOnce(new Error("Disconnected"))
    .mockResolvedValueOnce({})
  const user = userEvent.setup()
  render(
    <UserQuestionsCell
      toolCallId="ask_1"
      itemId="item_ask_1"
      request={{
        kind: "user_questions",
        questions: [
          { title: "Destination?", options: ["Workspace", "Downloads"] },
        ],
      }}
    />,
  )
  await user.click(
    screen.getByRole("radio", { name: "Other, write my own answer" }),
  )
  await user.type(
    screen.getByRole("textbox", { name: "Destination?" }),
    "Custom directory",
  )
  await user.click(screen.getByRole("button", { name: "Send answers" }))
  expect(await screen.findByRole("alert")).toHaveProperty(
    "textContent",
    "Disconnected",
  )
  expect(screen.queryByRole("textbox")).toBeNull()
  expect(screen.queryByRole("button", { name: "Skip questions" })).toBeNull()
  await user.click(screen.getByRole("button", { name: "Retry same answers" }))
  expect(
    await screen.findByText("Answers received; waiting for confirmation."),
  ).toBeTruthy()
  expect(screen.queryByText("Questions answered")).toBeNull()
  expect(
    screen.queryByRole("button", { name: "Retry same answers" }),
  ).toBeNull()
  expect(request).toHaveBeenLastCalledWith("session/question/answer", {
    sessionId: "session_questions",
    toolCallId: "ask_1",
    answers: ["Custom directory"],
  })
  act(() =>
    useSessionStore.setState({
      execution: {
        ...createExecutionViewState(),
        entries: [
          {
            kind: "user_input",
            inputId: "answer_1",
            questionId: "ask_1",
            text: "Custom directory",
            at: "2026-09-22T00:00:00Z",
            content: inputParts("Custom directory"),
          },
        ],
      },
    }),
  )
  expect(screen.getByText("Questions answered")).toBeTruthy()
  expect(
    screen.queryByRole("button", { name: "Retry same answers" }),
  ).toBeNull()
  expect(
    questionAnswerMemory.read(
      useSessionStore.getState().apiBase,
      "session_questions",
      "ask_1",
    ),
  ).toBeUndefined()
})

it.each([
  "before failure",
  "after failure",
])("keeps unconfirmed answers retryable when the question closes %s", async (timing) => {
  let reject!: (error: Error) => void
  request
    .mockReturnValueOnce(
      new Promise((_resolve, rejectPromise) => {
        reject = rejectPromise
      }),
    )
    .mockResolvedValueOnce({})
  useSessionStore.setState({
    selection: { sessionId: "session_closed_outbox" },
    execution: {
      ...createExecutionViewState(),
      pendingQuestionIds: ["ask_closing"],
    },
  })
  const user = userEvent.setup()
  render(
    <UserQuestionsCell
      toolCallId="ask_closing"
      itemId="item_ask_closing"
      request={{
        kind: "user_questions",
        questions: [
          { title: "Destination?", options: ["Workspace", "Downloads"] },
        ],
      }}
    />,
  )
  await user.click(
    screen.getByRole("radio", { name: "Other, write my own answer" }),
  )
  await user.type(
    screen.getByRole("textbox", { name: "Destination?" }),
    "Custom directory",
  )
  await user.click(screen.getByRole("button", { name: "Send answers" }))
  const closeQuestion = () =>
    act(() =>
      useSessionStore.setState({ execution: createExecutionViewState() }),
    )
  if (timing === "before failure") {
    closeQuestion()
    expect(screen.getByRole("status").textContent).toBe("Sending…")
    expect(
      screen.queryByRole("button", { name: "Retry same answers" }),
    ).toBeNull()
  }
  await act(async () => reject(new Error("Disconnected")))
  if (timing === "after failure") closeQuestion()

  expect(screen.getByText("Question closed")).toBeTruthy()
  expect(screen.getByText("Custom directory")).toBeTruthy()
  expect(screen.getByText("Workspace")).toBeTruthy()
  expect(screen.getByRole("status").textContent).toContain("unconfirmed")
  expect(screen.queryByRole("combobox")).toBeNull()
  expect(screen.queryByRole("textbox")).toBeNull()
  expect(screen.queryByRole("button", { name: "Skip questions" })).toBeNull()
  expect(screen.queryByRole("button", { name: "Send answers" })).toBeNull()
  expect(request).toHaveBeenCalledOnce()

  await user.click(screen.getByRole("button", { name: "Retry same answers" }))
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[1]).toEqual(request.mock.calls[0])
  expect(request).toHaveBeenLastCalledWith("session/question/answer", {
    sessionId: "session_closed_outbox",
    toolCallId: "ask_closing",
    answers: ["Custom directory"],
  })
  expect(
    await screen.findByText("Answers received; waiting for confirmation."),
  ).toBeTruthy()
  expect(screen.getByText("Question closed")).toBeTruthy()
})

it("requests draft recovery when a closed question answer is definitively rejected", async () => {
  let reject!: (error: Error) => void
  request.mockReturnValue(
    new Promise((_resolve, rejectPromise) => {
      reject = rejectPromise
    }),
  )
  const originalRestoreQuestionDraft =
    useSessionStore.getState().restoreQuestionDraft
  const restoreQuestionDraft = vi.fn()
  useSessionStore.setState({
    restoreQuestionDraft,
    selection: { sessionId: "session_rejected_closed" },
    execution: {
      ...createExecutionViewState(),
      pendingQuestionIds: ["ask_rejected_closed"],
    },
  })
  try {
    const user = userEvent.setup()
    render(
      <UserQuestionsCell
        toolCallId="ask_rejected_closed"
        itemId="item_ask_rejected_closed"
        request={{
          kind: "user_questions",
          questions: [{ title: "Destination?" }],
        }}
      />,
    )
    await user.type(
      screen.getByRole("textbox", { name: "Destination?" }),
      "Custom directory",
    )
    await user.click(screen.getByRole("button", { name: "Send answers" }))
    act(() =>
      useSessionStore.setState({ execution: createExecutionViewState() }),
    )
    await act(async () =>
      reject(new ApiRequestError("Invalid answer", "invalid_input")),
    )

    expect(restoreQuestionDraft).toHaveBeenCalledExactlyOnceWith(
      "session_rejected_closed",
      "ask_rejected_closed",
    )
    expect(
      questionAnswerMemory.read(
        useSessionStore.getState().apiBase,
        "session_rejected_closed",
        "ask_rejected_closed",
      ),
    ).toBeUndefined()
    expect(screen.getByText("Question closed")).toBeTruthy()
    expect(screen.getByRole("alert").textContent).toBe("Invalid answer")
    expect(screen.queryByRole("textbox")).toBeNull()
    expect(screen.queryByRole("button")).toBeNull()
    expect(screen.queryByRole("status")).toBeNull()
  } finally {
    useSessionStore.setState({
      restoreQuestionDraft: originalRestoreQuestionDraft,
    })
  }
})

it("restores an unconfirmed answer after remount without resending automatically", async () => {
  const user = userEvent.setup()
  useSessionStore.setState({
    selection: { sessionId: "session_questions" },
    execution: {
      ...createExecutionViewState(),
      pendingQuestionIds: ["ask_2"],
    },
  })
  request.mockRejectedValueOnce(new Error("Disconnected")).mockResolvedValue({})
  const props = {
    toolCallId: "ask_2",
    itemId: "item_ask_2",
    request: {
      kind: "user_questions" as const,
      questions: [{ title: "Where?" }],
    },
  }
  const view = render(<UserQuestionsCell {...props} />)
  await user.type(screen.getByRole("textbox", { name: "Where?" }), "Workspace")
  await user.click(screen.getByRole("button", { name: "Send answers" }))
  view.unmount()
  const remounted = render(<UserQuestionsCell {...props} />)
  expect(screen.getByText("Workspace")).toBeTruthy()
  expect(screen.getByRole("status").textContent).toContain("unconfirmed")
  expect(request).toHaveBeenCalledOnce()
  await user.click(screen.getByRole("button", { name: "Retry same answers" }))
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[1]).toEqual(request.mock.calls[0])
  remounted.unmount()
  render(<UserQuestionsCell {...props} />)
  expect(screen.getByRole("status").textContent).toBe(
    "Answers received; waiting for confirmation.",
  )
  expect(
    screen.queryByRole("button", { name: "Retry same answers" }),
  ).toBeNull()
})

it("does not show a late transport error after the answer is durably confirmed", async () => {
  let reject!: (error: Error) => void
  request.mockReturnValue(
    new Promise((_resolve, rejectPromise) => {
      reject = rejectPromise
    }),
  )
  const user = userEvent.setup()
  useSessionStore.setState({
    selection: { sessionId: "session_questions" },
    execution: {
      ...createExecutionViewState(),
      pendingQuestionIds: ["ask_late"],
    },
  })
  render(
    <UserQuestionsCell
      toolCallId="ask_late"
      itemId="item_ask_late"
      request={{ kind: "user_questions", questions: [{ title: "Where?" }] }}
    />,
  )
  await user.type(screen.getByRole("textbox", { name: "Where?" }), "Workspace")
  await user.click(screen.getByRole("button", { name: "Send answers" }))
  act(() =>
    useSessionStore.setState({
      execution: {
        ...createExecutionViewState(),
        entries: [
          {
            kind: "user_input",
            inputId: "answer_late",
            questionId: "ask_late",
            text: "Workspace",
            at: "2026-09-22T00:00:00Z",
            content: inputParts("Workspace"),
          },
        ],
      },
    }),
  )
  await act(async () => reject(new Error("Delivery unknown")))
  expect(screen.getByText("Questions answered")).toBeTruthy()
  expect(screen.queryByRole("alert")).toBeNull()
  expect(
    questionAnswerMemory.read(
      useSessionStore.getState().apiBase,
      "session_questions",
      "ask_late",
    ),
  ).toBeUndefined()
})
