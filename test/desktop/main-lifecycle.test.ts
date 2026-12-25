import { EventEmitter } from "node:events"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

class FakeWebContents extends EventEmitter {
  ipc = Object.assign(new EventEmitter(), { handle: vi.fn() })
  mainFrame = {}
  setWindowOpenHandler = vi.fn()
  session = { setPermissionRequestHandler: vi.fn() }
}

let contents: FakeWebContents
let windowEvents: EventEmitter
const shell = vi.hoisted(() => ({
  request: vi.fn(),
  prompt: vi.fn(),
  show: vi.fn(),
  hide: vi.fn(),
  load: vi.fn(),
  showMessageBox: vi.fn(),
  exit: vi.fn(),
  stop: vi.fn(),
  forceStop: vi.fn(),
  cancelUpdate: vi.fn(),
  disposeUpdate: vi.fn(),
  armUpdate: vi.fn(),
}))
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events")
  return {
    app: Object.assign(new EventEmitter(), {
      whenReady: () => Promise.resolve(),
      isPackaged: false,
      isReady: () => true,
      getPath: (name: string) => `/tmp/yakitori-test-${name}`,
      setPath: vi.fn(),
      requestSingleInstanceLock: () => true,
      exit: shell.exit,
      quit: vi.fn(),
    }),
    BrowserWindow: class extends EventEmitter {
      constructor() {
        super()
        windowEvents = this
      }
      webContents = contents
      isDestroyed = () => false
      isMinimized = () => false
      isMaximized = () => false
      isFullScreen = () => false
      getBounds = () => ({ x: 100, y: 100, width: 1440, height: 900 })
      getNormalBounds = () => ({ x: 100, y: 100, width: 1440, height: 900 })
      maximize = vi.fn()
      setBackgroundColor = vi.fn()
      restore = vi.fn()
      show = shell.show
      hide = shell.hide
      focus = vi.fn()
      loadURL = shell.load
    },
    dialog: {
      showMessageBox: shell.prompt,
      showMessageBoxSync: shell.showMessageBox,
      showErrorBox: vi.fn(),
    },
    nativeTheme: { themeSource: "system", shouldUseDarkColors: false },
    screen: {
      getAllDisplays: () => [
        { workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
      ],
    },
  }
})
vi.mock("../../src/kernel/env-file.ts", () => ({
  loadLocalEnvFile: vi.fn(),
  resolveYakitoriHome: () => "/tmp",
}))
vi.mock("../../src/desktop/server-process.ts", async () => {
  const { EventEmitter } = await import("node:events")
  return {
    spawnServerProcess: async () => ({
      child: new EventEmitter(),
      url: "http://127.0.0.1:4142",
      request: shell.request,
      stop: shell.stop,
      forceStop: shell.forceStop,
    }),
  }
})
vi.mock("../../src/desktop/attachment-importer.ts", () => ({
  registerAttachmentImporter: vi.fn(),
}))
vi.mock("../../src/desktop/clipboard-writer.ts", () => ({
  registerClipboardWriter: vi.fn(),
}))
vi.mock("../../src/desktop/window-focus.ts", () => ({
  registerWindowFocus: vi.fn(),
}))
vi.mock("../../src/desktop/voice-dictation.ts", () => ({
  registerVoiceDictation: vi.fn(),
}))
vi.mock("../../src/desktop/completion-notifications.ts", () => ({
  registerCompletionNotifications: vi.fn(),
}))
vi.mock("../../src/desktop/dock-attention.ts", () => ({
  registerDockAttention: vi.fn(),
}))
vi.mock("../../src/desktop/project-picker.ts", () => ({
  registerProjectPicker: vi.fn(),
}))
vi.mock("../../src/desktop/app-update-bridge.ts", () => ({
  registerAppUpdates: () => ({
    prepareQuit: shell.armUpdate,
    cancelQuit: shell.cancelUpdate,
    dispose: shell.disposeUpdate,
  }),
}))
vi.mock("../../src/desktop/resource-opener.ts", () => ({
  registerResourceOpener: vi.fn(),
}))
vi.mock("../../src/desktop/visualization.ts", () => ({
  registerVisualizations: vi.fn(),
}))
vi.mock("../../src/desktop/workspace-browser.ts", () => ({
  registerWorkspaceBrowser: vi.fn(),
}))

beforeEach(async () => {
  vi.resetModules()
  vi.resetAllMocks()
  contents = new FakeWebContents()
  const { app } = await import("electron")
  app.removeAllListeners()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

it("uses the main frame language for unsaved edits and unloads only on discard", async () => {
  vi.stubEnv("YAKITORI_WORKSPACE", "/tmp")
  vi.spyOn(console, "log").mockImplementation(() => {})
  shell.load.mockResolvedValue(undefined)
  shell.cancelUpdate.mockResolvedValue(undefined)
  shell.showMessageBox.mockReturnValueOnce(0).mockReturnValueOnce(1)
  await import("../../src/desktop/main.ts")
  await vi.waitFor(() => expect(shell.load).toHaveBeenCalled())

  const event = { preventDefault: vi.fn() }
  const senderFrame = contents.mainFrame
  contents.ipc.emit("yakitori:locale", { senderFrame }, "zh-CN")
  contents.ipc.emit("yakitori:locale", { senderFrame: {} }, "en")
  contents.emit("will-prevent-unload", event)
  expect(shell.showMessageBox).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      buttons: ["继续编辑", "放弃更改"],
      cancelId: 0,
    }),
  )
  expect(event.preventDefault).not.toHaveBeenCalled()

  contents.ipc.emit("yakitori:locale", { senderFrame }, "en")
  contents.emit("will-prevent-unload", event)
  expect(shell.showMessageBox).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ buttons: ["Keep editing", "Discard changes"] }),
  )
  expect(event.preventDefault).toHaveBeenCalledOnce()
})

it.runIf(process.platform === "darwin")(
  "hides and restores the same Mac window, retaining tasks if the file prompt vetoes quit",
  async () => {
    vi.stubEnv("YAKITORI_WORKSPACE", "/tmp")
    vi.spyOn(console, "log").mockImplementation(() => {})
    shell.load.mockResolvedValue(undefined)
    shell.cancelUpdate.mockResolvedValue(undefined)
    shell.request.mockResolvedValue({
      ok: true,
      activity: {
        confirmQuit: "active",
        tasks: [
          { sessionId: "one", turnId: "work", waiting: false, external: false },
        ],
      },
    })
    shell.prompt.mockResolvedValue({ response: 1 })
    shell.showMessageBox.mockReturnValue(0)
    const { app } = await import("electron")
    await import("../../src/desktop/main.ts")
    await vi.waitFor(() => expect(shell.load).toHaveBeenCalled())
    const close = { preventDefault: vi.fn() }
    windowEvents.emit("close", close)
    expect(close.preventDefault).toHaveBeenCalled()
    expect(shell.hide).toHaveBeenCalledOnce()
    expect(app.quit).not.toHaveBeenCalled()
    app.emit("activate")
    expect(shell.show).toHaveBeenCalledOnce()
    expect(shell.load).toHaveBeenCalledOnce()
    app.emit("before-quit", close)
    app.emit("before-quit", close)
    await vi.waitFor(() => expect(app.quit).toHaveBeenCalledOnce())
    expect(shell.prompt).toHaveBeenCalledOnce()
    contents.emit("will-prevent-unload", close)
    expect(shell.cancelUpdate).toHaveBeenCalledOnce()
    windowEvents.emit("close", close)
    expect(shell.hide).toHaveBeenCalledTimes(2)
    expect(shell.stop).not.toHaveBeenCalled()
  },
)

it("cancels an unarmed update before a forced shutdown exits", async () => {
  vi.stubEnv("YAKITORI_WORKSPACE", "/tmp")
  vi.spyOn(console, "log").mockImplementation(() => {})
  shell.load.mockResolvedValue(undefined)
  shell.stop.mockReturnValue(new Promise<void>(() => {}))
  shell.forceStop.mockResolvedValue(undefined)
  const cancellation = Promise.withResolvers<void>()
  shell.cancelUpdate.mockReturnValue(cancellation.promise)
  shell.disposeUpdate.mockResolvedValue(undefined)
  const { app } = await import("electron")
  await import("../../src/desktop/main.ts")
  await vi.waitFor(() => expect(shell.load).toHaveBeenCalled())
  app.emit("will-quit", { preventDefault: vi.fn() })
  app.emit("will-quit", { preventDefault: vi.fn() })
  await vi.waitFor(() => expect(shell.cancelUpdate).toHaveBeenCalledOnce())
  expect(shell.exit).not.toHaveBeenCalled()
  expect(shell.armUpdate).not.toHaveBeenCalled()
  cancellation.resolve()
  await vi.waitFor(() => expect(shell.exit).toHaveBeenCalledWith(1))
  expect(shell.forceStop).toHaveBeenCalledOnce()
  expect(shell.disposeUpdate).toHaveBeenCalledOnce()
})

it("waits for sidecar shutdown before exiting after renderer load retries fail", async () => {
  vi.useFakeTimers()
  vi.stubEnv("YAKITORI_WORKSPACE", "/tmp")
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
  shell.load.mockRejectedValue(new Error("Renderer unavailable"))
  let finishStop: (() => void) | undefined
  shell.stop.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finishStop = resolve
      }),
  )
  await import("../../src/desktop/main.ts")
  await vi.advanceTimersByTimeAsync(10_000)
  expect(shell.load).toHaveBeenCalledTimes(20)
  expect(shell.stop).toHaveBeenCalledTimes(1)
  expect(shell.exit).not.toHaveBeenCalled()
  finishStop?.()
  await vi.advanceTimersByTimeAsync(0)
  expect(shell.exit).toHaveBeenCalledWith(1)
})
