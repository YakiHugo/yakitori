import { execFile } from "node:child_process"
import { EventEmitter } from "node:events"
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import type { BrowserWindow } from "electron"
import { beforeEach, expect, type Mock, test, vi } from "vitest"
import { registerAppUpdates } from "../../src/desktop/app-update-bridge.ts"
import { markUpdateOwner } from "../../src/desktop/update-filesystem.ts"
import type { DesktopUpdateState } from "../../src/protocol/desktop-update.ts"

type UpdaterOptions = ConstructorParameters<
  typeof import("../../src/desktop/app-updater.ts").AppUpdater
>[0]
type UpdaterStub = {
  options: UpdaterOptions
  check: Mock<() => Promise<void>>
  build: Mock<() => Promise<void>>
  install: Mock<() => Promise<void>>
  dispose: Mock<() => Promise<void>>
}
type MenuAction = { id?: string; role?: string; click?: () => void }

const mock = vi.hoisted(() => ({
  userData: "",
  home: "",
  isPackaged: true,
  updaters: [] as UpdaterStub[],
  handlers: new Map<string, (event: Electron.IpcMainInvokeEvent) => unknown>(),
  menuItems: [] as MenuAction[],
  showMessageBox: vi.fn(),
  checkLocal: vi.fn(),
  startInstaller: vi.fn(),
}))

vi.mock("electron", () => ({
  app: {
    get isPackaged() {
      return mock.isPackaged
    },
    getPath: (name: string) => (name === "home" ? mock.home : mock.userData),
  },
  dialog: {
    showMessageBox: mock.showMessageBox,
  },
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: Electron.IpcMainInvokeEvent) => unknown,
    ) => mock.handlers.set(channel, handler),
    removeHandler: (channel: string) => mock.handlers.delete(channel),
  },
  Menu: {
    getApplicationMenu: () => ({
      items: [
        {
          submenu: {
            items: mock.menuItems,
            insert: (index: number, item: MenuAction) =>
              mock.menuItems.splice(index, 0, item),
          },
        },
      ],
    }),
    setApplicationMenu: vi.fn(),
  },
  MenuItem: class {
    constructor(options: MenuAction) {
      Object.assign(this, options)
    }
  },
}))

vi.mock("../../src/desktop/resource-opener.ts", () => ({
  requireTrustedSender: vi.fn(),
}))
vi.mock("../../src/desktop/update-local.ts", () => ({
  checkLocalDesktopUpdate: mock.checkLocal,
}))
vi.mock("../../src/desktop/update-worker.ts", () => ({
  startUpdateInstaller: mock.startInstaller,
}))
vi.mock("../../src/desktop/app-updater.ts", () => ({
  AppUpdater: class {
    options: UpdaterOptions
    check = vi.fn(async () => {})
    build = vi.fn(async () => {})
    install = vi.fn(async () => {
      await this.options.install({
        directory: "/prepared",
        appPath: "/prepared/Yakitori.app",
      })
    })
    dispose = vi.fn(async () => {})
    getState = (): DesktopUpdateState => ({
      phase: "idle",
      current: this.options.current,
    })
    waitForInstaller = vi.fn(async () => {})
    cancelInstallation = vi.fn()
    constructor(options: UpdaterOptions) {
      this.options = options
      mock.updaters.push(this)
    }
  },
}))

beforeEach(() => {
  vi.clearAllMocks()
  mock.isPackaged = true
  mock.updaters.length = 0
  mock.handlers.clear()
  mock.menuItems.splice(0, mock.menuItems.length, { role: "quit" })
  mock.showMessageBox.mockResolvedValue({ response: 0 })
  mock.checkLocal.mockResolvedValue({
    release: { commit: "b".repeat(40) },
    prepare: vi.fn(),
  })
  mock.startInstaller.mockResolvedValue({ arm: vi.fn(), cancel: vi.fn() })
})

async function fixture(
  action: (value: {
    window: EventEmitter & { webContents: EventEmitter }
    requestQuit: Mock<() => void>
  }) => Promise<void>,
  options: Readonly<{
    packaged?: boolean
    previousFailure?: string
    beforeStart?: () => Promise<void>
  }> = {},
): Promise<void> {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "yakitori-update-bridge-")),
  )
  const descriptors = new Map(
    ["resourcesPath", "platform", "arch"].map((name) => [
      name,
      Object.getOwnPropertyDescriptor(process, name),
    ]),
  )
  let bridge: Awaited<ReturnType<typeof registerAppUpdates>> | undefined
  try {
    mock.isPackaged = options.packaged ?? true
    mock.userData = join(root, "profile")
    mock.home = join(root, "home")
    const resources = join(root, "resources")
    await Promise.all(
      [mock.userData, mock.home, resources].map((path) => mkdir(path)),
    )
    if (options.previousFailure !== undefined)
      await writeFile(
        join(mock.userData, "update-result.json"),
        JSON.stringify({ status: "failed", message: options.previousFailure }),
      )
    await writeFile(
      join(resources, "build-info.json"),
      JSON.stringify({
        repository: "YakiHugo/yakitori",
        version: "0.0.0",
        commit: "a".repeat(40),
        dirty: false,
        builtAt: "2026-11-15T01:02:03Z",
        platform: "darwin",
        arch: "arm64",
      }),
    )
    Object.defineProperty(process, "resourcesPath", {
      value: resources,
      configurable: true,
    })
    Object.defineProperty(process, "platform", {
      value: "darwin",
      configurable: true,
    })
    Object.defineProperty(process, "arch", {
      value: "arm64",
      configurable: true,
    })
    const window = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      webContents: Object.assign(new EventEmitter(), { send: vi.fn() }),
    })
    const requestQuit = vi.fn<() => void>()
    await options.beforeStart?.()
    bridge = await registerAppUpdates(
      window as unknown as BrowserWindow,
      requestQuit,
    )
    await action({ window, requestQuit })
  } finally {
    await bridge?.dispose()
    for (const [name, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(process, name, descriptor)
      else Reflect.deleteProperty(process, name)
    }
    await rm(root, { recursive: true, force: true })
    vi.restoreAllMocks()
  }
}

async function invoke(channel: string): Promise<unknown> {
  const handler = mock.handlers.get(channel)
  if (!handler) throw new Error(`Missing IPC handler: ${channel}`)
  return handler({} as Electron.IpcMainInvokeEvent)
}

test("registers updates directly against main without requiring a workspace picker", async () => {
  await fixture(async ({ window, requestQuit }) => {
    const updater = mock.updaters[0]
    window.webContents.emit("did-finish-load")
    expect(updater?.check).toHaveBeenCalledOnce()
    // Focus checks are throttled after an initial check.
    window.emit("focus")
    expect(updater?.check).toHaveBeenCalledOnce()
    await updater?.options.source(new AbortController().signal)
    expect(mock.checkLocal).toHaveBeenCalledWith(
      expect.objectContaining({
        current: expect.objectContaining({ repository: "YakiHugo/yakitori" }),
        logPath: join(mock.userData, "local-build.log"),
      }),
    )
    await invoke("yakitori:update-build")
    expect(updater?.build).toHaveBeenCalledOnce()
    await invoke("yakitori:update-install")
    expect(mock.startInstaller).toHaveBeenCalledOnce()
    expect(requestQuit).toHaveBeenCalledOnce()
    mock.menuItems.find((item) => item.id === "check-for-updates")?.click?.()
    await vi.waitFor(() => expect(mock.showMessageBox).toHaveBeenCalledOnce())
    expect(updater?.check).toHaveBeenCalledTimes(2)
  })
})

test("startup reclaims abandoned builds without deleting a live installer's stage or unrelated files", async () => {
  await fixture(
    async () => {
      const updates = join(mock.userData, "updates")
      await expect
        .poll(async () => (await readdir(updates)).sort())
        .toEqual(["build-active", "build-legacy", "build-linked"])
      expect(await readdir(mock.home)).not.toHaveLength(0)
    },
    {
      async beforeStart() {
        const updates = join(mock.userData, "updates")
        const orphan = join(updates, "build-orphan")
        const active = join(updates, "build-active")
        await mkdir(orphan, { recursive: true })
        await mkdir(active)
        await mkdir(join(updates, "build-legacy"))
        await symlink(mock.home, join(updates, "build-linked"))
        await promisify(execFile)(process.execPath, [
          "--input-type=module",
          "-e",
          `import { markUpdateOwner } from "./src/desktop/update-filesystem.ts"
           await Promise.all(process.argv.slice(1).map(markUpdateOwner))`,
          orphan,
          active,
          mock.home,
        ])
        await markUpdateOwner(active)
      },
    },
  )
})

test("surfaces a previous installation failure without immediately overwriting it on focus", async () => {
  await fixture(
    async ({ window }) => {
      const updater = mock.updaters[0]
      expect(updater?.options.previousInstallationError).toBe(
        "The previous update was restored.",
      )
      window.webContents.emit("did-finish-load")
      window.emit("focus")
      expect(updater?.check).not.toHaveBeenCalled()
    },
    { previousFailure: "The previous update was restored." },
  )
})

test("throttles focus checks after an explicit renderer update check", async () => {
  await fixture(async ({ window }) => {
    const updater = mock.updaters[0]
    await invoke("yakitori:update-check")
    expect(updater?.check).toHaveBeenCalledOnce()
    window.emit("focus")
    expect(updater?.check).toHaveBeenCalledOnce()
  })
})

test("reports unavailable in unpackaged runs and rejects build or install", async () => {
  await fixture(
    async () => {
      expect(mock.updaters).toHaveLength(0)
      expect(await invoke("yakitori:update-state-get")).toEqual({
        phase: "unavailable",
        reason: "Updates are available in the installed macOS app.",
      })
      await expect(invoke("yakitori:update-build")).rejects.toThrow(
        /installed macOS app/,
      )
      await expect(invoke("yakitori:update-install")).rejects.toThrow(
        /installed macOS app/,
      )
    },
    { packaged: false },
  )
})
