// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import Markdown from "react-markdown"
import { afterEach, expect, it, vi } from "vitest"
import { MarkdownView } from "../../src/gui/components/markdown.tsx"
import { Transcript } from "../../src/gui/components/transcript.tsx"
import {
  createExecutionViewState,
  reduceExecutionView,
} from "../../src/gui/execution-view.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"

vi.mock("react-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-markdown")>()
  return { ...actual, default: vi.fn(actual.default) }
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

it("streams new text without parsing unchanged history or reasoning again", () => {
  const at = "2026-09-20T00:00:00Z"
  useSessionStore.setState({
    selection: { sessionId: "session_1" },
    execution: {
      ...createExecutionViewState(),
      activeTurnId: "active",
      entries: [
        {
          kind: "assistant",
          itemId: "answer",
          turnId: "completed",
          text: "Completed **answer**",
          status: "completed",
          at,
        },
        {
          kind: "reasoning",
          itemId: "reasoning",
          turnId: "active",
          text: "Stable reasoning",
          status: "completed",
          at,
        },
        {
          kind: "assistant",
          itemId: "stream",
          turnId: "active",
          text: "Hello",
          status: "streaming",
          at,
        },
      ],
      itemEntryIndexes: { answer: 0, reasoning: 1, stream: 2 },
      turnTimings: { completed: { startedAt: at, completedAt: at } },
    },
  })
  render(<Transcript />)
  fireEvent.click(screen.getByRole("button", { name: "Reasoning" }))
  expect(screen.getByText("Stable reasoning")).toBeDefined()
  vi.mocked(Markdown).mockClear()

  act(() => {
    useSessionStore.setState((state) => ({
      execution: reduceExecutionView(state.execution, {
        type: "transient",
        event: {
          type: "assistant.delta",
          streamId: "stream_1",
          offset: 5,
          sessionId: "session_1",
          turnId: "active",
          itemId: "stream",
          delta: " world",
          createdAt: at,
        },
      }),
    }))
  })
  expect(screen.getByText("Hello world")).toBeDefined()
  // Parsing unchanged Markdown is the expensive boundary this protects.
  expect(
    vi.mocked(Markdown).mock.calls.map(([props]) => props.children),
  ).toEqual(["Hello world"])

  expect(
    screen
      .getByText("Stable reasoning")
      .closest("[aria-hidden]")
      ?.getAttribute("aria-hidden"),
  ).toBe("false")
})

it("updates memoized Markdown when text, styling, or workspace changes", () => {
  const { rerender, container } = render(
    <MarkdownView text="First **answer**" workspaceRoot="/first" />,
  )
  expect(container.firstElementChild?.classList.contains("markdown")).toBe(true)
  vi.mocked(Markdown).mockClear()
  rerender(<MarkdownView text="First **answer**" workspaceRoot="/first" />)
  expect(Markdown).not.toHaveBeenCalled()

  rerender(
    <MarkdownView
      text="Second **answer**"
      workspaceRoot="/second"
      className="updated"
    />,
  )
  expect(screen.getByText("Second", { exact: false }).textContent).toBe(
    "Second answer",
  )
  expect(container.firstElementChild?.classList.contains("updated")).toBe(true)
  expect(container.firstElementChild?.classList.contains("markdown")).toBe(true)
  expect(Markdown).toHaveBeenCalledTimes(1)
})

it("defers parsing hidden reasoning and expands the latest streamed text", () => {
  const at = "2026-09-20T00:00:00Z"
  useSessionStore.setState({
    selection: { sessionId: "session_1" },
    execution: {
      ...createExecutionViewState(),
      activeTurnId: "active",
      entries: [
        {
          kind: "reasoning",
          itemId: "reasoning",
          turnId: "active",
          text: "**Inspecting source**\n\nChecking",
          status: "streaming",
          at,
        },
      ],
      itemEntryIndexes: { reasoning: 0 },
    },
  })
  render(<Transcript />)
  const toggle = screen.getByRole("button", { name: "Reasoning…" })
  const disclosure = () =>
    document.getElementById(toggle.getAttribute("aria-controls") ?? "")
  expect(toggle.getAttribute("aria-expanded")).toBe("false")
  expect(Markdown).not.toHaveBeenCalled()

  const appendReasoning = (delta: string) =>
    act(() => {
      useSessionStore.setState((state) => ({
        execution: reduceExecutionView(state.execution, {
          type: "transient",
          event: {
            type: "reasoning.delta",
            streamId: "stream_1",
            offset: state.execution.entries.reduce(
              (length, entry) =>
                entry.kind === "reasoning" ? entry.text.length : length,
              0,
            ),
            sessionId: "session_1",
            turnId: "active",
            itemId: "reasoning",
            delta,
            createdAt: at,
          },
        }),
      }))
    })

  appendReasoning(" the **latest**")
  appendReasoning(" result")
  expect(Markdown).not.toHaveBeenCalled()
  expect(disclosure()?.textContent ?? "").toBe("")

  fireEvent.click(toggle)
  expect(toggle.getAttribute("aria-expanded")).toBe("true")
  expect(disclosure()?.textContent).toContain("Inspecting source")
  expect(disclosure()?.textContent).toContain("Checking the latest result")
  expect(
    Array.from(
      disclosure()?.querySelectorAll("strong") ?? [],
      (node) => node.textContent,
    ),
  ).toContain("latest")
  expect(
    vi
      .mocked(Markdown)
      .mock.calls.some(([props]) =>
        String(props.children).includes("Inspecting source"),
      ),
  ).toBe(true)
  appendReasoning(" now")
  expect(disclosure()?.textContent).toContain("Checking the latest result now")

  fireEvent.click(toggle)
  vi.mocked(Markdown).mockClear()
  appendReasoning(" again")
  expect(toggle.getAttribute("aria-expanded")).toBe("false")
  expect(disclosure()?.hidden).toBe(true)
  expect(Markdown).not.toHaveBeenCalled()
  fireEvent.click(toggle)
  expect(disclosure()?.textContent).toContain(
    "Checking the latest result now again",
  )
})
