// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { App } from "../../src/gui/app.tsx"
import { ContextExcerpts } from "../../src/gui/components/context-excerpts.tsx"
import { ConversationMessages } from "../../src/gui/components/conversation-messages.tsx"
import { ConversationScopeContext } from "../../src/gui/components/conversation-scope.tsx"
import { Transcript } from "../../src/gui/components/transcript.tsx"
import { TooltipProvider } from "../../src/gui/components/ui/tooltip.tsx"
import {
  createExecutionViewState,
  type ExecutionEntry,
  projectExecutionView,
} from "../../src/gui/execution-view.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import type { ContextExcerpt } from "../../src/protocol/input-context.ts"
import { fileReadExecution } from "../../src/runtime/tools/execution-descriptors.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"
import { inputParts } from "./input-fixtures.ts"

const at = "2026-09-12T00:00:00Z"
const historyActions = {
  loadEarlierHistory: useSessionStore.getState().loadEarlierHistory,
  prefetchEarlierHistory: useSessionStore.getState().prefetchEarlierHistory,
  loadHistoryThrough: useSessionStore.getState().loadHistoryThrough,
}
const entries: ExecutionEntry[] = [
  {
    kind: "user_input",
    inputId: "input_1",
    text: "First request",
    at,
    content: inputParts("First request"),
  },
  {
    kind: "assistant",
    itemId: "progress",
    turnId: "turn_1",
    text: "Checking the implementation",
    status: "completed",
    at,
  },
  {
    kind: "reasoning",
    itemId: "reasoning",
    turnId: "turn_1",
    text: "Reasoning details",
    status: "completed",
    at,
  },
  {
    kind: "assistant",
    itemId: "answer",
    turnId: "turn_1",
    text: "Final answer",
    status: "completed",
    at,
  },
]

function readTool(
  toolCallId: string,
  path: string,
  state = "completed",
): Extract<ExecutionEntry, { kind: "tool" }> {
  return {
    kind: "tool",
    toolCallId,
    turnId: "turn_1",
    execution: {
      ...fileReadExecution({ path }),
      itemId: `item_${toolCallId}`,
      toolCallId,
      name: "read_file",
      input: { path },
      requiresPermission: false,
    },
    state,
    resultText: `${path} contents`,
    ...(state === "failed"
      ? { resultError: true, resultErrorMessage: "Could not read file" }
      : {}),
  }
}

let frames: Map<number, FrameRequestCallback>
let nextFrame: number
function frame(now: number) {
  act(() => {
    const callbacks = [...frames.values()]
    frames.clear()
    for (const callback of callbacks) callback(now)
  })
}
function scrollGeometry(viewport: HTMLElement) {
  let top = 0
  Object.defineProperties(viewport, {
    scrollTop: {
      get: () => top,
      set: (value: number) => {
        top = Math.max(
          0,
          Math.min(viewport.scrollHeight - viewport.clientHeight, value),
        )
      },
      configurable: true,
    },
    scrollHeight: { value: 1200, configurable: true },
    clientHeight: { value: 400, configurable: true },
  })
}

beforeEach(() => {
  frames = new Map()
  nextFrame = 0
  vi.spyOn(performance, "now").mockReturnValue(0)
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback)
    return nextFrame
  })
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id))
  setTestRendererState({
    ...createInitialSessionState(),
    ...historyActions,
    selection: { sessionId: "session_1" },
    execution: {
      ...createExecutionViewState(),
      entries,
      turnTimings: {
        turn_1: { startedAt: at, completedAt: "2026-09-12T00:01:49Z" },
      },
    },
  })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it("keeps the visible message stationary when streaming continues during an earlier-history request", async () => {
  let finish: (() => void) | undefined
  let prependHeight = 0
  let height = 1200
  const earlier: ExecutionEntry = {
    kind: "user_input",
    inputId: "input_earlier",
    text: "Earlier request",
    content: inputParts("Earlier request"),
    at,
  }
  const loadEarlierHistory = vi.fn(
    (
      options?: Readonly<{
        beforePrepend?: () => void
      }>,
    ) =>
      new Promise<boolean>((resolve) => {
        finish = () => {
          options?.beforePrepend?.()
          prependHeight = 300
          height += 300
          useSessionStore.setState((state) => ({
            historyBefore: undefined,
            execution: {
              ...state.execution,
              entries: [earlier, ...state.execution.entries],
            },
          }))
          resolve(true)
        }
      }),
  )
  useSessionStore.setState({ historyBefore: 10, loadEarlierHistory })
  render(<Transcript />)
  const viewport = document.querySelector<HTMLElement>(
    ".conversation-transcript-viewport",
  )
  const current = document.querySelector(
    ".conversation-content",
  )?.firstElementChild
  if (!viewport || !current) throw new Error("Expected transcript viewport")
  scrollGeometry(viewport)
  Object.defineProperty(viewport, "scrollHeight", {
    get: () => height,
    configurable: true,
  })
  vi.spyOn(current, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(0, prependHeight - viewport.scrollTop, 600, 100),
  )
  fireEvent.wheel(viewport, { deltaY: -20 })
  expect(loadEarlierHistory).toHaveBeenCalledTimes(1)

  act(() => {
    height += 200
    useSessionStore.setState((state) => ({
      execution: {
        ...state.execution,
        entries: [
          ...state.execution.entries,
          {
            kind: "assistant",
            itemId: "live_reply",
            turnId: "turn_live",
            text: "Streaming while history loads",
            status: "streaming",
            at,
          },
        ],
        activeTurnId: "turn_live",
      },
    }))
  })
  expect(viewport.scrollTop).toBe(0)
  viewport.scrollTop = 60
  fireEvent.scroll(viewport)

  await act(async () => {
    finish?.()
  })

  expect(screen.getByText("Earlier request")).toBeDefined()
  expect(viewport.scrollTop).toBe(360)
  expect(current.getBoundingClientRect().top).toBe(-60)
  expect(screen.getByText("Streaming while history loads")).toBeDefined()
})

it("preserves scroll when an earlier page replaces the first turn block", async () => {
  let height = 1200
  const loadEarlierHistory = vi.fn(
    async (options?: Readonly<{ beforePrepend?: () => void }>) => {
      options?.beforePrepend?.()
      height += 300
      useSessionStore.setState((state) => ({
        historyBefore: undefined,
        execution: {
          ...state.execution,
          entries: [
            {
              kind: "assistant",
              itemId: "earlier_progress",
              turnId: "turn_1",
              text: "Earlier progress",
              status: "completed",
              at,
            },
            ...state.execution.entries,
          ],
        },
      }))
      return true
    },
  )
  useSessionStore.setState((state) => ({
    historyBefore: 10,
    loadEarlierHistory,
    execution: { ...state.execution, entries: entries.slice(1) },
  }))
  render(<Transcript />)
  const viewport = document.querySelector<HTMLElement>(
    ".conversation-transcript-viewport",
  )
  const first = document.querySelector(
    ".conversation-content",
  )?.firstElementChild
  if (!viewport || !first) throw new Error("Expected transcript viewport")
  scrollGeometry(viewport)
  Object.defineProperty(viewport, "scrollHeight", {
    get: () => height,
    configurable: true,
  })
  await act(async () => fireEvent.wheel(viewport, { deltaY: -20 }))
  expect(first.isConnected).toBe(false)
  expect(viewport.scrollTop).toBe(300)
})

it.each([
  "assistant",
  "user",
  "question",
] as const)("loads an earlier %s message before revealing its saved excerpt source", async (kind) => {
  const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView")
  const earlier: ExecutionEntry =
    kind === "assistant"
      ? {
          kind: "assistant",
          itemId: "earlier_progress",
          turnId: "turn_earlier",
          text: "Earlier commentary",
          status: "completed",
          at,
        }
      : kind === "question"
        ? {
            kind: "tool",
            toolCallId: "question_earlier",
            turnId: "turn_earlier",
            execution: {
              type: "dynamic_tool_call",
              itemId: "earlier_progress",
              toolCallId: "question_earlier",
              name: "request_user_input_async",
              input: {},
              requiresPermission: false,
            },
            state: "completed",
            output: { questions: [{ title: "Which environment?" }] },
          }
        : {
            kind: "user_input",
            inputId: "earlier_progress",
            text: "Earlier commentary",
            content: inputParts("Earlier commentary"),
            at,
          }
  const loadHistoryThrough = vi.fn(async () => {
    useSessionStore.setState((state) => ({
      historyBefore: undefined,
      execution: {
        ...state.execution,
        entries: [
          earlier,
          {
            kind: "assistant",
            itemId: "earlier_answer",
            turnId: "turn_earlier",
            text: "Earlier answer",
            status: "completed",
            at,
          },
          ...state.execution.entries,
        ],
        turnTimings: {
          ...state.execution.turnTimings,
          turn_earlier: { startedAt: at, completedAt: at },
        },
      },
    }))
    return true
  })
  useSessionStore.setState({ historyBefore: 10, loadHistoryThrough })
  const excerpt: ContextExcerpt = {
    id: "excerpt_earlier",
    text: kind === "question" ? "Which environment?" : "Earlier commentary",
    source: {
      kind: "message",
      label: kind === "question" ? "Question" : "Assistant message",
      sessionId: "session_1",
      messageId: "earlier_progress",
    },
  }
  render(
    <TooltipProvider>
      <Transcript />
      <ContextExcerpts excerpts={[excerpt]} />
    </TooltipProvider>,
  )
  fireEvent.click(screen.getByRole("button", { name: "1 annotation" }))
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: "Go to source for excerpt 1" }),
    )
  })
  expect(loadHistoryThrough).toHaveBeenCalledWith("earlier_progress")
  frame(16)
  const source =
    kind === "question"
      ? screen.getByRole("form", { name: "Questions from your Mate" })
      : document.querySelector('[data-context-message-id="earlier_progress"]')
  expect(source).not.toBeNull()
  expect(
    scrollIntoView.mock.contexts.some(
      (target) =>
        target instanceof HTMLElement &&
        target.dataset.contextMessageId === "earlier_progress",
    ),
  ).toBe(true)
})

it("keeps the opening prompt above its response when compaction finishes before input admission", () => {
  const earlyActivity: ExecutionEntry = {
    kind: "compaction",
    itemId: "preflight",
    turnId: "turn_1",
    status: "completed",
  }
  const execution = {
    ...useSessionStore.getState().execution,
    activeTurnId: "turn_1",
    turnTimings: { turn_1: { inputId: "input_1", startedAt: at } },
    entries: [earlyActivity, ...entries.slice(0, 1)],
  }
  useSessionStore.setState({ execution })
  const { container } = render(<Transcript />)
  expect(container.textContent).toMatch(/First request.*Context compacted/s)

  act(() =>
    useSessionStore.setState({
      execution: {
        ...execution,
        activeTurnId: undefined,
        entries: [earlyActivity, ...entries],
        turnTimings: {
          turn_1: { ...execution.turnTimings.turn_1, completedAt: at },
        },
      },
    }),
  )
  fireEvent.click(screen.getByRole("button", { name: /^Worked for/ }))
  expect(container.textContent).toMatch(
    /First request.*Context compacted.*Checking the implementation.*Final answer/s,
  )
})

it("hides mid-turn compaction, tool media and earlier images when process activity is collapsed", () => {
  const inlineImage = {
    type: "image",
    mediaType: "image/png",
    data: "iVBORw0KGgo=",
  } as const
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      entries: [
        ...entries.slice(0, -1),
        {
          kind: "image_output",
          itemId: "earlier_image",
          turnId: "turn_1",
          label: "Earlier image",
          image: inlineImage,
        },
        {
          ...readTool("tool_img", "capture.png"),
          resultContent: [
            { type: "text", text: "Read image: capture.png" },
            inlineImage,
          ],
        },
        {
          kind: "compaction",
          status: "completed",
          itemId: "compact",
          turnId: "turn_1",
        },
        {
          kind: "image_output",
          itemId: "final_image",
          turnId: "turn_1",
          label: "Final image",
          image: inlineImage,
        },
        ...entries.slice(-1),
      ],
    },
  })
  render(<Transcript />)

  expect(screen.queryByText("Context compacted")).toBeNull()
  expect(screen.queryByRole("region", { name: "Tool attachments" })).toBeNull()
  expect(screen.queryByAltText("Earlier image")).toBeNull()
  expect(screen.getByAltText("Final image")).toBeDefined()
  expect(screen.getByText("Final answer")).toBeDefined()
  expect(screen.queryByText("Checking the implementation")).toBeNull()

  const toggle = screen.getByRole("button", { name: /^Worked for/ })
  fireEvent.click(toggle)

  expect(screen.getByText("Context compacted").closest("ol")).not.toBeNull()
  expect(
    screen
      .getByRole("region", { name: "Tool attachments" })
      .closest("[hidden]"),
  ).toBeNull()
  expect(screen.getByAltText("Earlier image").closest("[hidden]")).toBeNull()

  fireEvent.click(toggle)

  expect(
    screen.getByText("Context compacted").closest("[hidden]"),
  ).not.toBeNull()
  expect(screen.queryByRole("region", { name: "Tool attachments" })).toBeNull()
  expect(
    screen
      .getByRole("region", { name: "Tool attachments", hidden: true })
      .closest("[hidden]"),
  ).not.toBeNull()
  expect(
    screen.getByAltText("Earlier image").closest("[hidden]"),
  ).not.toBeNull()
  expect(screen.getByAltText("Final image").closest("[hidden]")).toBeNull()
  expect(screen.getByText("Final answer").closest("[hidden]")).toBeNull()
})

it("shows a failed single action directly with its error visible", () => {
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      activeTurnId: "turn_1",
      entries: [
        ...entries.slice(0, 2),
        readTool("tool_failed", "src/missing.ts", "failed"),
        ...entries.slice(3),
      ],
    },
  })
  render(<Transcript />)

  expect(
    screen
      .getByRole("button", { name: /Read src\/missing\.ts/ })
      .getAttribute("aria-expanded"),
  ).toBe("true")
  expect(screen.queryByRole("button", { name: "1 read" })).toBeNull()
  expect(screen.getByText("Could not read file")).toBeDefined()
})

it("restores batch and detail choices only in their own thread as history grows", () => {
  const tools = [readTool("first", "one.ts"), readTool("second", "two.ts")]
  const active = {
    ...createExecutionViewState(),
    activeTurnId: "turn_1",
    entries: tools,
  }
  useSessionStore.setState({ execution: active })
  const { unmount } = render(<Transcript />)
  fireEvent.click(screen.getByRole("button", { name: "2 reads" }))
  fireEvent.click(screen.getByRole("button", { name: /Read two.ts/ }))
  unmount()

  useSessionStore.setState({ selection: { sessionId: "another_session" } })
  render(<Transcript />)
  expect(screen.queryByRole("region", { name: "Activity details" })).toBeNull()
  act(() =>
    useSessionStore.setState({
      selection: { sessionId: "session_1" },
      execution: {
        ...active,
        entries: [readTool("earlier", "earlier.ts"), ...tools],
      },
    }),
  )
  const details = screen.getByRole("region", { name: "Activity details" })
  expect(within(details).getByText("two.ts contents")).toBeDefined()
  fireEvent.click(screen.getByRole("button", { name: "3 reads" }))
  act(() => useSessionStore.setState({ execution: active }))
  expect(screen.queryByRole("region", { name: "Activity details" })).toBeNull()
})

it("reveals only the matched tool inside a completed activity group", () => {
  const view = projectExecutionView({
    ...useSessionStore.getState().execution,
    entries: [readTool("other", "one.ts"), readTool("match", "two.ts")],
  })
  render(
    <ConversationScopeContext.Provider
      value={{
        sessionId: "session_1",
        threadId: "history-match:session_1:item_match",
        focusItemId: "item_match",
        apiBase: "",
        workspaceRoot: undefined,
        capabilities: {
          editable: false,
          supportsContextExcerpts: false,
          historyOwnership: "canonical",
        },
        interactiveQuestions: false,
      }}
    >
      <ConversationMessages view={view} />
    </ConversationScopeContext.Provider>,
  )
  expect(screen.getByText("two.ts contents").closest("[hidden]")).toBeNull()
  expect(screen.queryByText("one.ts contents")).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "2 reads" }))
  expect(screen.queryByRole("region", { name: "Activity details" })).toBeNull()
})

it("excludes encrypted reasoning from activity disclosures and tool groups", () => {
  const execution = useSessionStore.getState().execution
  const encrypted: ExecutionEntry = {
    kind: "reasoning",
    format: "redacted",
    itemId: "encrypted",
    turnId: "turn_1",
    status: "completed",
    text: "",
    at,
  }
  useSessionStore.setState({
    execution: {
      ...execution,
      entries: [...entries.slice(0, 1), encrypted, ...entries.slice(-1)],
    },
  })
  render(<Transcript />)
  expect(screen.getByText("Worked for").textContent).toBe("Worked for 1m 49s")
  expect(screen.queryByRole("button", { name: "Worked for 1m 49s" })).toBeNull()
  expect(screen.getByText("Final answer")).toBeDefined()

  act(() =>
    useSessionStore.setState({
      execution: {
        ...execution,
        entries: [
          ...entries.slice(0, 1),
          encrypted,
          readTool("read", "src/one.ts"),
          ...entries.slice(-1),
        ],
      },
    }),
  )
  fireEvent.click(screen.getByRole("button", { name: "Worked for 1m 49s" }))
  expect(
    screen.getByRole("button", { name: /Read src\/one\.ts/ }),
  ).toBeDefined()
  expect(screen.queryByRole("button", { name: "1 read" })).toBeNull()
})

it("keeps terminal failures visible while completed process output is collapsed", () => {
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      entries: [
        ...entries,
        {
          kind: "turn_terminal",
          turnId: "turn_1",
          state: "failed",
          message: "Provider disconnected",
        },
      ],
    },
  })
  render(<Transcript />)
  expect(
    screen
      .getByRole("button", { name: "Worked for 1m 49s" })
      .getAttribute("aria-expanded"),
  ).toBe("false")
  expect(screen.queryByText("Checking the implementation")).toBeNull()
  expect(
    screen.getByText(/Provider disconnected/).closest("[aria-hidden]"),
  ).toBeNull()
})

it("does not display replayed activity until the selected session finishes restoring", () => {
  useSessionStore.setState({ hydratingSessionId: "session_1" })
  render(<App />)
  expect(within(screen.getByRole("main")).getByRole("status").textContent).toBe(
    "Loading conversation…",
  )
  expect(screen.queryByText("First request")).toBeNull()
  expect(
    screen
      .getByRole("textbox", { name: "Message the Mate" })
      .getAttribute("contenteditable"),
  ).toBe("true")
  expect(screen.getByRole("button", { name: "Send" })).toHaveProperty(
    "disabled",
    true,
  )
})

it("keeps pending approvals visible alongside intent updates", () => {
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      activeTurnId: "turn_1",
      entries: [
        ...entries,
        {
          kind: "permission",
          permissionRequestId: "permission_1",
          turnId: "turn_1",
          toolCallId: "tool_1",
          action: "Write config",
          state: "requested",
        },
      ],
    },
  })
  render(<Transcript />)
  expect(
    screen
      .getByText("Checking the implementation", { selector: "p" })
      .closest('[aria-hidden="true"]'),
  ).toBeNull()
  expect(
    screen.getByText("Permission · Write config").closest("[aria-hidden]"),
  ).toBeNull()
  expect(
    screen.getByText("awaiting approval").closest("[aria-hidden]"),
  ).toBeNull()
})

it("keeps a late answer on its original question without creating a second prompt", () => {
  const question: Extract<ExecutionEntry, { kind: "tool" }> = {
    kind: "tool",
    toolCallId: "question_1",
    turnId: "turn_1",
    execution: {
      type: "dynamic_tool_call",
      itemId: "question_item",
      toolCallId: "question_1",
      name: "request_user_input_async",
      input: {},
      requiresPermission: false,
    },
    state: "completed",
    output: {
      questions: [{ title: "Which environment?", options: ["Local", "CI"] }],
    },
  }
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      entries: [
        ...entries.slice(0, 3),
        readTool("before_question", "src/before.ts"),
        question,
        readTool("after_question", "src/after.ts"),
        entries[3] as ExecutionEntry,
      ],
    },
  })
  render(<Transcript />)
  const card = screen.getByRole("form", { name: "Questions from your Mate" })
  expect(card.closest("[hidden]")).toBeNull()
  expect(within(card).getByText("Question closed")).toBeDefined()
  expect(within(card).getByText("Which environment?")).toBeDefined()
  expect(within(card).queryByRole("combobox")).toBeNull()
  expect(screen.queryByText("Checking the implementation")).toBeNull()
  const history = screen.getByRole("button", { name: "Worked for 1m 49s" })
  fireEvent.click(history)
  expect(screen.queryByRole("button", { name: "2 reads" })).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "1 read" }))
  expect(
    screen.getByRole("button", { name: /Read src\/before\.ts/ }),
  ).toBeDefined()
  expect(
    screen.getByRole("button", { name: /Read src\/after\.ts/ }),
  ).toBeDefined()
  fireEvent.click(history)
  expect(card.closest("[hidden]")).toBeNull()

  act(() =>
    useSessionStore.setState((state) => ({
      execution: {
        ...state.execution,
        entries: [
          ...state.execution.entries,
          {
            kind: "user_input",
            inputId: "question_answer",
            questionId: "question_1",
            text: "Which environment?\nLocal",
            content: inputParts("Which environment?\nLocal"),
            at,
          },
          {
            kind: "assistant",
            itemId: "continued",
            turnId: "turn_2",
            status: "completed",
            text: "Local checks passed.",
            at,
          },
        ],
        turnTimings: {
          ...state.execution.turnTimings,
          turn_2: {
            inputId: "question_answer",
            startedAt: at,
            completedAt: at,
          },
        },
      },
    })),
  )
  expect(within(card).getByText("Which environment?")).toBeDefined()
  expect(
    within(card).getByText("Local").closest("[data-context-message-id]"),
  ).toHaveProperty("dataset.contextMessageId", "question_answer")
  expect(
    screen.getAllByRole("button", { name: "Edit & resubmit" }),
  ).toHaveLength(1)
  expect(screen.getByText("Local checks passed.")).toBeDefined()
  expect(screen.getAllByText("Worked for")).toHaveLength(1)
  expect(card.closest("[hidden]")).toBeNull()
  expect(
    screen.getByText("Checking the implementation").closest("[hidden]"),
  ).not.toBeNull()
})

it.each([
  "truncated",
  "refused",
] as const)("renders and copies a %s answer as one continuous Markdown response", async (reason) => {
  const writeText = vi.fn(async (_text: string) => {})
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  })
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      entries: [
        ...entries.slice(0, 2),
        {
          kind: "assistant",
          itemId: "piece_one",
          turnId: "turn_1",
          text: "**Con",
          status: "completed",
          at,
        },
        {
          kind: "assistant",
          itemId: "piece_two",
          turnId: "turn_1",
          text: "tinuation**",
          status: "completed",
          at,
        },
        {
          kind: "turn_terminal",
          turnId: "turn_1",
          state: reason,
          message: "Incomplete output.",
        },
      ],
      turnTimings: {
        turn_1: {
          startedAt: at,
          completedAt: at,
          outcome: {
            status: "completed",
            reason,
            answerItemIds: ["piece_one", "piece_two"],
          },
        },
      },
    },
  })
  render(<Transcript />)
  expect(screen.getByText("Continuation", { selector: "strong" })).toBeDefined()
  expect(screen.getAllByRole("button", { name: "Copy response" })).toHaveLength(
    1,
  )
  expect(screen.getByText(/Incomplete output/)).toBeDefined()
  fireEvent.click(screen.getByRole("button", { name: "Copy response" }))
  await screen.findByRole("button", { name: "Copied response" })
  expect(writeText).toHaveBeenCalledWith("**Continuation**")
})

it("preserves citation sources from every final-answer fragment", () => {
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      entries: ["first", "last"].map((itemId) => ({
        kind: "assistant" as const,
        itemId,
        turnId: "turn_1",
        text: `${itemId} `,
        status: "completed" as const,
        at,
        sources: [
          {
            id: "citation_0_openai_0",
            label: `${itemId} source`,
            url: `https://example.com/${itemId}`,
          },
        ],
      })),
      turnTimings: {
        turn_1: {
          completedAt: at,
          outcome: { status: "completed", answerItemIds: ["first", "last"] },
        },
      },
    },
  })
  render(<Transcript />)
  expect(
    screen.getByRole("link", { name: "first source" }).getAttribute("href"),
  ).toBe("https://example.com/first")
  expect(
    screen.getByRole("link", { name: "last source" }).getAttribute("href"),
  ).toBe("https://example.com/last")
  act(() => {
    const execution = useSessionStore.getState().execution
    useSessionStore.setState({
      execution: {
        ...execution,
        entries: execution.entries.map((entry) =>
          entry.kind === "assistant" && entry.itemId === "first"
            ? {
                ...entry,
                sources: [
                  {
                    id: "citation_0_openai_0",
                    label: "updated source",
                    url: "https://example.com/updated",
                  },
                ],
              }
            : entry,
        ),
      },
    })
  })
  expect(screen.queryByRole("link", { name: "first source" })).toBeNull()
  expect(
    screen.getByRole("link", { name: "updated source" }).getAttribute("href"),
  ).toBe("https://example.com/updated")
})

it("keeps every fragment of a failed turn as activity", () => {
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      entries: [
        ...entries.slice(0, 2),
        {
          kind: "user_input",
          inputId: "message_2",
          steered: true,
          turnId: "turn_1",
          text: "Follow-up",
          at,
          content: inputParts("Follow-up"),
        },
        ...entries.slice(2),
        {
          kind: "turn_terminal",
          turnId: "turn_1",
          state: "failed",
          message: "Provider disconnected",
        },
      ],
    },
  })
  render(<Transcript />)
  expect(screen.queryByRole("button", { name: "Copy response" })).toBeNull()
  expect(
    screen.getAllByRole("button", { name: "Edit & resubmit" }),
  ).toHaveLength(1)
  const response = screen.getByRole("region", { name: "Response" })
  const followUp = within(response).getByText("Follow-up", { selector: "p" })
  expect(followUp.closest("[hidden]")).toBeNull()
  fireEvent.click(
    within(response).getByRole("button", { name: "Worked for 1m 49s" }),
  )
  expect(response.textContent).toMatch(
    /Checking the implementation.*Follow-up.*Final answer/s,
  )
  for (const text of ["Checking the implementation", "Final answer"])
    expect(
      screen
        .getByText(text, { selector: "p" })
        .closest("[aria-hidden]")
        ?.getAttribute("aria-hidden"),
    ).toBe("false")
  expect(screen.getByText(/Provider disconnected/)).toBeDefined()
})

it("marks a queued input as pending until it is admitted", () => {
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      entries: [
        ...entries.slice(0, 2),
        {
          kind: "user_input",
          inputId: "input_2",
          text: "Follow-up",
          at,
          content: inputParts("Follow-up"),
        },
        ...entries.slice(2),
      ],
      queuedInputs: {
        input_2: { id: "input_2", text: "Follow-up", admittedAt: at },
      },
    },
  })
  render(<Transcript />)
  const blockFor = (text: string) => {
    let node: HTMLElement = screen.getByText(text, { selector: "p" })
    while (!node.parentElement?.className.includes("conversation-content")) {
      node = node.parentElement as HTMLElement
    }
    return node
  }
  expect(within(blockFor("Follow-up")).getByText("queued")).toBeDefined()
  expect(within(blockFor("First request")).queryByText("queued")).toBeNull()

  act(() =>
    useSessionStore.setState({
      execution: { ...useSessionStore.getState().execution, queuedInputs: {} },
    }),
  )
  expect(screen.queryByText("queued")).toBeNull()
  expect(screen.getByText("Follow-up", { selector: "p" })).toBeDefined()
})
