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
import { setTestRendererState } from "../support/renderer-state-fixture.ts"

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
    sessionsByProject: {
      "sidebar:section:pinned": { sessions: [] },
      "sidebar:section:section_work": {
        sessions: ["a", "b"].map((id) => ({
          id: `session_${id}`,
          rolloutId: `rollout_${id}`,
          conversationId: `conversation_${id}`,
          seq: 1,
          title: `Task ${id}`,
          sectionId: "section_work",
          createdAt: "2026-09-13T00:00:00Z",
          updatedAt: "2026-09-13T00:00:00Z",
        })),
      },
    },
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
