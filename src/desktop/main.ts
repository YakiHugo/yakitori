import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { release } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { app, BrowserWindow, dialog, nativeTheme, screen } from "electron"
import {
  BrowserControlError,
  type DesktopBrowser,
} from "../protocol/desktop-browser.ts"
import { loadLocalEnvFile } from "../kernel/env-file.ts"
import type { DesktopActivity } from "../protocol/desktop-activity.ts"
import {
  checkQuit,
  createPowerControl,
  registerQuitGesture,
} from "./run-controls.ts"
import { registerAppUpdates } from "./app-update-bridge.ts"
import { registerAttachmentImporter } from "./attachment-importer.ts"
import { registerClipboardWriter } from "./clipboard-writer.ts"
import { registerComputerPicture } from "./computer-picture.ts"
import { registerComputerPrivacy } from "./computer-privacy.ts"
import { registerCompletionNotifications } from "./completion-notifications.ts"
import { registerDockAttention } from "./dock-attention.ts"
import {
  formatStartupError,
  hasExplicitUserDataDir,
  resolveDesktopHome,
  resolveDevUserDataPath,
} from "./desktop-host.ts"
import { registerProjectPicker } from "./project-picker.ts"
import { registerResourceOpener } from "./resource-opener.ts"
import { type ServerProcess, spawnServerProcess } from "./server-process.ts"
import { registerVisualizations } from "./visualization.ts"
import { registerVoiceDictation } from "./voice-dictation.ts"
import { registerWindowFocus } from "./window-focus.ts"
import {
  isWindowAppearance,
  MIN_WINDOW_SIZE,
  type PersistedWindowState,
  readWindowState,
  resolveInitialWindowBackgroundColor,
  resolveInitialWindowBounds,
  resolveMacTrafficLightPosition,
  writeWindowStateAtomic,
} from "./window-state.ts"
import { registerWorkspaceBrowser } from "./workspace-browser.ts"

// The bundle lands at dist/desktop/main.js, so the repo root is two levels up.
// (No new URL("./x", import.meta.url) — the bundler inlines that as a data: URL.)
const appRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
)
const computerBundle = path.join(
  app.isPackaged
    ? path.join(process.resourcesPath, "computer")
    : path.join(appRoot, "dist", "native"),
  "Yakitori Computer.app",
)

const maxLoadAttempts = 20
const loadRetryDelayMs = 500
const testBackground = process.env.YAKITORI_TEST_BACKGROUND === "1"

let serverProcess: ServerProcess | undefined
let browserController: DesktopBrowser | undefined
let mainWindow: BrowserWindow | undefined
let flushWindowState: (() => void) | undefined
let stopping = false
let allowQuit = false
let forcing = false
let shutdown: Promise<void> | undefined
let appUpdates: Awaited<ReturnType<typeof registerAppUpdates>> | undefined
let locale = "en"
let checkingQuit = false
let quitIntent: DesktopActivity | "drain" | undefined
let activity: DesktopActivity | undefined
const power = createPowerControl((state) => {
  if (mainWindow && !mainWindow.isDestroyed())
    mainWindow.webContents.send("yakitori:power-state", state)
})
function onActivity(next: DesktopActivity) {
  activity = next
  power.update(next)
}

function showMainWindow() {
  if (stopping || !mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function cancelQuit() {
  quitIntent = undefined
  void appUpdates?.cancelQuit().catch((error: unknown) => {
    console.error("yakitori: could not cancel update restart", error)
  })
}

// Keep dev Electron userData isolated from packaged installs unless the caller
// passed an explicit --user-data-dir (e.g. smoke tests or update relaunches).
if (!app.isPackaged && !hasExplicitUserDataDir(process.argv)) {
  app.setPath("userData", resolveDevUserDataPath(app.getPath("appData")))
}

const singleInstance = app.requestSingleInstanceLock()
if (!singleInstance) {
  app.quit()
} else {
  app.on("second-instance", showMainWindow)
  app.on("activate", showMainWindow)
  // .then(start, failStartup) would miss rejections from start() itself.
  void app.whenReady().then(start).catch(failStartup)
}

app.on("window-all-closed", () => {
  // Normal Mac closes hide the window. A destroyed renderer cannot be restored.
  app.quit()
})

app.on("before-quit", (event) => {
  if (allowQuit || forcing) return
  if (stopping) {
    // Never let a repeated key press turn a graceful shutdown into SIGKILL.
    if (!shutdown || checkingQuit) return event.preventDefault()
    checkingQuit = true
    const chinese = locale === "zh-CN"
    const choice = dialog.showMessageBoxSync({
      type: "warning",
      message: chinese
        ? "Yakitori 正在退出。要强制退出吗？"
        : "Yakitori is shutting down. Force quit?",
      buttons: chinese
        ? ["继续等待", "强制退出"]
        : ["Keep waiting", "Force quit"],
      defaultId: 0,
      cancelId: 0,
    })
    checkingQuit = false
    if (choice !== 1) event.preventDefault()
    return
  }
  if (quitIntent || !mainWindow || !serverProcess) return
  event.preventDefault()
  if (checkingQuit) return
  checkingQuit = true
  void checkQuit(serverProcess, locale === "zh-CN", showMainWindow)
    .catch((error: unknown) => {
      console.error("yakitori: could not check tasks", error)
      const chinese = locale === "zh-CN"
      return dialog.showMessageBoxSync({
        type: "warning",
        message: chinese
          ? "无法检查正在运行的任务，仍要退出？"
          : "Could not check running tasks. Quit anyway?",
        buttons: chinese ? ["取消", "退出"] : ["Cancel", "Quit"],
        defaultId: 0,
        cancelId: 0,
      }) === 1
        ? ("drain" as const)
        : ("cancel" as const)
    })
    .then((decision) => {
      checkingQuit = false
      if (decision === "cancel") return cancelQuit()
      quitIntent = decision
      app.quit()
    })
})

app.on("will-quit", (event) => {
  flushWindowState?.()
  if (allowQuit) return
  event.preventDefault()
  stopping = true
  // Match the sidecar's two-stage contract: the first quit waits for active
  // Turns to drain without a parent-imposed deadline; a second quit is the
  // explicit force-quit hatch.
  if (shutdown !== undefined) {
    if (forcing) return
    forcing = true
    void (serverProcess?.forceStop() ?? Promise.resolve())
      .catch((error: unknown) => {
        console.error("yakitori: forced sidecar stop failed", error)
      })
      .finally(async () => {
        try {
          // Forced shutdown must cancel an unarmed update, never authorize it.
          await appUpdates?.cancelQuit()
          await appUpdates?.dispose()
        } catch (error) {
          console.error("yakitori: forced update cleanup failed", error)
        } finally {
          allowQuit = true
          app.exit(1)
        }
      })
    return
  }
  shutdown = (serverProcess?.stop(quitIntent) ?? Promise.resolve())
    .then(async () => {
      if (forcing) return
      await appUpdates?.dispose()
      if (forcing) return
      await appUpdates?.prepareQuit()
      allowQuit = true
      app.quit()
    })
    .catch((error: unknown) => {
      console.error("yakitori: shutdown failed", error)
      allowQuit = true
      app.exit(1)
    })
})

// Desktop host: owns app identity, single-instance locking, dev/prod userData
// isolation, native OS bridges/sandboxes, and the sidecar lifecycle. Runtime,
// config.toml, and sessions.sqlite live in the Node sidecar under YAKITORI_HOME.
async function start(): Promise<void> {
  if (testBackground && process.platform === "darwin") app.dock?.hide()

  // All business state lives under one YAKITORI_HOME (config.toml, credentials,
  // sessions.sqlite, managed engines). Dev loads the checkout .env first so
  // YAKITORI_HOME can be configured there; packaged installs load <home>/.env.
  const yakitoriHome = resolveDesktopHome({
    isPackaged: app.isPackaged,
    appRoot,
    loadEnvFile: loadLocalEnvFile,
  })
  mkdirSync(yakitoriHome, { recursive: true })
  const workspace = await resolveWorkspace()
  const desktopBrowser: DesktopBrowser = {
    request(input, owner, signal) {
      if (!browserController)
        return Promise.reject(
          new BrowserControlError(
            "browser_unavailable",
            "The desktop browser window is not ready.",
          ),
        )
      return browserController.request(input, owner, signal)
    },
    async finishTurn(owner) {
      await browserController?.finishTurn(owner)
    },
    async closeSession(sessionId) {
      await browserController?.closeSession(sessionId)
    },
  }
  console.log(`yakitori: home=${yakitoriHome}`)
  const child = app.isPackaged
    ? await spawnServerProcess({
        onActivity,
        desktopBrowser,
        command: process.execPath,
        args: [packagedServerEntry()],
        cwd: yakitoriHome,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          YAKITORI_DESKTOP_BROWSER: "1",
          YAKITORI_COMPUTER_EXECUTABLE: path.join(
            computerBundle,
            "Contents",
            "MacOS",
            "yakitori-computer",
          ),
          YAKITORI_HOME: yakitoriHome,
          YAKITORI_WORKSPACE: workspace,
          YAKITORI_GUI_DIR: path.join(process.resourcesPath, "gui"),
        },
      })
    : await spawnServerProcess({
        onActivity,
        desktopBrowser,
        command: "node",
        // Electron must directly own the process that implements shutdown and
        // control IPC. A Node watch supervisor would receive those messages
        // itself and could leave its actual server child orphaned.
        args: [path.join(appRoot, "src", "server", "start.ts")],
        cwd: appRoot,
        env: {
          ...process.env,
          PORT: process.env.PORT ?? "4142",
          YAKITORI_DESKTOP_BROWSER: "1",
          YAKITORI_HOME: yakitoriHome,
          YAKITORI_WORKSPACE: workspace,
          ...(process.env.ELECTRON_RENDERER_URL === undefined
            ? {}
            : {
                YAKITORI_GUI_ORIGIN: new URL(process.env.ELECTRON_RENDERER_URL)
                  .origin,
              }),
        },
      })
  serverProcess = child
  child.child.once("disconnect", () => power.update())
  child.child.on("exit", (code, signal) => {
    power.update()
    if (stopping) return
    console.error(
      `yakitori: sidecar server exited unexpectedly (code ${code}, signal ${signal})`,
    )
    app.exit(1)
  })
  console.log(`yakitori: sidecar listening on ${child.url}`)
  await openMainWindow(windowTarget(child.url), workspace, child)
}

function windowTarget(serverUrl: string): string {
  const renderer = process.env.ELECTRON_RENDERER_URL
  // Prod serves the built GUI same-origin from the sidecar itself.
  if (renderer === undefined) return serverUrl
  const url = new URL(renderer)
  url.searchParams.set("api", serverUrl)
  return url.toString()
}

// asar contents are unreadable to a plain Node child, so the server entry is
// unpacked from the bundle and spawned with ELECTRON_RUN_AS_NODE.
function packagedServerEntry(): string {
  return path.join(
    process.resourcesPath,
    "app.asar.unpacked",
    "dist",
    "desktop",
    "server.js",
  )
}

// Dev launches resolve the workspace from the checkout (process.cwd()).
// Packaged launches from Finder have cwd "/", so they pick once via a native
// dialog and remember the choice in the user-data config.
async function resolveWorkspace(): Promise<string> {
  const configured = process.env.YAKITORI_WORKSPACE
  if (configured !== undefined) return configured
  if (!app.isPackaged) return process.cwd()
  const saved = readSavedWorkspace()
  if (saved !== undefined) return saved
  const picked = await dialog.showOpenDialog({
    title: "Choose a Yakitori workspace",
    properties: ["openDirectory", "createDirectory"],
  })
  const fallback = path.join(app.getPath("home"), "Yakitori")
  const workspace = picked.canceled
    ? fallback
    : (picked.filePaths[0] ?? fallback)
  mkdirSync(workspace, { recursive: true })
  // Losing the saved choice only means the picker reappears next launch;
  // it must not fail this startup.
  try {
    writeFileSync(
      workspaceConfigPath(),
      `${JSON.stringify({ workspace }, null, 2)}\n`,
    )
  } catch (error) {
    console.error("yakitori: could not persist workspace choice", error)
  }
  return workspace
}

function readSavedWorkspace(): string | undefined {
  if (!existsSync(workspaceConfigPath())) return undefined
  // A corrupt config must not block startup; fall back to the picker.
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(workspaceConfigPath(), "utf8"),
    )
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("workspace" in parsed) ||
      typeof parsed.workspace !== "string" ||
      !existsSync(parsed.workspace)
    ) {
      return undefined
    }
    return parsed.workspace
  } catch {
    return undefined
  }
}

function workspaceConfigPath(): string {
  return path.join(app.getPath("userData"), "workspace.json")
}

function windowStatePath(): string {
  return path.join(app.getPath("userData"), "window-state.json")
}

async function openMainWindow(
  targetUrl: string,
  workspace: string,
  server: ServerProcess,
): Promise<void> {
  const stateFile = windowStatePath()
  let windowState: PersistedWindowState = readWindowState(stateFile)
  if (windowState.appearance !== undefined) {
    nativeTheme.themeSource = windowState.appearance
  }
  const initialBounds = resolveInitialWindowBounds(
    windowState.bounds,
    screen.getAllDisplays().map((display) => display.workArea),
  )
  const initialResolvedDark =
    windowState.resolvedDark ?? nativeTheme.shouldUseDarkColors
  const window = new BrowserWindow({
    ...initialBounds,
    minWidth: MIN_WINDOW_SIZE.width,
    minHeight: MIN_WINDOW_SIZE.height,
    title: "Yakitori",
    backgroundColor: resolveInitialWindowBackgroundColor(
      process.platform,
      initialResolvedDark,
    ),
    ...(process.platform === "darwin"
      ? {
          titleBarStyle: "hiddenInset" as const,
          trafficLightPosition: resolveMacTrafficLightPosition(release()),
          vibrancy: "sidebar" as const,
        }
      : {}),
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webviewTag: true,
      preload: path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        "preload.cjs",
      ),
    },
  })
  mainWindow = window
  window.webContents.ipc.handle("yakitori:power-state", (event) => {
    if (event.senderFrame === window.webContents.mainFrame) return power.state
  })
  if (process.platform === "darwin")
    registerQuitGesture(window, () => activity?.quitShortcut ?? "single")
  let pendingStateSave: ReturnType<typeof setTimeout> | undefined
  let dirtyState = false
  const persistWindowStateNow = () => {
    if (pendingStateSave !== undefined) {
      clearTimeout(pendingStateSave)
      pendingStateSave = undefined
    }
    if (!dirtyState) return
    dirtyState = false
    try {
      writeWindowStateAtomic(stateFile, windowState)
    } catch (error) {
      console.error("yakitori: could not persist window state", error)
    }
  }
  const scheduleWindowStateSave = () => {
    dirtyState = true
    if (pendingStateSave !== undefined) clearTimeout(pendingStateSave)
    pendingStateSave = setTimeout(persistWindowStateNow, 250)
  }
  const captureBounds = () => {
    if (window.isDestroyed()) return
    const maximized = window.isMaximized()
    const raw =
      maximized || window.isFullScreen()
        ? window.getNormalBounds()
        : window.getBounds()
    windowState = {
      ...windowState,
      bounds: {
        x: Math.round(raw.x),
        y: Math.round(raw.y),
        width: Math.round(raw.width),
        height: Math.round(raw.height),
      },
      maximized,
    }
    scheduleWindowStateSave()
  }
  flushWindowState = persistWindowStateNow
  window.on("resize", captureBounds)
  window.on("move", captureBounds)
  window.on("maximize", captureBounds)
  window.on("unmaximize", captureBounds)
  let hidingFullscreen = false
  window.on("close", (event) => {
    captureBounds()
    persistWindowStateNow()
    if (quitIntent || stopping || allowQuit) return
    event.preventDefault()
    if (process.platform !== "darwin") {
      app.quit()
      return
    }
    if (window.isFullScreen()) {
      if (hidingFullscreen) return
      hidingFullscreen = true
      window.once("leave-full-screen", () => {
        hidingFullscreen = false
        if (!quitIntent && !window.isDestroyed()) window.hide()
      })
      window.setFullScreen(false)
    } else window.hide()
  })
  window.on("closed", () => {
    persistWindowStateNow()
    if (flushWindowState === persistWindowStateNow) flushWindowState = undefined
    if (mainWindow === window) mainWindow = undefined
  })
  const allowedOrigin = new URL(targetUrl).origin
  registerProjectPicker(window)
  registerResourceOpener(workspace, window, allowedOrigin)
  registerClipboardWriter(window)
  registerWindowFocus(window)
  registerCompletionNotifications(window)
  registerVisualizations(window, allowedOrigin)
  if (process.platform === "darwin") {
    registerDockAttention(window)
    registerComputerPrivacy(window, computerBundle, allowedOrigin)
    const speechDirectory = app.isPackaged
      ? path.join(process.resourcesPath, "speech")
      : path.join(appRoot, "dist", "native")
    registerVoiceDictation(
      window,
      path.join(
        speechDirectory,
        "Yakitori Speech.app",
        "Contents",
        "MacOS",
        "yakitori-speech",
      ),
      allowedOrigin,
    )
  }
  registerAttachmentImporter(server, window)
  appUpdates = await registerAppUpdates(window, () => {
    // A build finishing during graceful shutdown must not become the second
    // quit request, which is reserved for the user's force-quit action.
    if (!stopping) app.quit()
  })
  browserController = registerWorkspaceBrowser(
    window,
    () => activity?.developerTools === true,
  )
  window.once("ready-to-show", () => {
    if (windowState.maximized && !window.isMaximized()) window.maximize()
    if (testBackground) window.showInactive()
    else window.show()
  })
  registerComputerPicture(window, allowedOrigin)
  window.webContents.ipc.on("yakitori:locale", (event, value: unknown) => {
    if (event.senderFrame !== window.webContents.mainFrame) return
    if (value === "zh-CN" || value === "en") locale = value
  })
  window.webContents.ipc.on("yakitori:appearance", (event, value: unknown) => {
    if (event.senderFrame !== window.webContents.mainFrame) return
    if (typeof value !== "object" || value === null) return
    const record = value as Record<string, unknown>
    if (
      !isWindowAppearance(record.appearance) ||
      typeof record.resolvedDark !== "boolean"
    ) {
      return
    }
    nativeTheme.themeSource = record.appearance
    if (
      windowState.appearance !== record.appearance ||
      windowState.resolvedDark !== record.resolvedDark
    ) {
      windowState = {
        ...windowState,
        appearance: record.appearance,
        resolvedDark: record.resolvedDark,
      }
      if (!window.isDestroyed() && process.platform !== "darwin") {
        window.setBackgroundColor(
          resolveInitialWindowBackgroundColor(
            process.platform,
            record.resolvedDark,
          ),
        )
      }
      scheduleWindowStateSave()
    }
  })
  window.webContents.on("will-prevent-unload", (event) => {
    showMainWindow()
    const chinese = locale === "zh-CN"
    const choice = dialog.showMessageBoxSync(window, {
      type: "warning",
      title: chinese ? "文件有未保存的更改" : "Unsaved file changes",
      message: chinese
        ? "要放弃尚未保存的文件更改吗？"
        : "Discard unsaved file changes?",
      detail: chinese
        ? "这些更改尚未写入磁盘。"
        : "Your edits have not been saved to disk.",
      buttons: chinese
        ? ["继续编辑", "放弃更改"]
        : ["Keep editing", "Discard changes"],
      defaultId: 0,
      cancelId: 0,
    })
    // Electron's preventDefault here permits the unload the renderer blocked.
    if (choice === 1) event.preventDefault()
    else cancelQuit()
  })
  // The GUI needs no renderer permissions; deny every request.
  window.webContents.session.setPermissionRequestHandler(
    (_webContents, _permission, callback) => {
      callback(false)
    },
  )
  window.webContents.on("will-navigate", (event, url) => {
    if (new URL(url).origin !== allowedOrigin) event.preventDefault()
  })

  // Fire-and-forget, but nothing rejects unhandled: loadWithRetry catches
  // every loadURL failure, and the catch here covers anything unexpected.
  void loadWithRetry(window, targetUrl).catch(failStartup)
}

// In dev the vite server may not be listening yet when the shell starts, so
// retry off loadURL's own promise (did-fail-load URL normalization made the
// old event-based guard never match the target URL).
async function loadWithRetry(
  window: BrowserWindow,
  targetUrl: string,
): Promise<void> {
  for (let attempt = 1; attempt <= maxLoadAttempts; attempt += 1) {
    if (window.isDestroyed()) return
    try {
      await window.loadURL(targetUrl)
      return
    } catch (error) {
      if (window.isDestroyed()) return
      if (attempt === maxLoadAttempts) {
        console.error(`yakitori: giving up loading ${targetUrl}`, error)
        throw error
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, loadRetryDelayMs)
      })
    }
  }
}

function failStartup(error: unknown): void {
  console.error("yakitori: startup failed", error)
  if (!testBackground && process.env.CI !== "true" && app.isReady()) {
    dialog.showErrorBox("Yakitori failed to start", formatStartupError(error))
  }
  stopping = true
  // Startup may already have spawned the sidecar (e.g. the window load
  // failed); stop it before exiting so no orphaned server is left behind.
  void (serverProcess?.stop() ?? Promise.resolve())
    .catch((stopError: unknown) => {
      console.error("yakitori: sidecar stop failed", stopError)
    })
    .finally(() => {
      app.exit(1)
    })
}
