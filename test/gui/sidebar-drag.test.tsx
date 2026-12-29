// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { App } from "../../src/gui/app.tsx"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import {
  setTestRendererState,
  sidebarFixture,
} from "../support/renderer-state-fixture.ts"

const move = vi.fn().mockResolvedValue(true)
const select = vi.fn().mockResolvedValue(undefined)
beforeEach(() => {
  window.localStorage.clear()
  move.mockClear()
  select.mockClear()
  setTestRendererState({
    ...createInitialSessionState(),
    changeSidebar: move,
    selectSession: select,
    sidebar: { sections: [{ id: "section_work", name: "Work" }], entries: {} },
    ...sidebarFixture({
      "sidebar:section:pinned": { sessions: [] },
      "sidebar:section:section_work": {
        nextCursor: "more-work",
        sessions: ["a", "b"].map((id, index) => ({
          id: `session_${id}`,
          rolloutId: `rollout_${id}`,
          conversationId: `conversation_${id}`,
          seq: 1,
          title: `Task ${id}`,
          sectionId: "section_work",
          sectionPosition: index + 1,
          createdAt: "2026-09-13T00:00:00Z",
          updatedAt: "2026-09-13T00:00:00Z",
        })),
      },
    }),
  })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it("commits one move on release and suppresses the click after a drag", async () => {
  render(<App />)
  const source = screen.getByRole("button", { name: "Task b" })
  const target = screen.getByRole("button", { name: "Task a" })
  vi.spyOn(document, "elementFromPoint").mockReturnValue(target)
  vi.spyOn(
    target.parentElement?.parentElement as HTMLElement,
    "getBoundingClientRect",
  ).mockReturnValue(new DOMRect(0, 40, 250, 32))
  fireEvent.pointerDown(source, {
    button: 0,
    pointerId: 1,
    pointerType: "mouse",
    clientX: 40,
    clientY: 80,
  })
  fireEvent.pointerMove(window, {
    buttons: 1,
    pointerId: 1,
    clientX: 40,
    clientY: 40,
  })
  await waitFor(() =>
    expect(document.querySelector(".sidebar-drag-ghost")).not.toBeNull(),
  )
  expect(move).not.toHaveBeenCalled()
  fireEvent.pointerUp(window, { pointerId: 1, clientX: 40, clientY: 40 })
  fireEvent.click(source)
  expect(move).toHaveBeenCalledExactlyOnceWith({
    type: "move-session",
    sessionId: "session_b",
    sectionId: "section_work",
    beforeSessionId: "session_a",
  })
  expect(select).not.toHaveBeenCalled()
  expect(document.querySelector(".sidebar-drag-ghost")).toBeNull()
})

it("never reverses a drop after a row at a page boundary or guesses the end of the section", () => {
  render(<App />)
  const first = screen.getByRole("button", { name: "Task a" })
  const last = screen.getByRole("button", { name: "Task b" })
  const hit = vi.spyOn(document, "elementFromPoint")
  function drop(source: HTMLElement, target: HTMLElement) {
    hit.mockReturnValue(target)
    const row = target.closest<HTMLElement>("[data-sidebar-drop]")
    if (!row) throw new Error("Missing drop target")
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 40, 250, 32),
    )
    vi.spyOn(row, "offsetHeight", "get").mockReturnValue(32)
    const pointer = { pointerId: 1, clientX: 40, clientY: 64 }
    fireEvent.pointerDown(source, {
      ...pointer,
      pointerType: "mouse",
      button: 0,
      clientY: 32,
    })
    fireEvent.pointerMove(window, { ...pointer, buttons: 1 })
    fireEvent.pointerUp(window, pointer)
  }

  drop(last, first) // Already directly after the target.
  drop(first, last) // The next row is on the unloaded page.
  expect(move).not.toHaveBeenCalled()

  drop(first, screen.getByRole("button", { name: "Work" }))
  expect(move).toHaveBeenCalledExactlyOnceWith({
    type: "move-session",
    sessionId: "session_a",
    sectionId: "section_work",
  })
})

it.each([
  false,
  true,
])("cancels a %s active drag after a release outside the window", async (activate) => {
  render(<App />)
  const source = screen.getByRole("button", { name: "Task b" })
  const target = screen.getByRole("button", { name: "Task a" })
  vi.spyOn(document, "elementFromPoint").mockReturnValue(target)
  fireEvent.pointerDown(source, {
    button: 0,
    buttons: 1,
    pointerId: 1,
    pointerType: "mouse",
    clientX: 40,
    clientY: 80,
  })
  if (activate) {
    fireEvent.pointerMove(window, {
      buttons: 1,
      pointerId: 1,
      clientX: 40,
      clientY: 40,
    })
    await waitFor(() =>
      expect(document.querySelector(".sidebar-drag-ghost")).not.toBeNull(),
    )
  }
  // A release outside the window need not deliver pointerup or blur here.
  fireEvent.pointerMove(window, {
    buttons: 0,
    pointerId: 1,
    clientX: 60,
    clientY: 40,
  })
  expect(document.querySelector(".sidebar-drag-ghost")).toBeNull()
  expect(source.hasAttribute("data-dragging")).toBe(false)
  expect(
    document.documentElement.classList.contains("sidebar-is-dragging"),
  ).toBe(false)
  fireEvent.pointerUp(window, { pointerId: 1, clientX: 60, clientY: 40 })
  expect(move).not.toHaveBeenCalled()
})
