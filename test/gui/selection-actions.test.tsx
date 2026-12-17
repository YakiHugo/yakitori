// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { useState } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { UserMessageCell } from "../../src/gui/components/cells/user-message-cell.tsx"
import { ContextExcerpts } from "../../src/gui/components/context-excerpts.tsx"
import {
  ExcerptSourceLayer,
  findContextSource,
  requestExcerptEdit,
  resolveExcerptRange,
  selectionOffsets,
} from "../../src/gui/components/excerpt-source.tsx"
import { SelectionActions } from "../../src/gui/components/selection-actions.tsx"
import {
  type ContextExcerpt,
  contextSourceAttributes,
} from "../../src/gui/conversation-context.ts"
import { usePreferencesStore } from "../../src/gui/store/preferences-store.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { inputFixture } from "../fixtures/user-input.ts"

const source = {
  kind: "message",
  label: "Assistant message",
  sessionId: "main",
  messageId: "answer",
} as const
const excerpt: ContextExcerpt = {
  id: "excerpt_one",
  text: "useful explanation",
  source,
  anchor: { startOffset: 2, endOffset: 20 },
}
beforeEach(() => {
  const rect = new DOMRect(100, 100, 120, 20)
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(rect)
  vi.spyOn(Range.prototype, "getClientRects").mockReturnValue(
    Object.assign([rect], {
      item: (index: number) => (index === 0 ? rect : null),
    }),
  )
})
afterEach(() => {
  cleanup()
  window.getSelection()?.removeAllRanges()
})
function selectText(element: HTMLElement) {
  const range = document.createRange()
  range.selectNodeContents(element)
  window.getSelection()?.removeAllRanges()
  window.getSelection()?.addRange(range)
  fireEvent.pointerUp(element)
}
const actions = () => ({
  onAddToConversation: vi.fn(),
  onAskInSideChat: vi.fn(),
})

it.each([
  "Add to chat",
  "Ask in side chat",
])("%s immediately attaches the same anchored excerpt without requiring a comment", async (action) => {
  const props = actions()
  render(
    <>
      <p {...contextSourceAttributes(source)}>
        A{" "}
        <span>
          useful <strong>explanation</strong>
        </span>
        .
      </p>
      <SelectionActions {...props} />
    </>,
  )
  const selected = screen.getByText("useful", { exact: false }).closest("span")
  if (!selected) throw new Error("Missing selected source")
  selectText(selected)
  await userEvent.setup().click(screen.getByRole("button", { name: action }))
  const callback =
    action === "Add to chat" ? props.onAddToConversation : props.onAskInSideChat
  expect(callback).toHaveBeenCalledWith(
    expect.objectContaining({
      text: "useful explanation",
      source,
      anchor: { startOffset: 2, endOffset: 20 },
    }),
  )
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(window.getSelection()?.isCollapsed).toBe(true)
})

it("routes a side conversation selection by its owning tab rather than its source session", async () => {
  const props = actions()
  render(
    <>
      <div data-side-chat-id="side-tab">
        <p {...contextSourceAttributes(source)}>Side response</p>
      </div>
      <SelectionActions {...props} />
    </>,
  )
  selectText(screen.getByText("Side response"))
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Add to chat" }))
  expect(props.onAddToConversation).toHaveBeenCalledWith(
    expect.objectContaining({ source }),
    "side-tab",
  )
})

it("ignores editable text and selections spanning sources; Escape dismisses the toolbar", () => {
  render(
    <>
      <div {...contextSourceAttributes(source)}>
        <div contentEditable suppressContentEditableWarning>
          Draft text
        </div>
        <p>First message</p>
      </div>
      <p {...contextSourceAttributes({ ...source, messageId: "other" })}>
        Second message
      </p>
      <SelectionActions {...actions()} />
    </>,
  )
  selectText(screen.getByText("Draft text"))
  expect(screen.queryByRole("toolbar")).toBeNull()
  const range = document.createRange()
  range.setStart(screen.getByText("First message"), 0)
  range.setEnd(screen.getByText("Second message"), 1)
  window.getSelection()?.removeAllRanges()
  window.getSelection()?.addRange(range)
  fireEvent.pointerUp(screen.getByText("Second message"))
  expect(screen.queryByRole("toolbar")).toBeNull()
  selectText(screen.getByText("First message"))
  fireEvent.keyDown(document, { key: "Escape" })
  expect(screen.queryByRole("toolbar")).toBeNull()
})

it.each([
  "hidden",
  "changed",
])("rejects a captured selection after its source is %s", async (mutation) => {
  const props = actions()
  render(
    <>
      <p {...contextSourceAttributes(source)}>Original response</p>
      <SelectionActions {...props} />
    </>,
  )
  const element = screen.getByText("Original response")
  selectText(element)
  if (mutation === "hidden") element.hidden = true
  else element.textContent = "Replaced response"
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Add to chat" }))
  expect(props.onAddToConversation).not.toHaveBeenCalled()
})

it("resolves UTF-16 offsets across replacement nodes and refuses a changed quote", () => {
  const element = document.createElement("p")
  element.innerHTML = "A <span>useful <strong>explanation</strong></span>."
  const range = document.createRange()
  const selected = element.querySelector("span")
  if (!selected) throw new Error("Missing selected source")
  range.selectNodeContents(selected)
  expect(selectionOffsets(element, range)).toEqual({
    startOffset: 2,
    endOffset: 20,
  })
  element.innerHTML = "<span>A useful</span><em> explanation.</em>"
  expect(resolveExcerptRange(element, excerpt)?.toString()).toBe(
    "useful explanation",
  )
  element.textContent = "A changed explanation."
  expect(resolveExcerptRange(element, excerpt)).toBeUndefined()
})

it("finds a source by identity even when its display label changes", () => {
  render(
    <p {...contextSourceAttributes({ ...source, label: "Renamed response" })}>
      Text
    </p>,
  )
  expect(findContextSource(source)).toBe(screen.getByText("Text"))
})

function Draft({
  ownerId = "main",
  showSource = true,
}: {
  ownerId?: string
  showSource?: boolean
}) {
  const [excerpts, setExcerpts] = useState<ContextExcerpt[]>([excerpt])
  return (
    <>
      {showSource ? (
        <p {...contextSourceAttributes(source)}>A useful explanation.</p>
      ) : null}
      <ContextExcerpts
        ownerId={ownerId}
        excerpts={excerpts}
        onChange={(next) =>
          setExcerpts((items) =>
            items.map((item) => (item.id === next.id ? next : item)),
          )
        }
        onRemove={(id) =>
          setExcerpts((items) => items.filter((item) => item.id !== id))
        }
      />
      <ExcerptSourceLayer
        items={excerpts.map((excerpt, index) => ({
          excerpt,
          ownerId,
          number: index + 1,
          conversation: "main conversation",
        }))}
      />
    </>
  )
}

it("previews annotations on hover without taking focus from the composer", async () => {
  const user = userEvent.setup()
  render(
    <>
      <input aria-label="Draft text" />
      <Draft showSource={false} />
    </>,
  )
  const composer = screen.getByRole("textbox", { name: "Draft text" })
  await user.click(composer)
  await user.hover(screen.getByRole("button", { name: "1 annotation" }))
  const preview = screen.getByRole("dialog", { name: "Annotations" })
  expect(document.activeElement).toBe(composer)
  await user.hover(preview)
  expect(within(preview).getByText("useful explanation")).toBeDefined()
  await user.unhover(preview)
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(document.activeElement).toBe(composer)
})

it("keeps Enter used by an input method in the comment editor and supports multiline comments", async () => {
  const user = userEvent.setup()
  render(<Draft />)
  await user.click(
    screen.getByRole("button", { name: "Open excerpt 1 in main conversation" }),
  )
  const comment = screen.getByRole("textbox")
  await user.type(comment, "第一行")
  fireEvent.keyDown(comment, { key: "Enter", isComposing: true })
  expect(screen.getByRole("textbox")).toBe(comment)
  await user.keyboard("{Shift>}{Enter}{/Shift}第二行")
  expect((comment as HTMLTextAreaElement).value).toBe("第一行\n第二行")
  await user.keyboard("{Enter}")
  expect(screen.queryByRole("textbox")).toBeNull()
  await user.click(screen.getByRole("button", { name: "1 annotation" }))
  expect(screen.getByText("第一行 第二行")).toBeDefined()
})

it("edits and clears comments without a mounted source, and Escape discards an unsaved edit", async () => {
  const user = userEvent.setup()
  render(<Draft showSource={false} />)
  const open = async () => {
    await user.click(screen.getByRole("button", { name: "1 annotation" }))
    expect(screen.getByText(/cannot be located precisely/)).toBeDefined()
    await user.click(
      screen.getByRole("button", { name: "Edit excerpt 1: Assistant message" }),
    )
  }
  await open()
  await user.type(screen.getByRole("textbox"), "Saved feedback")
  await user.click(screen.getByRole("button", { name: "Save comment" }))
  await open()
  await user.type(screen.getByRole("textbox"), " discarded")
  await user.keyboard("{Escape}")
  await open()
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
    "Saved feedback",
  )
  await user.clear(screen.getByRole("textbox"))
  await user.keyboard("{Enter}")
  expect(screen.queryByText("Saved feedback")).toBeNull()
})

it("highlights the passage only while editing or hovering the source marker and removes the marker with the excerpt", async () => {
  render(<Draft />)
  const user = userEvent.setup()
  const marker = screen.getByRole("button", {
    name: "Open excerpt 1 in main conversation",
  })
  expect(document.querySelector(".excerpt-highlight")).toBeNull()
  await user.hover(marker)
  expect(document.querySelector(".excerpt-highlight")).not.toBeNull()
  await user.unhover(marker)
  expect(document.querySelector(".excerpt-highlight")).toBeNull()
  await user.click(marker)
  expect(document.activeElement).toBe(screen.getByRole("textbox"))
  expect(document.querySelector(".excerpt-highlight")).not.toBeNull()
  await user.type(screen.getByRole("textbox"), "Feedback")
  await user.keyboard("{Enter}")
  expect(document.querySelector(".excerpt-highlight")).toBeNull()
  expect(
    screen.getByRole("button", { name: "Open excerpt 1 in main conversation" }),
  ).toBeDefined()
  await user.click(screen.getByRole("button", { name: "1 annotation" }))
  await user.click(screen.getByRole("button", { name: "Remove excerpt 1" }))
  await waitFor(() =>
    expect(
      screen.queryByRole("button", {
        name: "Open excerpt 1 in main conversation",
      }),
    ).toBeNull(),
  )
  expect(document.querySelector(".excerpt-highlight")).toBeNull()
})

it("scopes source edit requests to one draft even when two drafts reference the same excerpt ID", async () => {
  render(
    <>
      <Draft ownerId="main" showSource={false} />
      <Draft ownerId="side" showSource={false} />
    </>,
  )
  act(() => requestExcerptEdit({ ownerId: "side", excerptId: excerpt.id }))
  expect(screen.getAllByRole("dialog")).toHaveLength(1)
  await userEvent.setup().type(screen.getByRole("textbox"), "Side only")
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Save comment" }))
  act(() => requestExcerptEdit({ ownerId: "main", excerptId: excerpt.id }))
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("")
})

it("stops highlighting a source that has changed without losing the editable snapshot", async () => {
  render(<Draft />)
  act(() => {
    screen.getByText("A useful explanation.").textContent =
      "A changed explanation."
  })
  await waitFor(() =>
    expect(
      screen.queryByRole("button", {
        name: "Open excerpt 1 in main conversation",
      }),
    ).toBeNull(),
  )
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "1 annotation" }))
  expect(
    within(screen.getByRole("dialog")).getByText("useful explanation"),
  ).toBeDefined()
})

it("shows each saved excerpt in order with a read-only original comment", async () => {
  render(
    <ContextExcerpts
      excerpts={[
        { ...excerpt, comment: "Saved" },
        {
          id: "browser",
          text: "A page quote",
          source: {
            kind: "browser",
            label: "Page",
            url: "https://example.com",
          },
        },
      ]}
    />,
  )
  expect(
    screen
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label")),
  ).toEqual(["2 annotations"])
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "2 annotations" }))
  const details = within(screen.getByRole("dialog"))
  expect(
    details.getAllByRole("listitem").map((item) => item.textContent),
  ).toEqual([
    expect.stringContaining("useful explanation"),
    expect.stringContaining("A page quote"),
  ])
  expect(details.getByText("Saved")).toBeDefined()
  expect(screen.queryByRole("textbox")).toBeNull()
  expect(screen.queryByRole("button", { name: /Remove/ })).toBeNull()
})

it("captures UTF-16 offsets in user message text containing Unicode", async () => {
  useSessionStore.setState({ selection: { sessionId: "session_1" } })
  const props = actions()
  const { container } = render(
    <>
      <UserMessageCell
        queued={false}
        entry={{
          kind: "user_input",
          inputId: "input_1",
          at: "2026-10-08T00:00:00Z",
          text: "Before Selected 😀 passage",
          content: inputFixture([
            { type: "text", text: "Before Selected 😀 passage" },
          ]),
        }}
      />
      <SelectionActions {...props} />
    </>,
  )
  const element = container.querySelector<HTMLElement>(
    "[data-context-kind=message]",
  )
  const node = element?.querySelector("p")?.firstChild
  if (!element || !node) throw new Error("Missing user text")
  const range = document.createRange()
  range.setStart(node, 7)
  range.setEnd(node, 26)
  window.getSelection()?.removeAllRanges()
  window.getSelection()?.addRange(range)
  fireEvent.pointerUp(element)
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Add to chat" }))
  const captured = props.onAddToConversation.mock
    .calls[0]?.[0] as ContextExcerpt
  expect(captured).toMatchObject({
    text: "Selected 😀 passage",
    anchor: { startOffset: 7, endOffset: 26 },
    source: { sessionId: "session_1", messageId: "input_1" },
  })
  expect(resolveExcerptRange(element, captured)?.toString()).toBe(
    "Selected 😀 passage",
  )
})

it("separates main and side chat excerpts across tones and highlights passages only on hover or preview", async () => {
  const user = userEvent.setup()
  const sideExcerpt: ContextExcerpt = {
    id: "excerpt_side",
    text: "useful explanation",
    source,
    anchor: { startOffset: 2, endOffset: 20 },
  }
  const { rerender, unmount } = render(
    <>
      <p {...contextSourceAttributes(source)}>A useful explanation.</p>
      <ContextExcerpts
        ownerId="main"
        tone="main"
        excerpts={[excerpt]}
        onRemove={() => {}}
      />
      <ContextExcerpts
        ownerId="side"
        tone="side"
        excerpts={[sideExcerpt]}
        onRemove={() => {}}
      />
      <ExcerptSourceLayer
        items={[
          {
            excerpt,
            ownerId: "main",
            number: 1,
            conversation: "main conversation",
            tone: "main",
          },
          {
            excerpt: sideExcerpt,
            ownerId: "side",
            number: 1,
            conversation: "Side chat",
            tone: "side",
          },
        ]}
      />
    </>,
  )
  const mainMarker = screen.getByRole("button", {
    name: "Open excerpt 1 in main conversation",
  })
  const sideMarker = screen.getByRole("button", {
    name: "Open excerpt 1 in Side chat",
  })
  expect(mainMarker.getAttribute("data-excerpt-tone")).toBe("main")
  expect(sideMarker.getAttribute("data-excerpt-tone")).toBe("side")
  expect(document.querySelector(".excerpt-highlight")).toBeNull()

  await user.hover(mainMarker)
  expect(
    document
      .querySelector('.excerpt-highlight[data-excerpt-tone="main"]')
      ?.getAttribute("data-excerpt-tone"),
  ).toBe("main")
  expect(
    document.querySelector('.excerpt-highlight[data-excerpt-tone="side"]'),
  ).toBeNull()

  await user.hover(sideMarker)
  expect(
    document
      .querySelector('.excerpt-highlight[data-excerpt-tone="side"]')
      ?.getAttribute("data-excerpt-tone"),
  ).toBe("side")
  expect(
    document.querySelector('.excerpt-highlight[data-excerpt-tone="main"]'),
  ).toBeNull()
  await user.unhover(sideMarker)
  expect(document.querySelector(".excerpt-highlight")).toBeNull()

  const [mainPill, sidePill] = screen.getAllByRole("button", {
    name: "1 annotation",
  })
  expect(
    mainPill?.closest(".context-excerpts")?.getAttribute("data-excerpt-tone"),
  ).toBe("main")
  expect(
    sidePill?.closest(".context-excerpts")?.getAttribute("data-excerpt-tone"),
  ).toBe("side")
  if (!sidePill) throw new Error("Missing side annotation pill")
  await user.click(sidePill)
  const dialog = screen.getByRole("dialog", { name: "Annotations" })
  expect(dialog.getAttribute("data-excerpt-tone")).toBe("side")
  await user.hover(within(dialog).getByRole("listitem"))
  expect(
    document.querySelector('.excerpt-highlight[data-excerpt-tone="side"]'),
  ).not.toBeNull()
  await user.keyboard("{Escape}")
  expect(document.querySelector(".excerpt-highlight")).toBeNull()

  const registered = new Map<string, Set<Range>>()
  class FakeHighlight extends Set<Range> {
    constructor(...ranges: Range[]) {
      super(ranges)
    }
  }
  const previousHighlight = globalThis.Highlight
  const previousCss = globalThis.CSS
  Object.defineProperty(globalThis, "Highlight", {
    configurable: true,
    value: FakeHighlight,
  })
  Object.defineProperty(globalThis, "CSS", {
    configurable: true,
    value: { highlights: registered },
  })
  try {
    rerender(
      <>
        <p {...contextSourceAttributes(source)}>A useful explanation.</p>
        <ExcerptSourceLayer
          items={[
            {
              excerpt,
              ownerId: "main",
              number: 1,
              conversation: "main conversation",
              tone: "main",
            },
            {
              excerpt: sideExcerpt,
              ownerId: "side",
              number: 1,
              conversation: "Side chat",
              tone: "side",
            },
          ]}
        />
      </>,
    )
    expect(registered.size).toBe(0)
    await user.hover(
      screen.getByRole("button", {
        name: "Open excerpt 1 in main conversation",
      }),
    )
    expect(registered.get("yakitori-excerpts")?.size).toBe(1)
    expect(registered.has("yakitori-excerpts-side")).toBe(false)
    await user.hover(
      screen.getByRole("button", { name: "Open excerpt 1 in Side chat" }),
    )
    expect(registered.has("yakitori-excerpts")).toBe(false)
    expect(registered.get("yakitori-excerpts-side")?.size).toBe(1)
    rerender(
      <>
        <p {...contextSourceAttributes(source)}>A useful explanation.</p>
        <ExcerptSourceLayer items={[]} />
      </>,
    )
    expect(registered.has("yakitori-excerpts")).toBe(false)
    expect(registered.has("yakitori-excerpts-side")).toBe(false)
    unmount()
  } finally {
    Object.defineProperty(globalThis, "Highlight", {
      configurable: true,
      value: previousHighlight,
    })
    Object.defineProperty(globalThis, "CSS", {
      configurable: true,
      value: previousCss,
    })
  }
})

it("trims blank edges in summary quotes, toggles commented quotes, and localizes built-in source labels", async () => {
  const user = userEvent.setup()
  const rawQuote = "\n\nFirst line\n\n\n\nSecond line\n"
  const anchored: ContextExcerpt = {
    id: "excerpt_multiline",
    text: rawQuote,
    source,
    anchor: { startOffset: 0, endOffset: rawQuote.length },
  }
  const commented: ContextExcerpt = {
    id: "excerpt_commented",
    text: "\n\nQuoted passage\nwith break\n",
    source,
    comment: "Keep checkpoint explicit",
  }
  const previousLanguage = usePreferencesStore.getState().language
  usePreferencesStore.setState({ language: "zh-CN" })
  try {
    render(
      <>
        <div {...contextSourceAttributes(source)}>{rawQuote}</div>
        <ContextExcerpts excerpts={[anchored, commented]} />
      </>,
    )
    await user.click(screen.getByRole("button", { name: "2 条批注" }))
    const dialog = screen.getByRole("dialog", { name: "批注" })
    const items = within(dialog).getAllByRole("listitem")
    expect(items).toHaveLength(2)

    const quoteOnly = items[0]
    expect(quoteOnly?.textContent).toContain("助手消息")
    expect(quoteOnly?.querySelector("blockquote")?.textContent).toBe(
      "First line\n\nSecond line",
    )
    expect(quoteOnly?.textContent).not.toContain("cannot be located")

    const withComment = items[1]
    if (!withComment) throw new Error("Missing commented excerpt item")
    expect(withComment.querySelector("blockquote")).toBeNull()
    const whisper = within(withComment).getByRole("button", {
      expanded: false,
    })
    expect(whisper.textContent).toBe("Quoted passage with break")
    await user.click(whisper)
    expect(whisper.getAttribute("aria-expanded")).toBe("true")
    expect(whisper.textContent).toContain("助手消息")
    expect(withComment.querySelector("blockquote")?.textContent).toBe(
      "Quoted passage\nwith break",
    )

    // Closing and reopening resets expanded state cleanly.
    await user.keyboard("{Escape}")
    await user.click(screen.getByRole("button", { name: "2 条批注" }))
    const reopened = within(
      screen.getByRole("dialog", { name: "批注" }),
    ).getAllByRole("listitem")[1]
    expect(reopened?.querySelector("blockquote")).toBeNull()
  } finally {
    usePreferencesStore.setState({ language: previousLanguage })
  }
})
