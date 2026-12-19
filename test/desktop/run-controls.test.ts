import { afterEach, expect, it, vi } from "vitest"
import {
  checkQuit,
  createPowerControl,
  quitGesture,
} from "../../src/desktop/run-controls.ts"
import type { DesktopActivity } from "../../src/protocol/desktop-activity.ts"

const start = vi.fn(() => 0)
const stop = vi.fn()
const prompt = vi.fn()
vi.mock("electron", () => ({
  app: {},
  dialog: { showMessageBox: (options: unknown) => prompt(options) },
  powerSaveBlocker: {
    start: (...args: []) => start(...args),
    stop: (id: number) => stop(id),
  },
}))

const running = {
  sessionId: "one",
  turnId: "first",
  external: false,
  waiting: false,
}
const waiting = { ...running, sessionId: "two", external: true, waiting: true }
const initial: DesktopActivity = {
  type: "desktop_activity",
  tasks: [running, waiting],
  keepAwake: true,
  confirmQuit: "active",
  quitShortcut: "single",
  developerTools: false,
}
const key = {
  key: "q",
  code: "KeyQ",
  type: "keyDown",
  meta: true,
  isAutoRepeat: false,
  alt: false,
  control: false,
  shift: false,
  isComposing: false,
  location: 0,
  modifiers: ["meta"],
}

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

it("holds one idle sleep assertion across overlapping tasks, releases on waits, opt-out and disconnect", () => {
  const notify = vi.fn()
  const power = createPowerControl(notify)
  power.update(initial)
  power.update({ ...initial, tasks: [running, { ...waiting, waiting: false }] })
  power.update({ ...initial, tasks: [running] })
  expect(start).toHaveBeenCalledExactlyOnceWith("prevent-app-suspension")
  expect(stop).not.toHaveBeenCalled()
  power.update({ ...initial, tasks: [waiting] })
  expect(stop).toHaveBeenCalledWith(0)
  power.update(initial)
  power.update({ ...initial, keepAwake: false })
  power.update(initial)
  power.update()
  expect(notify.mock.calls.flat()).toEqual([
    "awake",
    "idle",
    "awake",
    "idle",
    "awake",
    "idle",
  ])
})

it("only a deliberate second press can quit, including after blur and missed key-up", () => {
  vi.useFakeTimers()
  const quit = vi.fn()
  const gesture = quitGesture(() => "double", vi.fn(), quit)
  const event = { preventDefault: vi.fn() }
  gesture.input(event, key)
  expect(event.preventDefault).toHaveBeenCalled()
  gesture.input(event, { ...key, isAutoRepeat: true })
  vi.advanceTimersByTime(501)
  gesture.input(event, key)
  gesture.reset()
  gesture.input(event, key)
  expect(quit).not.toHaveBeenCalled()
  gesture.input(event, key)
  expect(quit).toHaveBeenCalledOnce()
})

it("requires repeat evidence to authorize a hold, and waits for release", () => {
  vi.useFakeTimers()
  const quit = vi.fn()
  const gesture = quitGesture(() => "hold", vi.fn(), quit)
  const event = { preventDefault: vi.fn() }
  gesture.input(event, key)
  vi.advanceTimersByTime(2000)
  gesture.input(event, key)
  vi.advanceTimersByTime(1200)
  gesture.input(event, { ...key, isAutoRepeat: true })
  expect(quit).not.toHaveBeenCalled()
  gesture.input(event, { ...key, type: "keyUp" })
  vi.runAllTimers()
  expect(quit).toHaveBeenCalledOnce()
})

it("rechecks new turns during confirmation and defaults to cancelling", async () => {
  const next = { ...initial, tasks: [{ ...running, turnId: "new" }] }
  const request = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, activity: initial })
    .mockResolvedValue({ ok: true, activity: next })
  prompt
    .mockResolvedValueOnce({ response: 1 })
    .mockResolvedValueOnce({ response: 0 })
  expect(await checkQuit({ request }, false, vi.fn())).toBe("cancel")
  expect(prompt).toHaveBeenCalledTimes(2)
  expect(prompt).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({
      defaultId: 0,
      cancelId: 0,
      detail: expect.stringContaining("External engines"),
    }),
  )
  prompt.mockResolvedValueOnce({ response: 1 })
  expect(await checkQuit({ request }, false, vi.fn())).toEqual(next)
})

it("distinguishes idle, always ask, never ask, and external-only work", async () => {
  const request = vi.fn()
  for (const [confirmQuit, tasks, expectedPrompts] of [
    ["active", [], 0],
    ["never", [running], 0],
    ["always", [], 1],
    ["active", [waiting], 1],
  ] as const) {
    prompt.mockClear().mockResolvedValue({ response: 1 })
    request.mockResolvedValue({
      ok: true,
      activity: { ...initial, tasks, confirmQuit },
    })
    expect(await checkQuit({ request }, true, vi.fn())).toBe("drain")
    expect(prompt).toHaveBeenCalledTimes(expectedPrompts)
  }
})
