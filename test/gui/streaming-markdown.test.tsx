// @vitest-environment happy-dom
import { act, cleanup, render } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { MarkdownView } from "../../src/gui/components/markdown.tsx"

afterEach(() => {
  cleanup()
  vi.useRealTimers()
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
