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
  reduceExecutionView,
} from "../../src/gui/execution-view.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import { createEventEnvelope } from "../../src/kernel/events.ts"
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

function centeredConversationGeometry() {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return new DOMRect(
        this.classList.contains("conversation-content") ? 48 : 0,
        0,
        this.classList.contains("conversation-content") ? 768 : 864,
        400,
      )
    },
  )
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

it("shows an incoming agent task as a sourced message without user edit actions", () => {
  const event = createEventEnvelope({
    sessionId: "session_1",
    seq: 1,
    createdAt: at,
    event: {
      type: "input.admitted",
      data: {
        requestId: "request_agent",
        inputId: "input_agent",
        role: "runtime",
        source: "agent",
        provenance: {
          sourceThreadId: "session_parent",
          sourceRequestId: "request_parent",
        },
        content: inputParts("Review the persistence boundary"),
      },
    },
  })
  useSessionStore.setState({
    execution: reduceExecutionView(createExecutionViewState(), {
      type: "durable",
      event,
    }),
  })
  render(<Transcript />)
  const message = screen.getByRole("article", { name: "Agent message" })
  expect(message.textContent).toContain("Review the persistence boundary")
  expect(
    within(message).queryByRole("button", { name: "Edit & resubmit" }),
  ).toBeNull()
  expect(
    within(message).getByRole("button", { name: "Copy agent message" }),
  ).toBeTruthy()
  expect(screen.queryByText("Conversation will appear here")).toBeNull()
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

it("waits for upward intent before loading history above a short latest reply", async () => {
  const loadEarlierHistory = vi.fn(async () => false)
  const prefetchEarlierHistory = vi.fn(async () => true)
  useSessionStore.setState({
    historyBefore: 10,
    loadEarlierHistory,
    prefetchEarlierHistory,
  })
  render(<Transcript />)
  const viewport = document.querySelector<HTMLElement>(
    ".conversation-transcript-viewport",
  )
  if (!viewport) throw new Error("Expected transcript viewport")
  scrollGeometry(viewport)
  Object.defineProperty(viewport, "scrollHeight", {
    value: 300,
    configurable: true,
  })

  fireEvent.scroll(viewport)
  fireEvent.wheel(viewport, { deltaY: 20 })
  expect(loadEarlierHistory).not.toHaveBeenCalled()
  await act(async () => {
    fireEvent.wheel(viewport, { deltaY: -20 })
  })
  expect(loadEarlierHistory).toHaveBeenCalledTimes(1)
  await act(async () => {
    fireEvent.keyDown(viewport, { key: "ArrowUp" })
  })
  expect(loadEarlierHistory).toHaveBeenCalledTimes(2)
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

it("prefetches within one viewport of the earlier boundary without rendering or moving scroll", () => {
  const prefetchEarlierHistory = vi.fn(async () => true)
  const loadEarlierHistory = vi.fn(async () => false)
  useSessionStore.setState({
    historyBefore: 10,
    prefetchEarlierHistory,
    loadEarlierHistory,
  })
  render(<Transcript />)
  const viewport = document.querySelector<HTMLElement>(
    ".conversation-transcript-viewport",
  )
  if (!viewport) throw new Error("Expected transcript viewport")
  scrollGeometry(viewport)
  viewport.scrollTop = 800
  fireEvent.scroll(viewport)
  expect(prefetchEarlierHistory).not.toHaveBeenCalled()
  fireEvent.wheel(viewport, { deltaY: -20 })
  viewport.scrollTop = 399
  fireEvent.scroll(viewport)
  expect(prefetchEarlierHistory).toHaveBeenCalledTimes(1)
  expect(loadEarlierHistory).not.toHaveBeenCalled()
  expect(viewport.scrollTop).toBe(399)
  expect(useSessionStore.getState().historyBefore).toBe(10)
  expect(useSessionStore.getState().execution.entries).toBe(entries)
})

it("requests one earlier page to fill an initially unfilled viewport", async () => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400)
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(400)
  const prefetchEarlierHistory = vi.fn(async () => true)
  const loadEarlierHistory = vi.fn(async () => false)
  useSessionStore.setState({
    historyBefore: 10,
    prefetchEarlierHistory,
    loadEarlierHistory,
  })
  render(<Transcript />)
  expect(prefetchEarlierHistory).toHaveBeenCalledTimes(1)
  expect(loadEarlierHistory).toHaveBeenCalledTimes(1)
  await act(async () => {})
  expect(loadEarlierHistory).toHaveBeenCalledTimes(1)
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

it("reveals collapsed commentary when following a saved excerpt source", () => {
  const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView")
  const excerpt: ContextExcerpt = {
    id: "excerpt_progress",
    text: "Checking the implementation",
    source: {
      kind: "message",
      label: "Assistant message",
      sessionId: "session_1",
      messageId: "progress",
    },
  }
  render(
    <TooltipProvider>
      <Transcript />
      <ContextExcerpts excerpts={[excerpt]} />
    </TooltipProvider>,
  )
  expect(
    document.querySelector('[data-context-message-id="progress"]'),
  ).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "1 annotation" }))
  fireEvent.click(
    screen.getByRole("button", { name: "Go to source for excerpt 1" }),
  )
  const source = document.querySelector('[data-context-message-id="progress"]')
  expect(source).not.toBeNull()
  expect(scrollIntoView.mock.contexts).toContain(source)
  expect(scrollIntoView).toHaveBeenCalledWith({
    block: "center",
    behavior: "smooth",
  })
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("collapses completed process output and keeps the final answer visible", () => {
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      entries: [
        ...entries.slice(0, 3),
        readTool("tool_between_reasoning", "src/index.ts"),
        {
          kind: "reasoning",
          itemId: "reasoning_2",
          turnId: "turn_1",
          text: "More reasoning details",
          status: "completed",
          at,
        },
        ...entries.slice(3),
      ],
    },
  })
  render(<Transcript />)
  expect(screen.getByText("Final answer")).toBeDefined()
  expect(screen.queryByText("Checking the implementation")).toBeNull()
  expect(screen.queryByRole("list", { name: "Agent activity" })).toBeNull()
  expect(screen.queryByText("Reasoning details", { selector: "p" })).toBeNull()
  const toggles = screen.getAllByRole("button", { name: "Worked for 1m 49s" })
  expect(toggles).toHaveLength(1)
  const [toggle] = toggles
  if (toggle === undefined) throw new Error("Expected a reasoning disclosure")
  expect(toggle.getAttribute("aria-expanded")).toBe("false")
  const disclosure = document.getElementById(
    toggle.getAttribute("aria-controls") ?? "",
  )
  expect(disclosure?.getAttribute("aria-hidden")).toBe("true")
  fireEvent.click(toggle)
  expect(screen.getByText("Checking the implementation")).toBeDefined()
  expect(screen.queryByRole("button", { name: "Reasoning" })).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "1 read" }))
  expect(
    screen.getByRole("button", { name: /Read src\/index\.ts/ }),
  ).toBeDefined()
  expect(screen.queryByText("Reasoning details", { selector: "p" })).toBeNull()
  for (const reasoning of screen.getAllByRole("button", { name: "Reasoning" }))
    fireEvent.click(reasoning)
  expect(
    screen
      .getByText("Reasoning details", { selector: "p" })
      .closest("[aria-hidden]")
      ?.getAttribute("aria-hidden"),
  ).toBe("false")
  expect(
    screen
      .getByText("More reasoning details", { selector: "p" })
      .closest("[aria-hidden]")
      ?.getAttribute("aria-hidden"),
  ).toBe("false")
  fireEvent.click(toggle)
  expect(screen.queryByRole("list", { name: "Agent activity" })).toBeNull()
  expect(disclosure?.getAttribute("aria-hidden")).toBe("true")
  expect(disclosure?.hasAttribute("hidden")).toBe(true)
  fireEvent.click(toggle)
  expect(
    screen
      .getAllByRole("button", { name: "Reasoning" })
      .every((button) => button.getAttribute("aria-expanded") === "true"),
  ).toBe(true)
  expect(
    screen
      .getByText("Reasoning details", { selector: "p" })
      .closest("[hidden]"),
  ).toBeNull()
  expect(screen.getByText("Final answer")).toBeDefined()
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

  expect(screen.getByText("Context compacted").closest("[hidden]")).not.toBeNull()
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

it("keeps a standalone manual compaction turn visible", () => {
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      entries: [
        {
          kind: "compaction",
          status: "completed",
          itemId: "compact_only",
          turnId: "turn_1",
        },
      ],
    },
  })
  render(<Transcript />)

  expect(screen.getByText("Context compacted").closest("ol")).toBeNull()
  expect(screen.getByText("Context compacted").closest("[hidden]")).toBeNull()
})

it("groups adjacent tool actions behind a deterministic collapsed summary", () => {
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      activeTurnId: "turn_1",
      entries: [
        ...entries.slice(0, 2),
        readTool("tool_1", "src/first.ts"),
        readTool("tool_2", "src/second.ts"),
        ...entries.slice(2),
      ],
    },
  })
  render(<Transcript />)

  expect(
    screen
      .getByText("Checking the implementation", { selector: "p" })
      .closest('[aria-hidden="true"]'),
  ).toBeNull()
  const tools = screen.getByRole("button", {
    name: "2 reads",
  })
  expect(tools.textContent).toBe("2 reads")
  expect(tools.getAttribute("aria-expanded")).toBe("false")
  expect(
    screen.queryByRole("button", { name: /Read src\/first\.ts/ }),
  ).toBeNull()

  fireEvent.click(tools)

  expect(
    screen.getByRole("button", { name: /Read src\/first\.ts/ }),
  ).toBeDefined()
  expect(
    screen.getByRole("button", { name: /Read src\/second\.ts/ }),
  ).toBeDefined()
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

it("keeps a failed batch compact and preserves opened output across folds", () => {
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      activeTurnId: "turn_1",
      entries: [
        entries[0] as ExecutionEntry,
        readTool("first", "src/first.ts"),
        entries[2] as ExecutionEntry,
        readTool("failed", "src/missing.ts", "failed"),
        readTool("last", "src/last.ts"),
        entries[3] as ExecutionEntry,
      ],
    },
  })
  render(<Transcript />)
  const batch = screen.getByRole("button", { name: "3 reads Failed" })
  expect(batch.getAttribute("aria-expanded")).toBe("false")
  expect(screen.queryByText("Could not read file")).toBeNull()
  expect(
    screen.queryByRole("button", { name: /Read src\/first\.ts/ }),
  ).toBeNull()

  fireEvent.click(batch)
  const error = screen.getByText("Could not read file")
  expect(error.closest("[hidden]")).toBeNull()
  expect(
    screen
      .getByRole("button", { name: /Read src\/missing\.ts/ })
      .getAttribute("aria-expanded"),
  ).toBe("true")
  const first = screen.getByRole("button", { name: /Read src\/first\.ts/ })
  const last = screen.getByRole("button", { name: /Read src\/last\.ts/ })
  expect(first.getAttribute("aria-expanded")).toBe("false")
  expect(last.getAttribute("aria-expanded")).toBe("false")
  expect(screen.queryByText("src/first.ts contents")).toBeNull()
  expect(screen.queryByText("src/last.ts contents")).toBeNull()

  fireEvent.click(first)
  const output = screen.getByText("src/first.ts contents")
  fireEvent.click(batch)
  expect(error.closest("[hidden]")).not.toBeNull()
  expect(output.closest("[hidden]")).not.toBeNull()
  fireEvent.click(batch)
  expect(screen.getByText("Could not read file")).toBe(error)
  expect(screen.getByText("src/first.ts contents")).toBe(output)
  expect(output.closest("[hidden]")).toBeNull()
  expect(first.getAttribute("aria-expanded")).toBe("true")
  expect(last.getAttribute("aria-expanded")).toBe("false")
})

it("keeps live process history available until the turn has a final answer", () => {
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      activeTurnId: "turn_1",
    },
  })
  render(<Transcript />)
  expect(screen.getByRole("button", { name: /^Working / })).toBeDefined()
  expect(screen.getByText("Final answer")).toBeDefined()
  act(() =>
    useSessionStore.setState({
      execution: {
        ...useSessionStore.getState().execution,
        entries: [
          ...entries,
          {
            kind: "assistant",
            itemId: "next",
            turnId: "turn_1",
            text: "Latest output",
            status: "streaming",
            at,
          },
        ],
      },
    }),
  )
  expect(screen.getByText("Latest output")).toBeDefined()
  expect(
    screen.getByText("Final answer").closest('[aria-hidden="true"]'),
  ).toBeNull()
})

it("keeps a marked final answer mounted outside commentary through completion", () => {
  const progress: ExecutionEntry = {
    kind: "assistant",
    itemId: "progress",
    turnId: "turn_1",
    purpose: "commentary",
    text: "I am reviewing the output.",
    status: "completed",
    at,
  }
  const answer: ExecutionEntry = {
    ...progress,
    itemId: "answer",
    purpose: "final_answer",
    text: "The output is ready.",
    status: "streaming",
  }
  const active = {
    ...useSessionStore.getState().execution,
    activeTurnId: "turn_1",
    turnTimings: { turn_1: { startedAt: at } },
    entries: [progress, answer],
  }
  useSessionStore.setState({ execution: active })
  render(<Transcript />)
  const content = screen.getByText(answer.text)
  expect(content.closest("ol")).toBeNull()
  expect(screen.getByText(progress.text).closest("ol")).not.toBeNull()
  act(() =>
    useSessionStore.setState({
      execution: {
        ...active,
        activeTurnId: undefined,
        turnTimings: {
          turn_1: {
            startedAt: at,
            completedAt: at,
            outcome: { status: "completed", answerItemIds: ["answer"] },
          },
        },
        entries: [progress, { ...answer, status: "completed" }],
      },
    }),
  )
  expect(screen.getByText(answer.text)).toBe(content)
  expect(screen.queryByText(progress.text)?.closest("[hidden]")).toBeDefined()
})

it("keeps unmarked prose in the process when a tool follows within the layout window", () => {
  vi.useFakeTimers()
  const answer: ExecutionEntry = {
    kind: "assistant",
    itemId: "answer",
    turnId: "turn_1",
    text: "Opening the file.",
    status: "streaming",
    at,
  }
  const active = {
    ...useSessionStore.getState().execution,
    activeTurnId: "turn_1",
    turnTimings: { turn_1: { startedAt: at } },
    entries: [answer],
  }
  useSessionStore.setState({ execution: active })
  render(<Transcript />)
  const narrative = screen.getByText(answer.text)
  const timeline = narrative.closest("ol")
  expect(timeline).not.toBeNull()
  act(() => {
    vi.advanceTimersByTime(60)
    useSessionStore.setState({
      execution: {
        ...active,
        entries: [answer, readTool("read", "result.ts", "running")],
      },
    })
  })
  act(() => vi.advanceTimersByTime(120))
  expect(screen.getByText(answer.text)).toBe(narrative)
  expect(narrative.closest("ol")).toBe(timeline)
})

it("updates elapsed work time and collapses an open live trace when the turn completes", () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-09-12T00:00:58Z"))
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      activeTurnId: "turn_1",
      turnTimings: { turn_1: { startedAt: at } },
    },
  })
  const { unmount } = render(<Transcript />)
  expect(screen.getByRole("status").textContent).toBe("Working for 58s")
  expect(screen.getByRole("button", { name: "Working for 58s" })).toBeDefined()
  act(() => vi.advanceTimersByTime(3000))
  expect(screen.getByRole("status").textContent).toBe("Working for 1m 1s")
  expect(
    screen
      .getByRole("button", { name: "Working for 1m 1s" })
      .getAttribute("aria-expanded"),
  ).toBe("true")
  fireEvent.click(screen.getByRole("button", { name: "Reasoning" }))
  expect(screen.getByText("Reasoning details")).toBeDefined()
  expect(screen.getByText("Checking the implementation")).toBeDefined()

  act(() => {
    useSessionStore.setState({
      execution: {
        ...useSessionStore.getState().execution,
        activeTurnId: undefined,
        turnTimings: {
          turn_1: { startedAt: at, completedAt: "2026-09-12T00:01:02Z" },
        },
      },
    })
  })
  expect(
    screen
      .getByRole("button", { name: "Worked for 1m 2s" })
      .getAttribute("aria-expanded"),
  ).toBe("false")
  expect(screen.getByText("Final answer")).toBeDefined()
  expect(screen.queryByRole("list", { name: "Agent activity" })).toBeNull()
  expect(
    screen.getByText("Reasoning details").closest("[hidden]"),
  ).not.toBeNull()
  act(() => vi.advanceTimersByTime(5000))
  expect(screen.getByText("Worked for", { exact: false }).textContent).toBe(
    "Worked for 1m 2s",
  )
  unmount()
})

it("provides a completed activity disclosure when the turn has no reasoning", () => {
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      entries: [
        ...entries.filter((entry) => entry.kind !== "reasoning").slice(0, 2),
        readTool("read_only", "src/index.ts"),
        entries[3] as ExecutionEntry,
      ],
    },
  })
  render(<Transcript />)
  expect(screen.queryByText("Checking the implementation")).toBeNull()
  expect(screen.queryByRole("button", { name: "1 read" })).toBeNull()
  expect(screen.getByText("Final answer")).toBeDefined()
  fireEvent.click(screen.getByRole("button", { name: "Worked for 1m 49s" }))
  expect(screen.getByText("Checking the implementation")).toBeDefined()
  expect(screen.queryByRole("button", { name: "1 read" })).toBeNull()
  expect(
    screen.getByRole("button", { name: /Read src\/index\.ts/ }),
  ).toBeDefined()
})

it("retains title-only reasoning and preserves headings when expanding full reasoning", () => {
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      activeTurnId: "turn_1",
      turnTimings: { turn_1: { startedAt: at } },
      entries: [
        ...entries.slice(0, 2),
        {
          kind: "reasoning",
          itemId: "first_summary",
          format: "summary",
          turnId: "turn_1",
          text: "**Implementing favicon fallback**\n\n**Inspecting existing icons**",
          status: "completed",
          at,
        },
        {
          kind: "reasoning",
          itemId: "second_summary",
          format: "summary",
          turnId: "turn_1",
          text: "### Reading rendering tests\n\nKeep **meaningful emphasis** in the details.",
          status: "completed",
          at,
        },
        {
          kind: "reasoning",
          itemId: "live_summary",
          format: "summary",
          turnId: "turn_1",
          text: "**Checking dependencies**\n\n**Checking the",
          status: "streaming",
          at,
        },
        ...entries.slice(3),
      ],
    },
  })
  render(<Transcript />)
  expect(screen.queryByTitle("Checking the")).toBeNull()
  expect(screen.queryByText("Implementing favicon fallback")).toBeNull()
  expect(screen.queryByText("Reading rendering tests")).toBeNull()
  expect(screen.getAllByRole("button", { name: "Reasoning" })).toHaveLength(1)
  expect(screen.queryByText("meaningful emphasis")).toBeNull()
  const batch = screen.getByRole("button", { name: "Reasoning" })
  fireEvent.click(batch)
  const batchContent = document.getElementById(
    batch.getAttribute("aria-controls") ?? "",
  )
  if (!batchContent) throw new Error("Expected a reasoning batch")
  expect(screen.getByText("Implementing favicon fallback")).toBeDefined()
  expect(screen.queryByText("Reading rendering tests")).toBeNull()
  fireEvent.click(
    within(batchContent).getByRole("button", {
      name: /^Reasoning summary$/,
    }),
  )
  expect(
    screen.getByRole("heading", { name: "Reading rendering tests" }),
  ).toBeDefined()
  expect(screen.getByText("Inspecting existing icons")).toBeDefined()
  expect(screen.getByText("Checking dependencies")).toBeDefined()
  expect(screen.getByText("meaningful emphasis").tagName).toBe("STRONG")
  expect(screen.getAllByRole("heading")).toHaveLength(1)
  expect(screen.getByText("Checking the", { selector: "p" })).toBeDefined()
  fireEvent.click(screen.getByRole("button", { name: /^Working/ }))
  expect(screen.getByTitle("Checking the").textContent).toBe("· Checking the")
})

it("keeps raw reasoning inside tool batches and reveals the original process order", () => {
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      entries: [
        ...entries.slice(0, 2),
        {
          kind: "reasoning",
          itemId: "raw_before_tool",
          turnId: "turn_1",
          text: "First raw thought.",
          status: "completed",
          at,
        },
        readTool("first_read", "src/first.ts"),
        {
          kind: "reasoning",
          itemId: "summary_only",
          format: "summary",
          turnId: "turn_1",
          text: "**Inspecting files**\n\n**Comparing implementation**",
          status: "completed",
          at,
        },
        ...entries.slice(2, 3),
        {
          kind: "assistant",
          itemId: "later_progress",
          turnId: "turn_1",
          text: "Now checking the second file",
          status: "completed",
          at,
        },
        readTool("second_read", "src/second.ts"),
        ...entries.slice(3),
      ],
    },
  })
  render(<Transcript />)
  fireEvent.click(screen.getByRole("button", { name: "Worked for 1m 49s" }))
  const activity = screen.getByRole("list", { name: "Agent activity" })
  expect(Array.from(activity.children, (child) => child.textContent)).toEqual([
    "Checking the implementation",
    "1 read",
    "Now checking the second file",
    expect.stringContaining("second.ts"),
  ])
  expect(screen.queryByRole("button", { name: "Reasoning" })).toBeNull()
  expect(screen.queryByText("First raw thought.")).toBeNull()
  const batch = screen.getByRole("button", { name: "1 read" })
  fireEvent.click(batch)
  const batchContent = document.getElementById(
    batch.getAttribute("aria-controls") ?? "",
  )
  if (!batchContent) throw new Error("Expected a process batch")
  expect(screen.getByText("Inspecting files")).toBeDefined()
  expect(screen.getByText("Comparing implementation")).toBeDefined()
  expect(screen.queryByText("Reasoning details")).toBeNull()
  for (const reasoning of within(batchContent).getAllByRole("button", {
    name: "Reasoning",
  }))
    fireEvent.click(reasoning)
  expect(batchContent.textContent).toMatch(
    /First raw thought\.[\s\S]*first\.ts[\s\S]*Inspecting files[\s\S]*Comparing implementation[\s\S]*Reasoning details/,
  )
  expect(screen.getByText("Final answer").closest("ol")).toBeNull()
})

it("keeps narration and reasoning separate from adjacent tool batches", () => {
  const first = readTool("first", "src/one.ts")
  const second = readTool("second", "src/two.ts")
  const third = readTool("third", "src/three.ts")
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      entries: [
        ...entries.slice(0, 1),
        {
          kind: "reasoning",
          itemId: "thought_one",
          turnId: "turn_1",
          source: { callId: "shared_call", itemId: "thought_one" },
          text: "**Inspecting output**\n\nCompare the saved files.",
          status: "completed",
          at,
        },
        {
          kind: "assistant",
          itemId: "progress_one",
          turnId: "turn_1",
          source: { callId: "shared_call", itemId: "progress_one" },
          purpose: "commentary",
          text: "I will compare the first two files.",
          status: "completed",
          at,
        },
        {
          ...first,
          execution: { ...first.execution, modelCallId: "shared_call" },
        },
        {
          ...second,
          execution: { ...second.execution, modelCallId: "shared_call" },
        },
        {
          kind: "assistant",
          itemId: "progress_two",
          turnId: "turn_1",
          source: { callId: "shared_call", itemId: "progress_two" },
          text: "Now checking the third file.",
          status: "completed",
          at,
        },
        {
          ...third,
          execution: { ...third.execution, modelCallId: "shared_call" },
        },
        ...entries.slice(3),
      ],
    },
  })
  render(<Transcript />)
  fireEvent.click(screen.getByRole("button", { name: "Worked for 1m 49s" }))
  const batch = screen.getByRole("button", { name: "2 reads" })
  expect(batch.getAttribute("aria-expanded")).toBe("false")
  expect(
    screen.getAllByText("I will compare the first two files."),
  ).toHaveLength(1)
  expect(screen.getAllByText("Now checking the third file.")).toHaveLength(1)
  expect(screen.queryByRole("button", { name: /I will compare/ })).toBeNull()
  expect(screen.queryByRole("button", { name: /Inspecting output/ })).toBeNull()
  expect(
    screen.getByRole("button", { name: /Read src\/three\.ts/ }),
  ).toBeDefined()
  fireEvent.click(screen.getByRole("button", { name: "Reasoning" }))
  expect(screen.getByText("Compare the saved files.")).toBeDefined()
  fireEvent.click(batch)
  expect(
    screen.getByRole("button", { name: /Read src\/one\.ts/ }),
  ).toBeDefined()
  expect(
    screen.getByRole("button", { name: /Read src\/two\.ts/ }),
  ).toBeDefined()
  expect(
    screen.getAllByText("I will compare the first two files."),
  ).toHaveLength(1)
  expect(screen.getByText("Final answer").closest("ol")).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "Worked for 1m 49s" }))
  fireEvent.click(screen.getByRole("button", { name: "Worked for 1m 49s" }))
  expect(
    screen
      .getByRole("button", { name: "2 reads" })
      .getAttribute("aria-expanded"),
  ).toBe("true")
})

it("keeps tool batches collapsed during reasoning unless the reader opens them", () => {
  const tools = [readTool("first", "one.ts"), readTool("second", "two.ts")]
  const thought: ExecutionEntry = {
    kind: "reasoning",
    itemId: "between_reads",
    turnId: "turn_1",
    format: "raw",
    text: "Check one more file.",
    status: "streaming",
    at,
  }
  const active = {
    ...createExecutionViewState(),
    activeTurnId: "turn_1",
    turnTimings: { turn_1: { startedAt: at } },
    entries: tools,
  }
  useSessionStore.setState({ execution: active })
  render(<Transcript />)
  const batch = () => screen.getByRole("button", { name: "2 reads" })
  expect(batch().getAttribute("aria-expanded")).toBe("false")

  act(() =>
    useSessionStore.setState({
      execution: { ...active, entries: [...tools, thought] },
    }),
  )
  expect(batch().getAttribute("aria-expanded")).toBe("false")
  expect(screen.queryByRole("region", { name: "Activity details" })).toBeNull()
  fireEvent.click(batch())
  expect(screen.getByText(thought.text)).toBeDefined()

  act(() =>
    useSessionStore.setState({
      execution: {
        ...active,
        entries: [
          ...tools,
          { ...thought, status: "completed" },
          readTool("third", "three.ts", "requested"),
        ],
      },
    }),
  )
  expect(
    screen
      .getByRole("button", { name: "3 reads" })
      .getAttribute("aria-expanded"),
  ).toBe("true")
})

it("honors the last toggle of a single tool when the next call arrives", () => {
  const first = readTool("first", "one.ts")
  const active = {
    ...createExecutionViewState(),
    activeTurnId: "turn_1",
    entries: [first],
  }
  useSessionStore.setState({ execution: active })
  render(<Transcript />)
  const tool = screen.getByRole("button", { name: /Read one.ts/ })
  fireEvent.click(tool)
  fireEvent.click(tool)
  act(() =>
    useSessionStore.setState({
      execution: { ...active, entries: [first, readTool("second", "two.ts")] },
    }),
  )
  expect(
    screen
      .getByRole("button", { name: "2 reads" })
      .getAttribute("aria-expanded"),
  ).toBe("false")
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

it("keeps a hosted tool opened through its custom presenter when a batch forms", () => {
  const hosted: ExecutionEntry = {
    kind: "hosted_tool",
    itemId: "code",
    turnId: "turn_1",
    tool: {
      type: "hosted_tool",
      id: "hosted",
      kind: "code_execution",
      status: "completed",
      sourceCode: "print(42)",
    },
  }
  const active = {
    ...createExecutionViewState(),
    activeTurnId: "turn_1",
    entries: [hosted],
  }
  useSessionStore.setState({ execution: active })
  render(<Transcript />)
  fireEvent.click(screen.getByRole("button", { name: /Run code/ }))
  act(() =>
    useSessionStore.setState({
      execution: { ...active, entries: [hosted, readTool("read", "one.ts")] },
    }),
  )
  const details = screen.getByRole("region", { name: "Activity details" })
  expect(
    within(details)
      .getByRole("button", { name: /Run code/ })
      .getAttribute("aria-expanded"),
  ).toBe("true")
})

it("preserves an opened single tool when its batch grows and the turn completes", () => {
  const first = readTool("first", "src/one.ts")
  const second = readTool("second", "src/two.ts", "requested")
  const thought: Extract<ExecutionEntry, { kind: "reasoning" }> = {
    kind: "reasoning",
    itemId: "between_calls",
    turnId: "turn_1",
    text: "Check the next file before deciding.",
    status: "completed",
    at,
  }
  useSessionStore.setState({
    execution: {
      ...createExecutionViewState(),
      activeTurnId: "turn_1",
      entries: [entries[0] as ExecutionEntry, first],
      turnTimings: { turn_1: { startedAt: at } },
    },
  })
  render(<Transcript />)
  expect(screen.queryByRole("button", { name: "1 read" })).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: /Read src\/one\.ts/ }))
  const originalOutput = screen.getByText("src/one.ts contents")

  act(() =>
    useSessionStore.setState((state) => ({
      execution: {
        ...state.execution,
        entries: [...state.execution.entries, thought, second],
      },
    })),
  )
  expect(
    screen
      .getByRole("button", { name: "2 reads" })
      .getAttribute("aria-expanded"),
  ).toBe("true")
  expect(screen.getByText("src/one.ts contents")).toBe(originalOutput)
  expect(
    screen
      .getByRole("button", { name: /Read src\/one\.ts/ })
      .getAttribute("aria-expanded"),
  ).toBe("true")

  act(() =>
    useSessionStore.setState((state) => ({
      execution: {
        ...state.execution,
        activeTurnId: undefined,
        entries: [
          entries[0] as ExecutionEntry,
          first,
          thought,
          { ...second, state: "completed" },
          entries[3] as ExecutionEntry,
        ],
        turnTimings: {
          turn_1: {
            startedAt: at,
            completedAt: "2026-09-12T00:01:49Z",
            outcome: { status: "completed", answerItemIds: ["answer"] },
          },
        },
      },
    })),
  )
  expect(originalOutput.isConnected).toBe(true)
  expect(screen.getAllByText("Final answer")).toHaveLength(1)
  expect(screen.getAllByRole("button", { name: "Copy response" })).toHaveLength(
    1,
  )
  fireEvent.click(screen.getByRole("button", { name: "Worked for 1m 49s" }))
  expect(
    screen
      .getByRole("button", { name: "2 reads" })
      .getAttribute("aria-expanded"),
  ).toBe("true")
  expect(screen.getByText("src/one.ts contents")).toBe(originalOutput)
  expect(originalOutput.closest("[hidden]")).toBeNull()
  expect(screen.getAllByText("Final answer")).toHaveLength(1)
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

it("selects final parts without hiding commentary from the same conversation item", () => {
  const source = { callId: "final_call", itemId: "answer_source" }
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      turnTimings: {
        turn_1: {
          startedAt: at,
          completedAt: at,
          outcome: { status: "completed", answerItemIds: ["answer_source"] },
        },
      },
      entries: [
        ...entries.slice(0, 1),
        {
          kind: "assistant",
          itemId: "progress_part",
          turnId: "turn_1",
          text: "I have checked the result.",
          purpose: "commentary",
          source,
          status: "completed",
          at,
        },
        {
          kind: "assistant",
          itemId: "final_part",
          turnId: "turn_1",
          text: "Only the final answer.",
          purpose: "final_answer",
          source,
          status: "completed",
          at,
        },
      ],
    },
  })
  render(<Transcript />)
  expect(screen.getByText("Only the final answer.").closest("ol")).toBeNull()
  expect(screen.queryByText("I have checked the result.")).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "Worked for 0s" }))
  expect(
    screen.getByText("I have checked the result.").closest("ol"),
  ).toBeDefined()
})

it("shows retry activity before any output and restores the activity heading on recovery", () => {
  useSessionStore.setState({
    execution: {
      ...createExecutionViewState(),
      entries: entries.slice(0, 1),
      activeTurnId: "turn_1",
    },
  })
  render(
    <TooltipProvider>
      <Transcript />
    </TooltipProvider>,
  )
  expect(screen.getByRole("status").textContent).toBe("Working")
  act(() => {
    useSessionStore.setState((state) => ({
      execution: reduceExecutionView(state.execution, {
        type: "transient",
        event: {
          type: "runtime.warning",
          sessionId: "session_1",
          turnId: "turn_1",
          code: "model.retry",
          message:
            "Model request failed (connection_failed); retrying in 336 ms.",
          details: {
            kind: "connection_failed",
            nextAttempt: 2,
            maxAttempts: 4,
            delayMs: 336,
          },
          createdAt: at,
        },
      }),
    }))
  })
  const status = screen.getByRole("status")
  expect(status.textContent).toBe("Reconnecting · attempt 2/4")
  expect(status.closest("section")?.getAttribute("aria-label")).toBe(
    "Current response",
  )
  expect(screen.getByRole("button", { name: "Retry details" })).toBeDefined()
  expect(screen.queryByText(/336 ms/)).toBeNull()
  expect(screen.queryByRole("alert")).toBeNull()

  act(() => {
    useSessionStore.setState((state) => ({
      execution: reduceExecutionView(
        reduceExecutionView(state.execution, {
          type: "transient",
          event: {
            type: "item.started",
            sessionId: "session_1",
            turnId: "turn_1",
            item: { type: "agent_message", itemId: "answer" },
            createdAt: at,
          },
        }),
        {
          type: "transient",
          event: {
            type: "assistant.delta",
            streamId: "stream_1",
            offset: 0,
            sessionId: "session_1",
            turnId: "turn_1",
            itemId: "answer",
            delta: "Connection recovered",
            createdAt: at,
          },
        },
      ),
    }))
  })
  expect(screen.getByRole("status").textContent).toBe("Working")
  expect(screen.queryByText(/Reconnecting/)).toBeNull()
  expect(screen.queryByRole("button", { name: "Retry details" })).toBeNull()
  expect(screen.getByText("Connection recovered")).toBeDefined()
})

it("shows the current retry once when steering input splits the turn", () => {
  useSessionStore.setState({
    execution: {
      ...createExecutionViewState(),
      activeTurnId: "turn_1",
      activeRetry: {
        turnId: "turn_1",
        kind: "rate_limited",
        nextAttempt: 3,
        maxAttempts: 4,
        delayMs: 1000,
        message: "Rate limit reached; retrying.",
      },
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
    },
  })
  render(
    <TooltipProvider>
      <Transcript />
    </TooltipProvider>,
  )
  expect(
    screen.getAllByText("Waiting for rate limit · attempt 3/4"),
  ).toHaveLength(1)
  expect(screen.getAllByRole("button", { name: "Retry details" })).toHaveLength(
    1,
  )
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

it("shows navigation only while the centered body leaves 48 layout pixels of margin", () => {
  let margin = 48
  // A transformed surface must use layout pixels, not its scaled screen gap.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return new DOMRect(
        100 +
          (this.classList.contains("conversation-content") ? margin * 2 : 0),
        0,
        1728,
        800,
      )
    },
  )
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(864)
  const observers: { callback: () => void; targets: Element[] }[] = []
  vi.stubGlobal(
    "ResizeObserver",
    class {
      targets: Element[] = []
      constructor(callback: () => void) {
        observers.push({ callback, targets: this.targets })
      }
      observe(target: Element) {
        this.targets.push(target)
      }
      unobserve() {}
      disconnect() {}
    },
  )
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      entries: [
        ...entries,
        {
          kind: "user_input",
          inputId: "input_2",
          text: "Follow-up",
          at,
          content: inputParts("Follow-up"),
        },
      ],
    },
  })
  render(<Transcript />)
  expect(
    screen.getByRole("navigation", { name: "Conversation messages" }),
  ).toBeDefined()
  const viewport = document.querySelector(".conversation-transcript-viewport")
  const content = document.querySelector(".conversation-content")
  const observer = observers.find(
    ({ targets }) =>
      targets.includes(viewport as Element) &&
      targets.includes(content as Element),
  )
  expect(observer).toBeDefined()
  for (const [nextMargin, visible] of [
    [47, false],
    [0, false],
    [48, true],
    [100, true],
  ] as const) {
    act(() => {
      margin = nextMargin
      observer?.callback()
    })
    expect(
      screen.queryByRole("navigation", { name: "Conversation messages" }) !==
        null,
    ).toBe(visible)
  }
})

it("anchors requests while keeping steering messages inside their request", () => {
  centeredConversationGeometry()
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      entries: [
        ...entries.slice(0, 2),
        {
          kind: "user_input",
          inputId: "input_2",
          text: "Steering message",
          steered: true,
          at,
          content: inputParts("Steering message"),
        },
        ...entries.slice(2),
        {
          kind: "user_input",
          inputId: "input_3",
          text: "Second request",
          at,
          content: inputParts("Second request"),
        },
      ],
    },
  })
  render(<Transcript />)
  const first = screen.getByRole("button", {
    name: "Jump to request 1: First request",
  })
  expect(first).toBeDefined()
  fireEvent.focus(first)
  expect(fireEvent.keyDown(first, { key: "Escape", repeat: true })).toBe(true)
  expect(
    first.querySelector(".conversation-preview")?.getAttribute("data-visible"),
  ).toBe("true")
  expect(fireEvent.keyDown(first, { key: "Escape" })).toBe(false)
  expect(
    first.querySelector(".conversation-preview")?.getAttribute("data-visible"),
  ).toBe("false")
  expect(fireEvent.keyDown(first, { key: "Escape" })).toBe(true)

  expect(
    screen.getByRole("button", { name: "Jump to request 2: Second request" }),
  ).toBeDefined()
  expect(
    screen.queryByRole("button", { name: /Jump to request.*Steering message/ }),
  ).toBeNull()
  expect(screen.getByText("Steering message")).toBeDefined()

  const viewport = document.querySelector(
    "[data-slot=scroll-area-viewport]",
  ) as HTMLElement
  scrollGeometry(viewport)
  viewport.scrollTop = viewport.scrollHeight
  const rect = (top: number, bottom: number) =>
    ({
      top,
      bottom,
      left: 0,
      right: 0,
      width: 0,
      height: bottom - top,
      x: 0,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect
  let anchor: HTMLElement = screen.getByText("First request", {
    selector: "p",
  })
  while (!anchor.parentElement?.className.includes("conversation-content")) {
    anchor = anchor.parentElement as HTMLElement
  }
  viewport.getBoundingClientRect = () => rect(0, 400)
  anchor.getBoundingClientRect = () => rect(-100, -60)

  fireEvent.click(first)
  frame(300)
  expect(viewport.scrollTop).toBe(676)
  expect(
    screen
      .getByRole("button", { name: "Jump to latest output" })
      .getAttribute("data-visible"),
  ).toBe("true")
})

it("marks only the rail markers whose turns intersect the viewport", () => {
  centeredConversationGeometry()
  useSessionStore.setState({
    execution: {
      ...createExecutionViewState(),
      entries: [
        {
          kind: "user_input",
          inputId: "input_1",
          text: "First request",
          at,
          content: inputParts("First request"),
        },
        {
          kind: "assistant",
          itemId: "answer_1",
          turnId: "turn_1",
          text: "Answer one",
          status: "completed",
          at,
        },
        {
          kind: "user_input",
          inputId: "input_steered",
          text: "Extra context",
          steered: true,
          at,
          content: inputParts("Extra context"),
        },
        {
          kind: "user_input",
          inputId: "input_2",
          text: "Second request",
          at,
          content: inputParts("Second request"),
        },
        {
          kind: "assistant",
          itemId: "answer_2",
          turnId: "turn_2",
          text: "Answer two",
          status: "completed",
          at,
        },
      ],
    },
  })
  render(<Transcript />)
  const viewport = document.querySelector(
    "[data-slot=scroll-area-viewport]",
  ) as HTMLElement
  const rect = (top: number, bottom: number) =>
    ({
      top,
      bottom,
      left: 0,
      right: 0,
      width: 0,
      height: bottom - top,
      x: 0,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect
  const anchorFor = (text: string) => {
    let node: HTMLElement = screen.getByText(text, { selector: "p" })
    while (!node.parentElement?.className.includes("conversation-content")) {
      node = node.parentElement as HTMLElement
    }
    return node
  }
  const first = screen.getByRole("button", {
    name: "Jump to request 1: First request",
  })
  const second = screen.getByRole("button", {
    name: "Jump to request 2: Second request",
  })

  viewport.getBoundingClientRect = () => rect(100, 500)
  anchorFor("First request").getBoundingClientRect = () => rect(-300, -250)
  anchorFor("Second request").getBoundingClientRect = () => rect(50, 90)
  fireEvent.scroll(viewport)
  expect(first.getAttribute("aria-current")).toBeNull()
  expect(second.getAttribute("aria-current")).toBe("location")

  // A tall first turn stays marked while its content fills the viewport, even
  // though its own bubble has scrolled out. Steering stays in that segment.
  anchorFor("Extra context").getBoundingClientRect = () => rect(150, 190)
  anchorFor("Second request").getBoundingClientRect = () => rect(600, 650)
  fireEvent.scroll(viewport)
  expect(first.getAttribute("aria-current")).toBe("location")
  expect(second.getAttribute("aria-current")).toBeNull()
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

it("keeps closed question history visible and accepts a later correlated answer", () => {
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
            text: "Local",
            content: inputParts("Local"),
            at,
          },
        ],
      },
    })),
  )
  expect(within(card).getByText("Questions answered")).toBeDefined()
  expect(card.closest("[hidden]")).toBeNull()
  expect(
    screen.getByText("Checking the implementation").closest("[hidden]"),
  ).not.toBeNull()
})

it("promotes only the final answer of a completed turn split by another input", () => {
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
    },
  })
  render(<Transcript />)
  expect(screen.getAllByRole("button", { name: "Copy response" })).toHaveLength(
    1,
  )
  expect(screen.queryByText("Checking the implementation")).toBeNull()
  expect(
    screen
      .getByText("Final answer", { selector: "p" })
      .closest("[aria-hidden]"),
  ).toBeNull()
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

it("does not promote progress when the completed Turn has an explicit empty answer", () => {
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      turnTimings: {
        turn_1: {
          completedAt: at,
          outcome: { status: "completed", answerItemIds: [] },
        },
      },
    },
  })
  render(<Transcript />)
  expect(screen.queryByRole("button", { name: "Copy response" })).toBeNull()
})

it("keeps every fragment of a failed turn as activity", () => {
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
  for (const toggle of screen.getAllByRole("button", {
    name: "Worked for 1m 49s",
  }))
    fireEvent.click(toggle)
  for (const text of ["Checking the implementation", "Final answer"])
    expect(
      screen
        .getByText(text, { selector: "p" })
        .closest("[aria-hidden]")
        ?.getAttribute("aria-hidden"),
    ).toBe("false")
  expect(screen.getByText(/Provider disconnected/)).toBeDefined()
})

it("does not promote inactive text until its turn has completed", () => {
  useSessionStore.setState({
    execution: {
      ...useSessionStore.getState().execution,
      turnTimings: { turn_1: { startedAt: at } },
    },
  })
  render(<Transcript />)
  expect(screen.queryByRole("button", { name: "Copy response" })).toBeNull()
  expect(
    screen
      .getByText("Final answer", { selector: "p" })
      .closest('[aria-hidden="true"]'),
  ).toBeNull()
})

it("reveals a jump-to-latest button when the reader scrolls up and returns to the bottom on click", () => {
  render(<Transcript />)
  const viewport = document.querySelector(
    "[data-slot=scroll-area-viewport]",
  ) as HTMLElement
  scrollGeometry(viewport)
  // aria-hidden elements compute an empty accessible name, so the collapsed
  // button is located by its aria-label attribute instead of its role.
  const button = document.querySelector(
    "button[aria-label='Jump to latest output']",
  ) as HTMLElement
  expect(button.getAttribute("data-visible")).toBe("false")
  expect(button.tabIndex).toBe(-1)

  viewport.scrollTop = 0
  fireEvent.scroll(viewport)
  expect(button.getAttribute("data-visible")).toBe("true")
  expect(button.getAttribute("aria-hidden")).toBe("false")
  expect(button.tabIndex).toBe(0)

  fireEvent.click(button)
  frame(300)
  expect(viewport.scrollTop).toBe(800)
  expect(button.getAttribute("data-visible")).toBe("false")
  expect(button.tabIndex).toBe(-1)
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
