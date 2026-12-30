// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react"
import { afterEach, expect, it } from "vitest"
import { conversationFindRanges } from "../../src/gui/components/conversation-find-text.ts"
import { MarkdownView } from "../../src/gui/components/markdown.tsx"
import { markdownVisibleText } from "../../src/shared/markdown-visible-text.ts"

afterEach(cleanup)

it("indexes only the rendered first footnote definition", () => {
  const markdown =
    "body[^x]\n\n[^x]: first visible definition\n\n[^x]: second invisible definition"
  const visible = "first visible definition"
  const { container } = render(<MarkdownView text={markdown} />)
  expect(conversationFindRanges(container, visible)).toHaveLength(1)
  expect(markdownVisibleText(markdown)).toContain(visible)
  expect(markdownVisibleText(markdown)).not.toContain(
    "second invisible definition",
  )
})

it.each([
  ["`foo_bar | **literal** &amp;`", "foo_bar | **literal** &amp;"],
  ["**中文。**下一句", "中文。下一句"],
  [
    "| First | Second |\n| --- | --- |\n| foo_bar | x\\|y |",
    "First Second foo_bar x|y",
  ],
])("indexes the actual rendered Markdown text for %s", (markdown, visible) => {
  const { container } = render(<MarkdownView text={markdown} />)
  expect(conversationFindRanges(container, visible)).toHaveLength(1)
  expect(markdownVisibleText(markdown)).toBe(visible)
})
