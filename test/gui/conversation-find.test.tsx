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
import { useRef } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { ConversationFind } from "../../src/gui/components/conversation-find.tsx"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import { clearThreadScopes } from "../../src/gui/store/thread-scope-store.ts"
import { useWorkspaceStore } from "../../src/gui/store/workspace-store.ts"
import type { ApiSearchSessionOccurrencesResponse } from "../../src/server/protocol.ts"

const { request } = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock("../../src/gui/lib/rpc-client.ts", () => ({
  getAppRpcClient: () => ({ request }),
}))

const highlights = new Map<string, Set<Range>>()
const jump = vi.fn()
const hits: ApiSearchSessionOccurrencesResponse["data"] = [
  {
    turnId: "turn",
    itemId: "prompt",
    snippet: "Needle then needle",
    snippetMatchRange: { start: 0, end: 6 },
  },
  {
    turnId: "turn",
    itemId: "prompt",
    snippet: "Needle then needle",
    snippetMatchRange: { start: 12, end: 18 },
  },
  {
    turnId: "turn",
    itemId: "answer",
    snippet: "Final needle",
    snippetMatchRange: { start: 6, end: 12 },
  },
]

function openFind() {
  fireEvent.keyDown(window, { key: "f", metaKey: true })
}

function Fixture({
  sessionId = "session",
  side = false,
  enabled = true,
}: Readonly<{ sessionId?: string; side?: boolean; enabled?: boolean }>) {
  const containerRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  return (
    <section
      ref={containerRef}
      data-conversation-pane=""
      hidden={!enabled}
      aria-label={side ? "Side pane" : "Main pane"}
    >
      <input aria-label="Composer" />
      <div className="cm-editor">
        <input aria-label="File editor" />
      </div>
      <ConversationFind
        key={sessionId}
        sessionId={sessionId}
        apiBase="http://api.test"
        scopeId={side ? `side:${sessionId}` : sessionId}
        containerRef={containerRef}
        contentRef={contentRef}
        onJump={jump}
        history={{}}
        side={side}
        enabled={enabled}
      />
      <div ref={contentRef}>
        <div data-context-kind="message" data-context-message-id="prompt">
          <p>Needle then needle</p>
        </div>
        <div data-context-kind="message" data-context-message-id="answer">
          <p>
            <strong>Final</strong> needle
          </p>
        </div>
        <div data-context-kind="message" data-context-message-id="commentary">
          <p>Commentary needle</p>
        </div>
        <details>
          <summary>Earlier message</summary>
          <div data-context-kind="message" data-context-message-id="older">
            <p>Historical needle</p>
          </div>
        </details>
      </div>
    </section>
  )
}

beforeEach(() => {
  clearThreadScopes()
  request.mockReset()
  jump.mockReset()
  highlights.clear()
  useSessionStore.setState(createInitialSessionState())
  useWorkspaceStore.setState({
    sessionId: undefined,
    tabs: [],
    presentationBySession: {
      "": { open: false, expanded: false, activeId: undefined },
    },
  })
  vi.stubGlobal("CSS", { highlights, escape: (value: string) => value })
  vi.stubGlobal("Highlight", class extends Set<Range> {})
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it.each([
  "metaKey",
  "ctrlKey",
])("opens from %s+F and restores focus on Escape", (modifier) => {
  render(<Fixture />)
  const composer = screen.getByRole("textbox", { name: "Composer" })
  composer.focus()
  fireEvent.keyDown(composer, { key: "f", [modifier]: true })
  const find = screen.getByRole("searchbox", { name: "Find in conversation" })
  expect(document.activeElement).toBe(find)
  fireEvent.keyDown(find, { key: "Escape" })
  expect(screen.queryByRole("search")).toBeNull()
  expect(document.activeElement).toBe(composer)
})

it("routes find to the active conversation across transcript clicks, tab switches, and expanded workspace", async () => {
  request.mockImplementation(async (_method, { sessionId }) => ({
    data: sessionId === "side" ? hits.slice(2) : hits.slice(0, 2),
  }))
  function Workbench({
    sideVisible,
    mainHidden = false,
  }: {
    sideVisible: boolean
    mainHidden?: boolean
  }) {
    return (
      <>
        <button type="button">Workbench control</button>
        <div className="workspace-header">
          <button
            type="button"
            role="tab"
            aria-controls="workspace-content-side"
          >
            Side chat tab
          </button>
          <button type="button">Expand workspace</button>
        </div>
        <div style={mainHidden ? { display: "none" } : undefined}>
          <Fixture />
        </div>
        <div
          id="workspace-content-side"
          className="workspace-frame"
          data-kind="chat"
        >
          <Fixture sessionId="side" side enabled={sideVisible} />
        </div>
      </>
    )
  }
  const { rerender } = render(<Workbench sideVisible />)
  const main = within(screen.getByRole("region", { name: "Main pane" }))
  const side = within(screen.getByRole("region", { name: "Side pane" }))

  // Clicking non-focusable transcript text leaves activeElement on body; find
  // and Escape must still target the side conversation the user interacted with.
  main.getByRole("textbox", { name: "Composer" }).focus()
  fireEvent.pointerDown(side.getByText("Historical needle"))
  document.body.focus()
  openFind()
  expect(main.queryByRole("searchbox")).toBeNull()
  const sideFind = side.getByRole("searchbox")
  expect(document.activeElement).toBe(sideFind)
  fireEvent.change(sideFind, { target: { value: "needle" } })
  await side.findByText("1 of 1")
  fireEvent.pointerDown(side.getByText("Historical needle"))
  document.body.focus()
  fireEvent.keyDown(document, { key: "Escape" })
  expect(side.queryByRole("searchbox")).toBeNull()

  // Activating the side chat tab keeps focus in the workspace header, yet
  // Cmd/Ctrl+F must open the active side chat's search box.
  const sideTab = screen.getByRole("tab", { name: "Side chat tab" })
  fireEvent.pointerDown(sideTab)
  sideTab.focus()
  openFind()
  const reopenedSideFind = side.getByRole("searchbox")
  expect(document.activeElement).toBe(reopenedSideFind)

  // Clicking a non-side workbench control returns find routing to main.
  screen.getByRole("button", { name: "Workbench control" }).focus()
  openFind()
  const mainFind = main.getByRole("searchbox")
  expect(document.activeElement).toBe(mainFind)
  fireEvent.change(mainFind, { target: { value: "needle" } })
  await main.findByText("1 of 2")
  expect(highlights.get("conversation-find")?.size).toBe(3)

  rerender(<Workbench sideVisible={false} />)
  expect(screen.getAllByRole("searchbox")).toEqual([mainFind])
  expect(highlights.get("conversation-find")?.size).toBe(2)
  rerender(<Workbench sideVisible />)
  expect(side.getByRole("searchbox")).toHaveProperty("value", "needle")
  expect(document.activeElement).toBe(mainFind)

  // When the workspace is expanded and hides the main pane via CSS display:none,
  // Cmd/Ctrl+F from workspace chrome must target the visible side conversation.
  fireEvent.click(side.getByRole("button", { name: "Close find" }))
  rerender(<Workbench sideVisible mainHidden />)
  screen.getByRole("button", { name: "Expand workspace" }).focus()
  openFind()
  expect(document.activeElement).toBe(side.getByRole("searchbox"))
})

it("loads every persisted occurrence page and navigates individual matches in both directions", async () => {
  request
    .mockResolvedValueOnce({ data: hits.slice(0, 2), nextCursor: "next" })
    .mockResolvedValueOnce({ data: hits.slice(2) })
  render(<Fixture />)
  openFind()
  const input = screen.getByRole("searchbox")
  fireEvent.change(input, { target: { value: "needle" } })
  await screen.findByText("1 of 3")
  expect(request).toHaveBeenLastCalledWith("session/searchOccurrences", {
    sessionId: "session",
    searchTerm: "needle",
    limit: 100,
    cursor: "next",
  })
  expect(highlights.get("conversation-find")?.size).toBe(3)
  expect(
    [...(highlights.get("conversation-find-current") ?? [])][0]?.toString(),
  ).toBe("Needle")
  fireEvent.keyDown(input, { key: "Enter" })
  expect(screen.getByText("2 of 3")).toBeDefined()
  expect(
    [...(highlights.get("conversation-find-current") ?? [])][0]?.toString(),
  ).toBe("needle")
  fireEvent.click(screen.getByRole("button", { name: "Next match" }))
  expect(screen.getByText("3 of 3")).toBeDefined()
  expect(
    document
      .querySelector("[data-find-current]")
      ?.getAttribute("data-context-message-id"),
  ).toBe("answer")
  fireEvent.keyDown(input, { key: "Enter" })
  expect(screen.getByText("1 of 3")).toBeDefined()
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true })
  expect(screen.getByText("3 of 3")).toBeDefined()
  expect(jump).toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "Close find" }))
  expect(highlights.size).toBe(0)
  expect(document.querySelector("[data-find-current]")).toBeNull()
})

it("ignores a response for an earlier query and restores find when returning to its session", async () => {
  let resolveOld:
    | ((value: ApiSearchSessionOccurrencesResponse) => void)
    | undefined
  request.mockImplementation(
    (_method: string, params: { searchTerm: string }) =>
      params.searchTerm === "old"
        ? new Promise<ApiSearchSessionOccurrencesResponse>((resolve) => {
            resolveOld = resolve
          })
        : Promise.resolve({ data: hits }),
  )
  const { rerender } = render(<Fixture />)
  openFind()
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "old" } })
  await waitFor(() => expect(resolveOld).toBeDefined())
  fireEvent.change(screen.getByRole("searchbox"), {
    target: { value: "needle" },
  })
  await screen.findByText("1 of 3")
  await act(async () => resolveOld?.({ data: [] }))
  expect(screen.getByText("1 of 3")).toBeDefined()
  rerender(<Fixture sessionId="other" />)
  expect(screen.queryByRole("search")).toBeNull()
  expect(highlights.size).toBe(0)
  jump.mockClear()
  rerender(<Fixture />)
  expect(screen.getByRole("searchbox")).toHaveProperty("value", "needle")
  expect(screen.getByText("1 of 3")).toBeDefined()
  expect(jump).not.toHaveBeenCalled()
  fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Escape" })
  openFind()
  expect(screen.getByRole("searchbox")).toHaveProperty("value", "needle")
  expect(screen.getByText("1 of 3")).toBeDefined()
  expect(jump).not.toHaveBeenCalled()
  fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Enter" })
  expect(screen.getByText("2 of 3")).toBeDefined()
  expect(jump).toHaveBeenCalledTimes(1)
})
