// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { useState } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { SidebarFrame } from "../../src/gui/components/sidebar-frame.tsx"
import {
  chooseNewEngine,
  initializeEngineSessions,
  useEngineStore,
} from "../../src/gui/store/engine-store.ts"
import {
  useSessionStore,
  useSidebarStore,
} from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import { useWorkspaceStore } from "../../src/gui/store/workspace-store.ts"

vi.mock("../../src/gui/components/sidebar.tsx", () => ({
  Sidebar: () => <nav aria-label="Sessions">Session list</nav>,
}))
vi.mock("../../src/gui/components/session-search.tsx", () => ({
  SessionSearch: () => <div>Session search</div>,
}))
vi.mock("../../src/gui/lib/rpc-client.ts", async (original) => ({
  ...(await original<typeof import("../../src/gui/lib/rpc-client.ts")>()),
  getAppRpcClient: () => ({
    subscribeToEngineSummaries: () => () => {},
    subscribeToEngineSessionChanges: () => () => {},
    request: async (method: string) => {
      if (method === "engine/list")
        return {
          engines: [
            {
              id: "external",
              label: "External engine",
              available: true,
              kind: "acp",
            },
          ],
        }
      if (method === "engineSession/list") return { sessions: [] }
      throw new Error(`Unexpected request: ${method}`)
    },
  }),
}))

function Frame() {
  const [open, setOpen] = useState(true)
  return <SidebarFrame open={open} setOpen={setOpen} />
}

beforeEach(() => {
  localStorage.clear()
  useSidebarStore.getState().setActivityView(false)
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 1400,
  })
  useWorkspaceStore.getState().setOpen(false)
  useWorkspaceStore.getState().setExpanded(false)
})
afterEach(() => {
  cleanup()
  localStorage.clear()
})

function resizeViewport(width: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: width,
  })
  fireEvent.resize(window)
}

function expectWidth(width: number, maximum: number) {
  const divider = screen.getByRole("separator", { name: "Sidebar width" })
  expect(divider.getAttribute("aria-valuemin")).toBe("240")
  expect(divider.getAttribute("aria-valuemax")).toBe(String(maximum))
  expect(divider.getAttribute("aria-valuenow")).toBe(String(width))
  expect(
    screen
      .getByRole("complementary", { name: "Sidebar" })
      .style.getPropertyValue("--sidebar-width"),
  ).toBe(`${width}px`)
  expect(
    document.documentElement.style.getPropertyValue("--sidebar-width"),
  ).toBe(`${width}px`)
}

it("starts at 275 pixels with accessible 240–520 pixel resize bounds", () => {
  render(<Frame />)
  expectWidth(275, 520)
  expect(localStorage.getItem("yakitori.sidebarWidth")).toBe("275")
})

it("temporarily fits the viewport without replacing the preferred width and restores it when space returns", () => {
  localStorage.setItem("yakitori.sidebarWidth", "500")
  useWorkspaceStore.getState().setOpen(true)
  render(<Frame />)
  expectWidth(500, 520)

  resizeViewport(1100)
  expectWidth(252, 252)
  expect(localStorage.getItem("yakitori.sidebarWidth")).toBe("500")

  resizeViewport(1400)
  expectWidth(500, 520)
})

it("reserves room when the split workspace opens and restores the preferred width when it expands or closes", () => {
  localStorage.setItem("yakitori.sidebarWidth", "500")
  resizeViewport(1100)
  render(<Frame />)
  expectWidth(500, 520)

  act(() => useWorkspaceStore.getState().setOpen(true))
  expectWidth(252, 252)
  act(() => useWorkspaceStore.getState().setExpanded(true))
  expectWidth(500, 520)
  act(() => useWorkspaceStore.getState().setExpanded(false))
  expectWidth(252, 252)
  act(() => useWorkspaceStore.getState().setOpen(false))
  expectWidth(500, 520)
  expect(localStorage.getItem("yakitori.sidebarWidth")).toBe("500")
})

it("reserves the minimum chat width beside docked panels and releases the budget for drawers", () => {
  localStorage.setItem("yakitori.sidebarWidth", "500")
  useWorkspaceStore.getState().setOpen(true)
  resizeViewport(1088)
  render(<Frame />)
  expectWidth(240, 240)

  resizeViewport(1087)
  expectWidth(500, 520)
  resizeViewport(1000)
  expectWidth(500, 520)
  resizeViewport(750)
  expectWidth(500, 520)
  resizeViewport(470)
  expectWidth(422, 422)
  expect(localStorage.getItem("yakitori.sidebarWidth")).toBe("500")
})

it("adjusts the divider with arrow keys, stops at the minimum, and resets to 275 on double click", () => {
  render(<Frame />)
  const divider = screen.getByRole("separator", { name: "Sidebar width" })
  fireEvent.keyDown(divider, { key: "ArrowLeft" })
  expectWidth(259, 520)
  fireEvent.keyDown(divider, { key: "ArrowLeft" })
  fireEvent.keyDown(divider, { key: "ArrowLeft" })
  expectWidth(240, 520)
  fireEvent.keyDown(divider, { key: "ArrowLeft" })
  expectWidth(240, 520)
  fireEvent.keyDown(divider, { key: "ArrowRight" })
  expectWidth(256, 520)
  fireEvent.doubleClick(divider)
  expectWidth(275, 520)
  expect(localStorage.getItem("yakitori.sidebarWidth")).toBe("275")
})

it("limits keyboard resizing to the space available beside the split workspace", () => {
  localStorage.setItem("yakitori.sidebarWidth", "320")
  useWorkspaceStore.getState().setOpen(true)
  resizeViewport(1100)
  render(<Frame />)
  const divider = screen.getByRole("separator", { name: "Sidebar width" })
  fireEvent.keyDown(divider, { key: "ArrowRight" })
  expectWidth(252, 252)
  fireEvent.keyDown(divider, { key: "ArrowRight" })
  expectWidth(252, 252)
  expect(localStorage.getItem("yakitori.sidebarWidth")).toBe("252")
})

it("resets the preferred width to 275 while constrained and reveals that default when space returns", () => {
  localStorage.setItem("yakitori.sidebarWidth", "500")
  useWorkspaceStore.getState().setOpen(true)
  resizeViewport(1088)
  render(<Frame />)
  expectWidth(240, 240)

  fireEvent.doubleClick(
    screen.getByRole("separator", { name: "Sidebar width" }),
  )
  expectWidth(240, 240)
  expect(localStorage.getItem("yakitori.sidebarWidth")).toBe("275")
  resizeViewport(1400)
  expectWidth(275, 520)
})

it("resizes relative to the sidebar edge and saves the clamped width on release", () => {
  render(<Frame />)
  const divider = screen.getByRole("separator", { name: "Sidebar width" })
  const captured = new Set<number>()
  vi.spyOn(
    screen.getByRole("complementary", { name: "Sidebar" }),
    "getBoundingClientRect",
  ).mockReturnValue(new DOMRect(48, 40, 275, 860))
  // Happy DOM has no pointer capture; retain the browser's capture semantics
  // while exercising SidebarFrame's actual pointer handlers.
  Object.defineProperties(divider, {
    setPointerCapture: { value: (id: number) => captured.add(id) },
    hasPointerCapture: { value: (id: number) => captured.has(id) },
    releasePointerCapture: { value: (id: number) => captured.delete(id) },
  })
  fireEvent.pointerDown(divider, { button: 0, pointerId: 1 })
  fireEvent.pointerMove(divider, { pointerId: 1, clientX: 400 })
  expectWidth(352, 520)
  fireEvent.pointerMove(divider, { pointerId: 1, clientX: 180 })
  expectWidth(240, 520)
  fireEvent.pointerMove(divider, { pointerId: 1, clientX: 800 })
  expectWidth(520, 520)
  expect(localStorage.getItem("yakitori.sidebarWidth")).toBe("275")
  fireEvent.pointerUp(divider, { pointerId: 1 })
  expect(localStorage.getItem("yakitori.sidebarWidth")).toBe("520")
})

it("keeps the selected external engine when the new-session shortcut clears native selection", async () => {
  useSessionStore.setState(createInitialSessionState())
  await initializeEngineSessions()
  chooseNewEngine("external")
  render(<Frame />)
  fireEvent.keyDown(window, { key: "n", metaKey: true })
  expect(useEngineStore.getState().engineId).toBe("external")
  expect(useEngineStore.getState().sessionId).toBeUndefined()
  expect(useSessionStore.getState().selection.sessionId).toBeUndefined()
})

it("toggles Activity View with Option+Cmd+U and opens a collapsed sidebar into it", () => {
  render(<Frame />)
  expect(useSidebarStore.getState().activityView).toBe(false)

  fireEvent.keyDown(window, {
    key: "¨",
    code: "KeyU",
    metaKey: true,
    altKey: true,
  })
  expect(useSidebarStore.getState().activityView).toBe(true)

  fireEvent.keyDown(window, {
    key: "u",
    code: "KeyU",
    metaKey: true,
    altKey: true,
  })
  expect(useSidebarStore.getState().activityView).toBe(false)

  // Close sidebar via Cmd+B, then Option+Cmd+U reopens it in Activity View.
  fireEvent.keyDown(window, { key: "b", metaKey: true })
  expect(
    screen
      .getByRole("complementary", { name: "Sidebar" })
      .getAttribute("data-open"),
  ).toBe("false")

  fireEvent.keyDown(window, {
    key: "u",
    code: "KeyU",
    metaKey: true,
    altKey: true,
  })
  expect(
    screen
      .getByRole("complementary", { name: "Sidebar" })
      .getAttribute("data-open"),
  ).toBe("true")
  expect(useSidebarStore.getState().activityView).toBe(true)
})
