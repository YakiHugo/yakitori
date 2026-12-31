// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  type ScrollPosition,
  usePinnedScroll,
} from "../../src/gui/hooks/use-pinned-scroll.ts"
import {
  clearThreadScopes,
  readThreadScopeValue,
  removeThreadScope,
} from "../../src/gui/store/thread-scope-store.ts"

let scroll: ReturnType<typeof usePinnedScroll>
let resize: () => void
let frames: Map<number, FrameRequestCallback>
let nextFrame: number
function Fixture({
  sessionId = "one",
  historyRevision = 0,
  active = true,
  onPositionChange,
}: {
  sessionId?: string
  historyRevision?: number
  active?: boolean
  onPositionChange?: (position: ScrollPosition) => void
}) {
  scroll = usePinnedScroll(sessionId, historyRevision, {
    active,
    onPositionChange,
  })
  return (
    <div ref={scroll.viewportRef} onScroll={scroll.onScroll}>
      <div ref={scroll.contentRef} />
    </div>
  )
}
function frame(now: number) {
  act(() => {
    const callbacks = [...frames.values()]
    frames.clear()
    for (const callback of callbacks) callback(now)
  })
}
beforeEach(() => {
  clearThreadScopes()
  frames = new Map()
  nextFrame = 0
  vi.spyOn(performance, "now").mockReturnValue(0)
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback)
    return nextFrame
  })
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id))
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback
      }
      observe() {}
      disconnect() {}
    },
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
function geometry() {
  const viewport = scroll.viewportRef.current as HTMLDivElement
  let top = 0
  Object.defineProperties(viewport, {
    scrollTop: {
      get: () => top,
      set: (value: number) => {
        top = Math.max(
          0,
          Math.min(viewport.scrollHeight - viewport.clientHeight, value),
        )
      },
      configurable: true,
    },
    scrollHeight: { value: 1200, configurable: true },
    clientHeight: { value: 400, configurable: true },
  })
  act(() => resize())
  return viewport
}
it("restores each thread's scroll position without animating and keeps layout growth pinned", () => {
  const { rerender } = render(<Fixture />)
  const viewport = geometry()
  act(() => resize())
  expect(viewport.scrollTop).toBe(800)
  viewport.scrollTop = 300
  fireEvent.wheel(viewport, { deltaY: -20 })
  rerender(<Fixture sessionId="two" />)
  expect(viewport.scrollTop).toBe(800)
  expect(frames.size).toBe(0)
  rerender(<Fixture />)
  expect(viewport.scrollTop).toBe(300)
})
it("resets replaced history without letting the old cleanup restore its scroll cache", () => {
  const { rerender } = render(<Fixture />)
  const viewport = geometry()
  act(() => resize())
  const target = document.createElement("div")
  Object.defineProperty(target, "getBoundingClientRect", {
    value: () => ({ top: 400 - viewport.scrollTop }),
  })
  act(() => scroll.jumpToElement(target))
  frame(100)
  expect(frames.size).toBe(1)
  removeThreadScope("one")

  rerender(<Fixture historyRevision={1} />)

  expect(frames.size).toBe(0)
  expect(viewport.scrollTop).toBe(800)
  expect(scroll.atBottom).toBe(true)
  expect(
    readThreadScopeValue("one", "scroll.position", undefined),
  ).toBeUndefined()
  Object.defineProperty(viewport, "scrollHeight", { value: 1400 })
  act(() => resize())
  expect(viewport.scrollTop).toBe(1000)

  viewport.scrollTop = 300
  fireEvent.wheel(viewport, { deltaY: -20 })
  fireEvent.scroll(viewport)
  rerender(<Fixture sessionId="two" />)
  rerender(<Fixture historyRevision={1} />)
  expect(viewport.scrollTop).toBe(300)
})
it("scrolling up inside the bottom threshold stays detached", () => {
  render(<Fixture />)
  const viewport = geometry()
  act(() => resize())
  expect(viewport.scrollTop).toBe(800)
  // A trackpad scroll-up starts with small deltas that stay inside the 24px
  // bottom threshold; the scroll observer must not re-pin following, or the
  // next render snaps back to the bottom and the two fight every frame.
  fireEvent.wheel(viewport, { deltaY: -5 })
  viewport.scrollTop = 790
  fireEvent.scroll(viewport)
  expect(scroll.atBottom).toBe(true)
  Object.defineProperty(viewport, "scrollHeight", { value: 1400 })
  act(() => resize())
  expect(viewport.scrollTop).toBe(790)
})
it("does not resume following when layout changes during history reading", () => {
  render(<Fixture />)
  const viewport = geometry()
  fireEvent.wheel(viewport, { deltaY: -20 })
  viewport.scrollTop = 100
  fireEvent.scroll(viewport)
  act(() => resize())
  expect(viewport.scrollTop).toBe(100)
  expect(scroll.atBottom).toBe(false)
})
it.each([
  ["pointer", () => fireEvent.pointerDown(screen.getByRole("button"))],
  [
    "keyboard",
    () => fireEvent.keyDown(screen.getByRole("button"), { key: "Enter" }),
  ],
])("keeps a disclosure trigger stationary for %s activation", (_, activate) => {
  render(<Fixture />)
  const viewport = geometry()
  const trigger = document.createElement("button")
  trigger.setAttribute("aria-expanded", "false")
  trigger.setAttribute("aria-controls", "details")
  scroll.contentRef.current?.append(trigger)
  act(() => resize())

  activate()
  // Native scroll anchoring can emit a scroll event during the first few
  // pixels of growth, while the viewport is still inside the bottom threshold.
  Object.defineProperty(viewport, "scrollHeight", { value: 1210 })
  fireEvent.scroll(viewport)
  Object.defineProperty(viewport, "scrollHeight", { value: 1400 })
  act(() => resize())

  expect(viewport.scrollTop).toBe(800)
  expect(scroll.atBottom).toBe(false)
})

it("only scrolls for find matches outside the unobstructed viewport band", () => {
  render(<Fixture />)
  const viewport = geometry()
  viewport.style.setProperty("--conversation-dock-height", "100px")
  Object.defineProperty(viewport, "getBoundingClientRect", {
    value: () => ({ top: 0, bottom: 400, height: 400 }),
  })
  act(() => resize())
  expect(viewport.scrollTop).toBe(800)

  const match = (top: number, height = 20) =>
    ({
      getBoundingClientRect: () => ({ top, bottom: top + height, height }),
    }) as Range

  // Inside [80, 276] (below find bar and above dock): keep scroll and following intact.
  act(() => scroll.jumpToFindMatch(match(160)))
  expect(viewport.scrollTop).toBe(800)
  Object.defineProperty(viewport, "scrollHeight", { value: 1300 })
  act(() => resize())
  expect(viewport.scrollTop).toBe(900)

  // Behind the top floating find bar: scroll up to clear it.
  act(() => scroll.jumpToFindMatch(match(20)))
  expect(viewport.scrollTop).toBe(840)

  // Behind the bottom dock: scroll down so it clears the dock.
  viewport.scrollTop = 200
  fireEvent.scroll(viewport)
  act(() => scroll.jumpToFindMatch(match(310)))
  expect(viewport.scrollTop).toBe(430)
})
