// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { Plugin } from "unified"
import { afterEach, expect, it, vi } from "vitest"
import { MarkdownView } from "../../src/gui/components/markdown.tsx"
import { TranscriptDisclosureContent } from "../../src/gui/components/transcript-disclosure.tsx"
import { markdownRemarkPlugins } from "../../src/shared/markdown-plugins.ts"

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

it("only transforms the changing prose and skips Markdown transforms inside an open code block", () => {
  vi.useFakeTimers()
  const transformed: string[] = []
  const observe: Plugin = () => (_, file) => {
    transformed.push(String(file))
  }
  markdownRemarkPlugins.push(observe)
  try {
    const start = "## Summary\n\n**Complete**\n\nMore"
    const { container, rerender } = render(
      <MarkdownView text={start} streaming />,
    )
    transformed.length = 0
    rerender(<MarkdownView text={`${start} text`} streaming />)
    expect(transformed).toEqual(["More text"])

    const code = "## Code\n\n```ts\nconst a = 1\n"
    rerender(<MarkdownView text={code} streaming />)
    transformed.length = 0
    rerender(<MarkdownView text={`${code}\nconst b = a`} streaming />)
    act(() => {
      vi.advanceTimersByTime(50)
    })
    expect(container.querySelector("code")?.textContent).toBe(
      "const a = 1\n\nconst b = a\n",
    )
    expect(transformed).toEqual([])
  } finally {
    markdownRemarkPlugins.pop()
  }
})

it("shows the leading update immediately and keeps flushing during a burst", () => {
  vi.useFakeTimers()
  const { container, rerender } = render(<MarkdownView text="" streaming />)
  const update = (text: string) =>
    rerender(<MarkdownView text={text} streaming />)
  update("A")
  expect(container.textContent).toBe("A")
  for (const text of ["AB", "ABC", "ABCD", "ABCDE"]) {
    act(() => {
      vi.advanceTimersByTime(10)
    })
    update(text)
    expect(container.textContent).toBe("A")
  }
  act(() => {
    vi.advanceTimersByTime(10)
  })
  expect(container.textContent).toBe("ABCDE")
  update("ABCDEF")
  expect(container.textContent).toBe("ABCDE")
  act(() => {
    vi.advanceTimersByTime(50)
  })
  expect(container.textContent).toBe("ABCDEF")
})

it("suspends a queued update when an enclosing disclosure closes", () => {
  vi.useFakeTimers()
  const view = (text: string, open: boolean) => (
    <TranscriptDisclosureContent id="activity" open={open}>
      <TranscriptDisclosureContent id="reasoning" open>
        <MarkdownView text={text} streaming />
      </TranscriptDisclosureContent>
    </TranscriptDisclosureContent>
  )
  const { container, rerender } = render(view("A", true))
  rerender(view("AB", true))
  rerender(view("ABC", true))
  rerender(view("ABC", false))
  act(() => {
    vi.advanceTimersByTime(100)
  })
  expect(container.textContent).toBe("AB")
  rerender(view("ABCD", true))
  expect(container.textContent).toBe("ABCD")
})

it("cancels pending text on replacement and immediately settles the authoritative final Markdown", () => {
  vi.useFakeTimers()
  const { container, rerender } = render(<MarkdownView text="A" streaming />)
  rerender(<MarkdownView text="A reply" streaming />)
  rerender(<MarkdownView text="A reply **pending" streaming />)
  rerender(<MarkdownView text="A reply changed" streaming />)
  expect(container.textContent).toBe("A reply changed")
  rerender(<MarkdownView text="A reply changed again" streaming />)
  rerender(<MarkdownView text="A reply changed **again**" />)
  expect(container.querySelector("strong")?.textContent).toBe("again")
  act(() => {
    vi.advanceTimersByTime(100)
  })
  expect(container.textContent).toBe("A reply changed again")
})

it("keeps an expanded table open as the next paragraph arrives and the response finishes", () => {
  const table = "## Report\n\n| Key | Result |\n| --- | --- |\n| A | Good |"
  const { rerender } = render(<MarkdownView text={table} streaming />)
  fireEvent.click(screen.getByRole("button", { name: "Expand table" }))
  const preview = screen.getByRole("dialog", { name: "Expanded table" })
  const text = `${table}\n\nMore details`
  rerender(<MarkdownView text={text} streaming />)
  expect(screen.getByRole("dialog", { name: "Expanded table" })).toBe(preview)
  rerender(<MarkdownView text={text} />)
  expect(screen.getByRole("dialog", { name: "Expanded table" })).toBe(preview)
})

it.each([
  "~~~c++\nif (a < b && c > d) {\n\n  run();",
  "```text\n\n\n",
  "````ts\ninline\n```\n\n**literal**",
  "```\n\tindented\n\n## literal\n``",
  "```ts\nx\n  ````  \n**after**",
  "> ```text\n> nested\n>\n> **literal**",
  "```math\nx^2",
  "1. one\n\n2",
  "\\[\na\n\nb\n\\]",
])("preserves full Markdown semantics as the tail grows: %j", (tail) => {
  const start = `Intro\n\n${tail}`
  const live = render(<MarkdownView text={start} streaming />)
  const complete = render(<MarkdownView text={start} />)
  expect(live.container.innerHTML).toBe(complete.container.innerHTML)
  const next = `${start}. more`
  live.rerender(<MarkdownView text={next} streaming />)
  complete.rerender(<MarkdownView text={next} />)
  expect(live.container.innerHTML).toBe(complete.container.innerHTML)
})

it("parses appended bold text after a cached code fence without changing earlier blocks", () => {
  const first = "Intro\n\n```ts\nconst value = 1\n```\n\nNext"
  const { container, rerender } = render(
    <MarkdownView text={first} streaming />,
  )
  rerender(<MarkdownView text={`${first} **bold**`} streaming />)
  expect(container.querySelector("strong")?.textContent).toBe("bold")
  expect(container.querySelectorAll("pre code")).toHaveLength(1)
  expect(container.querySelector("pre code")?.textContent).toBe(
    "const value = 1\n",
  )
  expect(
    Array.from(container.querySelectorAll("p"), (node) => node.textContent),
  ).toEqual(["Intro", "Next bold"])
})

it("settles LaTeX math appended after a cached code fence", () => {
  const prefix = "Intro\n\n```text\ncode\n```\n\n\\(x^2"
  const { container, rerender } = render(
    <MarkdownView text={prefix} streaming />,
  )
  expect(container.querySelector(".katex")).toBeNull()
  rerender(<MarkdownView text={`${prefix}\\)`} streaming />)
  expect(container.querySelector(".katex")).not.toBeNull()
  expect(container.querySelectorAll("pre code")).toHaveLength(1)
})

it("resolves a definition added after a cached fenced block", () => {
  const first = "```text\ncode\n```\n\n[read][target]"
  const { container, rerender } = render(
    <MarkdownView text={first} streaming />,
  )
  rerender(
    <MarkdownView
      text={`${first}\n\n[target]: https://example.com/reference`}
      streaming
    />,
  )
  expect(container.querySelector("a")?.getAttribute("href")).toBe(
    "https://example.com/reference",
  )
})

it.each([
  "\n\n- [x] done\n- [ ] later\n\n| Key | Value |\n| --- | --- |\n| A | **B** |",
  "\n\n> quote\n>\n> second\n\n~~~text\nnext\n~~~\n\nTail",
  "\n\n[linked][target]\n\n[target]: https://example.com/reference",
  "\n\nFootnote[^a].\n\n[^a]: A **note**",
  "\n\n~~中文。~~下一句",
  "\n\n\\[\nx+y=z\n\\]",
  "\r\n\r\nChanged line endings\r\n",
])("renders appended Markdown identically to a completed parse: %j", (suffix) => {
  const prefix = "Intro\n\n```text\nliteral <&>\n```\n\nTail"
  const live = render(<MarkdownView text={prefix} streaming />)
  live.rerender(<MarkdownView text={prefix + suffix} streaming />)
  const completed = render(<MarkdownView text={prefix + suffix} />)
  // Code copy controls are part of the real renderer on both paths.
  expect(live.container.innerHTML).toBe(completed.container.innerHTML)
})

it("drops a cached prefix when a streaming response is replaced or finalized", () => {
  const prefix = "Old\n\n```text\nold code\n```\n\nTail"
  const { container, rerender } = render(
    <MarkdownView text={prefix} streaming />,
  )
  const replacement = "New\n\n```text\nnew code\n```\n\n**done**"
  rerender(<MarkdownView text={replacement} streaming />)
  expect(container.textContent).not.toContain("old")
  expect(container.querySelector("strong")?.textContent).toBe("done")
  rerender(<MarkdownView text={replacement} />)
  expect(container.textContent).not.toContain("old")
  expect(container.querySelectorAll("pre")).toHaveLength(1)
})
