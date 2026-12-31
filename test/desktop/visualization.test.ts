import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { setImmediate } from "node:timers/promises"
import type { BrowserWindow } from "electron"
import { expect, it, vi } from "vitest"
import { registerVisualizations } from "../../src/desktop/visualization.ts"
import { visualizationHtmlBytes } from "../../src/protocol/visualization.ts"

const fixture = vi.hoisted(() => ({
  load: vi.fn(async () => {}),
  profile: {
    setPermissionCheckHandler: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(),
    setDisplayMediaRequestHandler: vi.fn(),
    on: vi.fn(),
    enableNetworkEmulation: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn() },
    clearData: vi.fn(async () => {}),
  },
}))

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events")
  return {
    session: { fromPartition: () => fixture.profile },
    WebContentsView: class {
      webContents = Object.assign(new EventEmitter(), {
        ipc: new EventEmitter(),
        mainFrame: {},
        isDestroyed: () => false,
        isFocused: () => false,
        setAudioMuted: vi.fn(),
        setIgnoreMenuShortcuts: vi.fn(),
        setWebRTCIPHandlingPolicy: vi.fn(),
        setWindowOpenHandler: vi.fn(),
        loadURL: fixture.load,
        send: vi.fn(),
        close: vi.fn(),
        debugger: Object.assign(new EventEmitter(), {
          attach: vi.fn(),
          sendCommand: vi.fn(async () => {}),
        }),
      })
      setVisible = vi.fn()
      getVisible = () => false
      setBackgroundColor = vi.fn()
    },
  }
})

type Sender = { sender: unknown; senderFrame: unknown }
type Mount = (sender: Sender, id: string, html: string) => Promise<void>
function setup() {
  const origin = "http://127.0.0.1:1234"
  const mainFrame = { url: `${origin}/` }
  const ipc = Object.assign(new EventEmitter(), {
    handle: vi.fn<(_: string, mount: Mount) => void>(),
  })
  const host = Object.assign(new EventEmitter(), {
    mainFrame,
    ipc,
    isDestroyed: () => false,
    send: vi.fn(),
    getZoomFactor: () => 1,
  })
  const contentView = { addChildView: vi.fn(), removeChildView: vi.fn() }
  const win = {
    webContents: host,
    isDestroyed: () => false,
    contentView,
    getContentBounds: () => ({ width: 1000, height: 800 }),
  }
  registerVisualizations(win as unknown as BrowserWindow, origin)
  const mount = ipc.handle.mock.calls[0]?.[1]
  if (!mount) throw Error("No mount handler")
  const sender = { sender: host, senderFrame: mainFrame }
  return { sender, host, mount, contentView }
}

it("rejects other frames, navigation to another origin and oversized UTF-8 before allocating a surface", () => {
  const { sender, host, mount, contentView } = setup()
  const id = randomUUID()
  expect(() =>
    mount({ ...sender, senderFrame: { ...host.mainFrame } }, id, "<p>test</p>"),
  ).toThrow(/untrusted/i)
  expect(() =>
    mount(sender, id, "演".repeat(Math.ceil(visualizationHtmlBytes / 3))),
  ).toThrow(/invalid/i)
  expect(() => mount(sender, "../file", "<p>test</p>")).toThrow(/invalid/i)
  host.mainFrame.url = "http://127.0.0.1:4567/"
  expect(() => mount(sender, id, "<p>test</p>")).toThrow(/untrusted/i)
  expect(contentView.addChildView).not.toHaveBeenCalled()
})

it("accepts edits only from the visible current surface and fails closed on oversized summaries", async () => {
  const { sender, host, mount, contentView } = setup()
  const id = randomUUID()
  await mount(sender, id, "<select></select>")
  const [surface] = contentView.addChildView.mock.calls[0] ?? []
  const wc = surface.webContents
  const frame = { senderFrame: wc.mainFrame }
  const snapshot = { revision: 2, privateContent: { field: "A" } }
  const restore = (state: unknown) =>
    host.ipc.emit("yakitori:visualization-restore", sender, id, state)
  restore(snapshot)
  restore({ ...snapshot, revision: 1 })
  expect(wc.send).toHaveBeenLastCalledWith("restore", snapshot)
  wc.ipc.emit("metric", frame, "ready")
  host.send.mockClear()
  const edit = {
    revision: 2,
    selection: true,
    content: { privateContent: { field: "B" }, modelContent: "B" },
  }
  wc.ipc.emit("metric", frame, "interaction", edit)
  surface.getVisible = () => true
  wc.ipc.emit("metric", { senderFrame: {} }, "interaction", edit)
  wc.ipc.emit("metric", frame, "interaction", { ...edit, revision: 1 })
  expect(host.send).not.toHaveBeenCalled()
  wc.ipc.emit("metric", frame, "interaction", {
    ...edit,
    id: "wrong",
    sessionId: "unknown",
  })
  expect(host.send).toHaveBeenCalledWith("yakitori:visualization-event", {
    id,
    kind: "interaction",
    ...edit,
  })
  wc.ipc.emit("metric", frame, "interaction", {
    ...edit,
    content: { ...edit.content, modelContent: "图".repeat(171) },
  })
  expect(host.send).toHaveBeenLastCalledWith("yakitori:visualization-event", {
    id,
    kind: "failed",
  })
  expect(contentView.removeChildView).toHaveBeenCalledWith(surface)
  host.emit("destroyed")
})

it("leaves plain canvases independent of Chart.js even when a script quotes its marker", async () => {
  const { sender, host, mount, contentView } = setup()
  const html = `<canvas></canvas><p data-chartjs></p>
  <script>const example = "<canvas data-chartjs>"</script>`
  await mount(sender, randomUUID(), html)
  const [surface] = contentView.addChildView.mock.calls[0] ?? []
  expect(surface.webContents.send).toHaveBeenCalledWith(
    "mount",
    html,
    undefined,
  )
  host.emit("destroyed")
})

it("a delayed shell load cannot start scripts or publish after the chat navigates", async () => {
  const { sender, host, mount, contentView } = setup()
  const pending = Promise.withResolvers<void>()
  fixture.load.mockReturnValueOnce(pending.promise)
  const id = randomUUID()
  const operation = mount(sender, id, "<p>test</p>")
  const [surface] = contentView.addChildView.mock.calls[0] ?? []
  try {
    expect(() => mount(sender, id, "<p>other</p>")).toThrow(/invalid/i)
    host.emit("did-start-navigation", {
      isMainFrame: true,
      isSameDocument: false,
    })
    expect(contentView.removeChildView).toHaveBeenCalledWith(surface)
    surface.webContents.ipc.emit(
      "metric",
      { senderFrame: surface.webContents.mainFrame },
      "ready",
    )
  } finally {
    pending.resolve()
    await operation
  }
  await setImmediate()
  expect(host.send).not.toHaveBeenCalled()
  expect(surface.webContents.send).not.toHaveBeenCalled()
  expect(surface.webContents.close).toHaveBeenCalledOnce()
})

it("accepts layout events only from the isolated shell, shutting it down on excessive height", async () => {
  const { sender, host, mount, contentView } = setup()
  const id = randomUUID()
  await mount(sender, id, "<p>test</p>")
  const [surface] = contentView.addChildView.mock.calls[0] ?? []
  const { mainFrame, ipc } = surface.webContents
  ipc.emit("metric", { senderFrame: {} }, "ready")
  ipc.emit("metric", { senderFrame: mainFrame }, "height", 100)
  expect(host.send).not.toHaveBeenCalled()
  ipc.emit("metric", { senderFrame: mainFrame }, "ready")
  ipc.emit("metric", { senderFrame: mainFrame }, "height", 100)
  ipc.emit("metric", { senderFrame: mainFrame }, "height", 1e9)
  ipc.emit("metric", { senderFrame: mainFrame }, "height", 20)
  await setImmediate()
  expect(surface.webContents.close).toHaveBeenCalledOnce()
  expect(host.send.mock.calls.map(([, event]) => event)).toEqual([
    { id, kind: "ready" },
    { id, kind: "height", value: 100 },
    { id, kind: "failed" },
  ])
})
