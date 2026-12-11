import { expect, it } from "vitest"
import {
  BrowserControlError,
  type BrowserTarget,
} from "../../src/protocol/desktop-browser.ts"
import { BrowserControl } from "../../src/server/browser-control.ts"

const first = { sessionId: "session_first", turnId: "turn_first" }
const second = { sessionId: "session_second", turnId: "turn_second" }
const tab: BrowserTarget = {
  tabId: "tab_first",
  webContentsId: 1,
  instanceId: "browser_target_00000000-0000-4000-8000-000000000001",
}
const other = { ...tab, tabId: "tab_second", webContentsId: 2 }

it("dispatches operations on another tab while an owned tab is still settling", async () => {
  const load = Promise.withResolvers<void>()
  const control = new BrowserControl({
    async request(input) {
      if (input.action === "navigate") await load.promise
      return { loaded: true }
    },
    async finishTurn() {},
    async closeSession() {},
  })
  control.track(first, async () => {})
  control.track(second, async () => {})
  const pending = control.request(
    {
      action: "navigate",
      target: tab,
      fromUrl: "",
      url: "https://fixture.test/",
    },
    first,
  )
  await expect(
    control.request({ action: "observe", target: tab }, second),
  ).rejects.toMatchObject({ code: "browser_busy" })
  await expect(
    control.request({ action: "observe", target: other }, second),
  ).resolves.toEqual({ loaded: true })
  load.resolve()
  await pending
  await control.finishTurn(first)
  await expect(
    control.request({ action: "observe", target: tab }, second),
  ).resolves.toEqual({ loaded: true })
  await control.finishTurn(second)
})

it("keeps a timed-out mutation quarantined until the owning tab cleanup is confirmed", async () => {
  const cleanup = Promise.withResolvers<void>()
  const control = new BrowserControl({
    async request(input) {
      if (input.action === "navigate")
        throw new BrowserControlError("browser_timeout", "Unconfirmed load")
      return { ok: true }
    },
    async finishTurn(owner) {
      if (owner.sessionId === first.sessionId) await cleanup.promise
    },
    async closeSession() {},
  })
  control.track(first, async () => {})
  control.track(second, async () => {})
  await expect(
    control.request(
      {
        action: "navigate",
        target: tab,
        fromUrl: "",
        url: "https://fixture.test/",
      },
      first,
    ),
  ).rejects.toMatchObject({ code: "browser_timeout" })
  const finishing = control.finishTurn(first)
  await expect(
    control.request({ action: "observe", target: tab }, second),
  ).rejects.toMatchObject({ code: "browser_cleanup_pending" })
  await expect(
    control.request({ action: "observe", target: other }, second),
  ).resolves.toEqual({ ok: true })
  cleanup.resolve()
  await finishing
  await expect(
    control.request({ action: "observe", target: tab }, second),
  ).resolves.toEqual({ ok: true })
})

it("allows another turn to use a tab after a read completes and retains an active writer", async () => {
  const reading = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const control = new BrowserControl({
    async request(_input, owner) {
      if (owner === first) {
        entered.resolve()
        await reading.promise
      }
      return { ok: true }
    },
    async finishTurn() {},
    async closeSession() {},
  })
  control.track(first, async () => {})
  control.track(second, async () => {})
  const read = control.request({ action: "observe", target: tab }, first)
  await entered.promise
  const write = {
    action: "stop" as const,
    target: tab,
    fromUrl: "https://fixture.test/",
  }
  await expect(control.request(write, second)).rejects.toMatchObject({
    code: "browser_busy",
  })
  reading.resolve()
  await read
  await expect(control.request(write, second)).resolves.toEqual({ ok: true })
  await expect(control.takeOver(tab.tabId, first)).rejects.toMatchObject({
    code: "browser_target_changed",
  })
  await expect(
    control.request({ action: "observe", target: tab }, first),
  ).rejects.toMatchObject({ code: "browser_busy" })
  await control.finishTurn(first)
  await control.finishTurn(second)
})

it("keeps failed observer cleanup attached to the retiring turn", async () => {
  let rejectHandoff = true
  const finishSecond = Promise.withResolvers<void>()
  const closeHandoff = Promise.withResolvers<void>()
  const control = new BrowserControl({
    async request(_input, owner) {
      if (owner === second && rejectHandoff) {
        await closeHandoff.promise
        rejectHandoff = false
        throw new BrowserControlError(
          "browser_cleanup_pending",
          "Debugger did not detach",
        )
      }
      return { ok: true }
    },
    async finishTurn(owner) {
      if (owner === second) await finishSecond.promise
    },
    async closeSession() {},
  })
  control.track(first, async () => {})
  control.track(second, async () => {})
  const third = { sessionId: "third", turnId: "third" }
  control.track(third, async () => {})
  const read = { action: "observe" as const, target: tab }
  await control.request(read, first)
  const handoff = control.request(read, second)
  const finishing = control.finishTurn(second)
  closeHandoff.resolve()
  await expect(handoff).rejects.toMatchObject({
    code: "browser_cleanup_pending",
  })
  finishSecond.resolve()
  await finishing
  await expect(control.request(read, third)).rejects.toMatchObject({
    code: "browser_cleanup_pending",
  })
  await control.finishTurn(first)
  await expect(control.request(read, third)).resolves.toEqual({ ok: true })
  await control.finishTurn(third)
})

it("interrupts the idle tab observer and waits for debugger cleanup on takeover", async () => {
  const interrupted = Promise.withResolvers<void>()
  const detach = Promise.withResolvers<void>()
  const control = new BrowserControl({
    async request() {
      return {}
    },
    async finishTurn() {
      await detach.promise
    },
    async closeSession() {},
  })
  control.track(first, async () => interrupted.resolve())
  control.track(second, async () => {})
  await control.request({ action: "observe", target: tab }, first)
  const takeover = control.takeOver(tab.tabId, first)
  await interrupted.promise
  const write = {
    action: "stop" as const,
    target: tab,
    fromUrl: "https://fixture.test/",
  }
  await expect(control.request(write, first)).rejects.toMatchObject({
    code: "browser_cancelled",
  })
  await expect(control.request(write, second)).rejects.toMatchObject({
    code: "browser_busy",
  })
  const finishing = control.finishTurn(first)
  detach.resolve()
  await Promise.all([takeover, finishing])
  await expect(control.request(write, first)).rejects.toMatchObject({
    code: "browser_cancelled",
  })
})
