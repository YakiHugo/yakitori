// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { useState } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { ContextExcerpts } from "../../src/gui/components/context-excerpts.tsx"
import {
  ExcerptSourceLayer,
  requestExcerptEdit,
  resolveExcerptRange,
  selectionOffsets,
} from "../../src/gui/components/excerpt-source.tsx"
import { SelectionActions } from "../../src/gui/components/selection-actions.tsx"
import {
  type ContextExcerpt,
  contextSourceAttributes,
} from "../../src/gui/conversation-context.ts"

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

it("focuses the comment editor and removes the source marker with its excerpt", async () => {
  render(<Draft />)
  const user = userEvent.setup()
  const marker = screen.getByRole("button", {
    name: "Open excerpt 1 in main conversation",
  })
  await user.click(marker)
  expect(document.activeElement).toBe(screen.getByRole("textbox"))
  await user.type(screen.getByRole("textbox"), "Feedback")
  await user.keyboard("{Enter}")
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
