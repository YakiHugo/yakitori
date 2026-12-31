// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { EditableSessionHeadingTitle } from "../../src/gui/components/inline-title-input.tsx"
import { SessionItems } from "../../src/gui/components/sidebar-sessions.tsx"
import { SidebarDialog } from "../../src/gui/components/sidebar-surfaces.tsx"
import {
  useSessionStore,
  useSidebarStore,
  useUiOverlayStore,
} from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import { sessionListKey } from "../../src/gui/store/sidebar-store.ts"
import { sidebarFixture } from "../support/renderer-state-fixture.ts"

beforeEach(() => useSessionStore.setState(createInitialSessionState()))
afterEach(cleanup)

it("renames a sidebar session in place and keeps a reopened draft when an earlier save finishes", async () => {
  let finish: ((done: boolean) => void) | undefined
  const changeSidebar = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve
      }),
  )
  useSidebarStore.setState({
    changeSidebar,
    ...sidebarFixture({
      [sessionListKey(undefined)]: {
        sessions: [
          {
            id: "session_a",
            rolloutId: "rollout_a",
            conversationId: "session_a",
            seq: 1,
            title: "Original",
            createdAt: "2026-09-20T00:00:00Z",
            updatedAt: "2026-09-20T00:00:00Z",
          },
        ],
      },
    }),
  })
  render(<SessionItems />)
  fireEvent.contextMenu(screen.getByRole("button", { name: "Original" }))
  fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }))

  expect(screen.queryByRole("dialog")).toBeNull()
  const firstInput = screen.getByRole("textbox", {
    name: "Rename conversation",
  }) as HTMLInputElement
  expect(document.activeElement).toBe(firstInput)
  expect(firstInput.value).toBe("Original")

  fireEvent.change(firstInput, { target: { value: "First title" } })
  fireEvent.keyDown(firstInput, { key: "Enter" })
  expect(changeSidebar).toHaveBeenCalledExactlyOnceWith({
    type: "session",
    sessionId: "session_a",
    title: "First title",
  })
  // Shows the pending title immediately while the save is still in flight.
  const rowButton = screen.getByRole("button", { name: "First title" })

  fireEvent.doubleClick(rowButton)
  const reopenedInput = screen.getByRole("textbox", {
    name: "Rename conversation",
  }) as HTMLInputElement
  fireEvent.change(reopenedInput, { target: { value: "New draft" } })

  await act(async () => finish?.(true))
  expect(
    (
      screen.getByRole("textbox", {
        name: "Rename conversation",
      }) as HTMLInputElement
    ).value,
  ).toBe("New draft")
})

it("handles IME composition, Escape guards, empty blur, and /rename in the session heading", () => {
  const onRename = vi.fn(() => Promise.resolve(true))
  render(
    <EditableSessionHeadingTitle
      title="Current title"
      fallbackTitle="Untitled session"
      onRename={onRename}
    />,
  )

  // Double-clicking the heading enters inline rename without a modal dialog.
  fireEvent.doubleClick(screen.getByRole("heading", { name: "Current title" }))
  expect(screen.queryByRole("dialog")).toBeNull()
  const input = screen.getByRole("textbox", {
    name: "Rename conversation",
  }) as HTMLInputElement
  expect(document.activeElement).toBe(input)

  // Composing Enter and modified/repeated/composing Escape must not close.
  fireEvent.change(input, { target: { value: "Draft" } })
  fireEvent.keyDown(input, { key: "Enter", isComposing: true })
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
  for (const detail of [
    { isComposing: true },
    { keyCode: 229 },
    { repeat: true },
    { shiftKey: true },
  ]) {
    fireEvent.keyDown(input, { key: "Escape", ...detail })
    expect(
      screen.getByRole("textbox", { name: "Rename conversation" }),
    ).toBeDefined()
  }
  expect(onRename).not.toHaveBeenCalled()

  // Unmodified Escape cancels without saving.
  fireEvent.keyDown(input, { key: "Escape" })
  expect(screen.queryByRole("textbox")).toBeNull()
  expect(onRename).not.toHaveBeenCalled()

  // Store-triggered /rename opens the same inline input; blank blur cancels.
  act(() => useUiOverlayStore.getState().startSessionRename())
  const reopened = screen.getByRole("textbox", {
    name: "Rename conversation",
  }) as HTMLInputElement
  fireEvent.change(reopened, { target: { value: "   " } })
  fireEvent.blur(reopened)
  expect(screen.queryByRole("textbox")).toBeNull()
  expect(onRename).not.toHaveBeenCalled()

  // Blur with a changed title commits once.
  act(() => useUiOverlayStore.getState().startSessionRename())
  const finalInput = screen.getByRole("textbox", {
    name: "Rename conversation",
  }) as HTMLInputElement
  fireEvent.change(finalInput, { target: { value: "  Renamed title  " } })
  fireEvent.blur(finalInput)
  expect(onRename).toHaveBeenCalledExactlyOnceWith("Renamed title")
})

it("dismisses a dialog only for a fresh unmodified non-composing Escape", () => {
  const close = vi.fn()
  render(
    <SidebarDialog title="Rename" onClose={close} dismissImmediately>
      <input aria-label="Title" />
    </SidebarDialog>,
  )
  const input = screen.getByRole("textbox", { name: "Title" })
  for (const detail of [
    { isComposing: true },
    { keyCode: 229 },
    { repeat: true },
    { shiftKey: true },
  ]) {
    fireEvent.keyDown(input, { key: "Escape", ...detail })
    expect(close).not.toHaveBeenCalled()
  }
  fireEvent.keyDown(input, { key: "Escape" })
  expect(close).toHaveBeenCalledOnce()
})
