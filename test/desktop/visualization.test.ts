import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { setImmediate } from "node:timers/promises"
import type { BrowserWindow, WebPreferences } from "electron"
import { expect, it, vi } from "vitest"
import { registerVisualizations } from "../../src/desktop/visualization.ts"
import {
  type VisualizationMount,
  visualizationHtmlBytes,
} from "../../src/protocol/visualization.ts"

vi.mock("electron", () => ({
  session: {
    fromPartition: () => ({
      setPermissionCheckHandler: vi.fn(),
      setPermissionRequestHandler: vi.fn(),
      setDevicePermissionHandler: vi.fn(),
      setDisplayMediaRequestHandler: vi.fn(),
      on: vi.fn(),
      enableNetworkEmulation: vi.fn(),
      webRequest: { onBeforeRequest: vi.fn() },
      clearData: vi.fn(async () => {}),
    }),
  },
}))

type Sender = { sender: unknown; senderFrame: unknown }
type Mount = (sender: Sender, id: string, html: string) => VisualizationMount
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
  const win = {
    webContents: host,
    isDestroyed: () => false,
    getContentBounds: () => ({ width: 1000, height: 800 }),
  }
  registerVisualizations(win as unknown as BrowserWindow, origin)
  const mount = ipc.handle.mock.calls[0]?.[1]
  if (!mount) throw Error("No mount handler")
  const sender = { sender: host, senderFrame: mainFrame }
  function authorize(params: VisualizationMount) {
    const event = { preventDefault: vi.fn() }
    const prefs: WebPreferences = {
      partition: params.partition,
      nodeIntegration: true,
      sandbox: false,
      webviewTag: true,
    }
    host.emit("will-attach-webview", event, prefs, params)
    return event.preventDefault.mock.calls.length ? undefined : prefs
  }
  function attach(grant: VisualizationMount, prefs = authorize(grant)) {
    if (!prefs?.session) throw Error("No authorized guest session")
    const wc = Object.assign(new EventEmitter(), {
      session: prefs.session,
      ipc: new EventEmitter(),
      mainFrame: { url: grant.src },
      getURL: () => grant.src,
      isDestroyed: () => false,
      getZoomFactor: () => 1,
      setAudioMuted: vi.fn(),
      setIgnoreMenuShortcuts: vi.fn(),
      setWebRTCIPHandlingPolicy: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      send: vi.fn(),
      close: vi.fn(),
      debugger: Object.assign(new EventEmitter(), {
        attach: vi.fn(),
        sendCommand: vi.fn(async () => {}),
      }),
    })
    host.emit("did-attach-webview", {}, wc)
    return wc
  }
  return { sender, host, mount, authorize, attach }
}

it("rejects other frames, navigation to another origin and oversized UTF-8 before granting a guest", () => {
  const { sender, host, mount } = setup()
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
})

it("only authorizes one sandboxed guest for a live mount and the fixed shell", () => {
  const { sender, host, mount, authorize } = setup()
  const id = randomUUID()
  const grant = mount(sender, id, "<p>private</p>")
  expect(authorize({ ...grant, partition: "unknown" })).toBeUndefined()
  expect(authorize(grant)).toMatchObject({
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    webviewTag: false,
  })
  expect(authorize(grant)).toBeUndefined()
  for (const override of [
    { src: "about:blank" },
    { preload: "file:///custom.cjs" },
    { webpreferences: "sandbox=no" },
    { allowpopups: true },
  ]) {
    const params = mount(sender, randomUUID(), "<p>private</p>")
    expect(authorize({ ...params, ...override })).toBeUndefined()
  }
  const pendingId = randomUUID()
  const pending = mount(sender, pendingId, "<p>private</p>")
  host.ipc.emit("yakitori:visualization-close", sender, pendingId)
  expect(authorize(pending)).toBeUndefined()
  host.emit("destroyed")
})

it("a late guest cannot receive content from a replacement after close", async () => {
  const { sender, host, mount, authorize, attach } = setup()
  const id = randomUUID()
  const first = mount(sender, id, "<p>first</p>")
  const prefs = authorize(first)
  host.ipc.emit("yakitori:visualization-close", sender, id)
  const html = "<p>second</p>"
  const current = attach(mount(sender, randomUUID(), html))
  const stale = attach(first, prefs)
  stale.emit("did-finish-load")
  current.emit("did-finish-load")
  await setImmediate()
  expect(stale.close).toHaveBeenCalledOnce()
  expect(stale.send).not.toHaveBeenCalled()
  expect(current.send).toHaveBeenCalledWith("mount", html, undefined)
  host.emit("destroyed")
})

it("accepts edits only from the visible current guest and fails closed on oversized summaries", async () => {
  const { sender, host, mount, attach } = setup()
  const id = randomUUID()
  const grant = mount(sender, id, "<select></select>")
  const snapshot = { revision: 2, privateContent: { field: "A" } }
  const restore = (state: unknown) =>
    host.ipc.emit("yakitori:visualization-restore", sender, id, state)
  restore(snapshot)
  restore({ ...snapshot, revision: 1 })
  const wc = attach(grant)
  const frame = { senderFrame: wc.mainFrame }
  wc.emit("did-finish-load")
  await setImmediate()
  wc.ipc.emit("metric", frame, "ready")
  expect(wc.send).toHaveBeenCalledWith("restore", snapshot)
  host.send.mockClear()
  const edit = {
    revision: 2,
    selection: true,
    content: { privateContent: { field: "B" }, modelContent: "B" },
  }
  wc.ipc.emit("metric", frame, "interaction", edit)
  host.ipc.emit("yakitori:visualization-update", sender, id, true, false)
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
  await setImmediate()
  expect(wc.close).toHaveBeenCalledOnce()
})

it("leaves plain canvases independent of Chart.js even when a script quotes its marker", async () => {
  const { sender, host, mount, attach } = setup()
  const html = `<canvas></canvas><p data-chartjs></p>
  <script>const example = "<canvas data-chartjs>"</script>`
  const wc = attach(mount(sender, randomUUID(), html))
  wc.emit("did-finish-load")
  await vi.waitFor(() =>
    expect(wc.send).toHaveBeenCalledWith("mount", html, undefined),
  )
  host.emit("destroyed")
})

it("a delayed shell load cannot start scripts or publish after the chat navigates", async () => {
  const { sender, host, mount, attach } = setup()
  const id = randomUUID()
  const wc = attach(mount(sender, id, "<p>test</p>"))
  expect(() => mount(sender, id, "<p>other</p>")).toThrow(/invalid/i)
  host.emit("did-start-navigation", {
    isMainFrame: true,
    isSameDocument: false,
  })
  wc.emit("did-finish-load")
  wc.ipc.emit("metric", { senderFrame: wc.mainFrame }, "ready")
  await setImmediate()
  expect(host.send).not.toHaveBeenCalled()
  expect(wc.send).not.toHaveBeenCalled()
  expect(wc.close).toHaveBeenCalledOnce()
})

it("accepts metrics only from the isolated shell, shutting it down on excessive height", async () => {
  const { sender, host, mount, attach } = setup()
  const id = randomUUID()
  const wc = attach(mount(sender, id, "<p>test</p>"))
  wc.emit("did-finish-load")
  await setImmediate()
  const { mainFrame, ipc } = wc
  ipc.emit("metric", { senderFrame: {} }, "ready")
  ipc.emit("metric", { senderFrame: mainFrame }, "height", 100)
  expect(host.send).not.toHaveBeenCalled()
  ipc.emit("metric", { senderFrame: mainFrame }, "ready")
  ipc.emit("metric", { senderFrame: mainFrame }, "height", 100)
  ipc.emit("metric", { senderFrame: mainFrame }, "height", 1e9)
  ipc.emit("metric", { senderFrame: mainFrame }, "height", 20)
  await setImmediate()
  expect(wc.close).toHaveBeenCalledOnce()
  expect(host.send.mock.calls.map(([, event]) => event)).toEqual([
    { id, kind: "ready" },
    { id, kind: "height", value: 100 },
    { id, kind: "failed" },
  ])
})
