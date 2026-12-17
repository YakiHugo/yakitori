import { EventEmitter } from "node:events"
import type { BrowserWindow } from "electron"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  DOCK_BOUNCE_DELAY_MS,
  formatDockBadge,
  registerDockAttention,
} from "../../src/desktop/dock-attention.ts"

const dock = vi.hoisted(() => ({
  setBadge: vi.fn<(text: string) => void>(),
  bounce: vi.fn<(type?: "critical" | "informational") => number>(),
  cancelBounce: vi.fn<(id: number) => void>(),
}))

vi.mock("electron", () => ({
  app: { dock },
}))

function createWindowFixture(focused = false) {
  let isFocused = focused
  let destroyed = false
  const mainFrame = { id: "main-frame" }
  const ipc = new EventEmitter()
  const emitter = new EventEmitter()
  const window = Object.assign(emitter, {
    webContents: { ipc, mainFrame },
    isFocused: () => isFocused,
    isDestroyed: () => destroyed,
  }) as unknown as BrowserWindow

  return {
    window,
    mainFrame,
    send(payload: unknown, senderFrame: unknown = mainFrame) {
      ipc.emit("yakitori:dock-attention", { senderFrame }, payload)
    },
    focus() {
      isFocused = true
      emitter.emit("focus")
    },
    blur() {
      isFocused = false
      emitter.emit("blur")
    },
    close() {
      destroyed = true
      emitter.emit("closed")
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date("2026-12-17T08:00:00Z"))
  vi.clearAllMocks()
  let nextBounceId = 1
  dock.bounce.mockImplementation(() => nextBounceId++)
})

afterEach(() => {
  vi.useRealTimers()
})

describe("dock attention controller", () => {
  it("formats badge counts, skips redundant updates, and clears on close", () => {
    expect(formatDockBadge(0)).toBe("")
    expect(formatDockBadge(3)).toBe("3")
    expect(formatDockBadge(99)).toBe("99")
    expect(formatDockBadge(100)).toBe("99+")

    const fixture = createWindowFixture(true)
    registerDockAttention(fixture.window)

    fixture.send({ badgeCount: 2, waitingSessionIds: [] })
    fixture.send({ badgeCount: 2, waitingSessionIds: [] })
    fixture.send({ badgeCount: 105, waitingSessionIds: [] })
    fixture.send({ badgeCount: 0, waitingSessionIds: [] })
    fixture.send({ badgeCount: 4, waitingSessionIds: [] })
    fixture.close()

    expect(dock.setBadge.mock.calls).toEqual([
      [`2`],
      [`99+`],
      [``],
      [`4`],
      [``],
    ])
  })

  it("bounces critically only after a waiting session remains unhandled for 30 minutes while unfocused", () => {
    const fixture = createWindowFixture(false)
    registerDockAttention(fixture.window)

    fixture.send({ badgeCount: 1, waitingSessionIds: ["session_a"] })

    vi.advanceTimersByTime(DOCK_BOUNCE_DELAY_MS - 1)
    expect(dock.bounce).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(dock.bounce).toHaveBeenCalledExactlyOnceWith("critical")

    // Focusing the window cancels the active bounce.
    fixture.focus()
    expect(dock.cancelBounce).toHaveBeenCalledExactlyOnceWith(1)
  })

  it("starts the 30-minute timer on blur and reschedules to the next waiting session when the earliest resolves", () => {
    const fixture = createWindowFixture(true)
    registerDockAttention(fixture.window)

    // Waiting starts while focused: never bounces until unfocused for 30 min.
    fixture.send({ badgeCount: 1, waitingSessionIds: ["session_a"] })
    vi.advanceTimersByTime(DOCK_BOUNCE_DELAY_MS * 2)
    expect(dock.bounce).not.toHaveBeenCalled()

    // Window loses focus -> timer begins now.
    fixture.blur()
    vi.advanceTimersByTime(20 * 60 * 1000)

    // Second session begins waiting 20 min later.
    fixture.send({
      badgeCount: 2,
      waitingSessionIds: ["session_a", "session_b"],
    })
    vi.advanceTimersByTime(5 * 60 * 1000)
    expect(dock.bounce).not.toHaveBeenCalled()

    // Earliest session resolves at 25 min; remaining session has waited 5 min.
    fixture.send({ badgeCount: 1, waitingSessionIds: ["session_b"] })
    vi.advanceTimersByTime(24 * 60 * 1000 + 59 * 1000)
    expect(dock.bounce).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1000)
    expect(dock.bounce).toHaveBeenCalledExactlyOnceWith("critical")

    // Resolving all waiting sessions cancels the active bounce even while unfocused.
    fixture.send({ badgeCount: 0, waitingSessionIds: [] })
    expect(dock.cancelBounce).toHaveBeenCalledExactlyOnceWith(1)
  })

  it("ignores untrusted frames and malformed updates", () => {
    const fixture = createWindowFixture(false)
    registerDockAttention(fixture.window)

    fixture.send({ badgeCount: 3, waitingSessionIds: ["s1"] }, { id: "other" })
    fixture.send({ badgeCount: -1, waitingSessionIds: ["s1"] })
    fixture.send({ badgeCount: 1.5, waitingSessionIds: ["s1"] })
    fixture.send({ badgeCount: 1, waitingSessionIds: [""] })
    fixture.send(null)

    vi.advanceTimersByTime(DOCK_BOUNCE_DELAY_MS * 2)
    expect(dock.setBadge).not.toHaveBeenCalled()
    expect(dock.bounce).not.toHaveBeenCalled()
  })
})
