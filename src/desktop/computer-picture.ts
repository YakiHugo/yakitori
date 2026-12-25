import { type BrowserWindow, screen } from "electron"

// The opener renders into an inert document. Never give a popup the desktop
// preload, accept caller-supplied window options or allow a second navigation.
export function registerComputerPicture(main: BrowserWindow, origin: string) {
  const url = new URL("/computer-picture.html", origin).href
  const contents = main.webContents
  let picture: BrowserWindow | undefined
  contents.setWindowOpenHandler((request) => {
    if (
      request.url !== url ||
      request.frameName !== "yakitori-computer-picture" ||
      request.postBody ||
      request.features ||
      picture ||
      new URL(contents.getURL()).origin !== origin
    )
      return { action: "deny" }

    const { workArea } = screen.getDisplayMatching(main.getBounds())
    const width = 420
    const height = 300
    return {
      action: "allow",
      overrideBrowserWindowOptions: {
        width,
        height,
        x: workArea.x + workArea.width - width - 20,
        y: workArea.y + workArea.height - height - 20,
        minWidth: 240,
        minHeight: 150,
        show: false,
        frame: false,
        skipTaskbar: true,
        fullscreenable: false,
        minimizable: false,
        backgroundColor: "#18191b",
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      },
    }
  })

  contents.on("did-create-window", (child) => {
    picture = child
    child.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
    // Electron emits will-navigate for window.open's own initial request too.
    child.webContents.on("will-navigate", (event) => {
      if (event.url !== url || child.webContents.getURL()) event.preventDefault()
    })
    child.webContents.on("will-redirect", (event) => event.preventDefault())
    child.webContents.once("did-fail-load", () => child.destroy())
    child.setAlwaysOnTop(true, "floating")
    if (process.platform === "darwin")
      child.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      })
    child.once("ready-to-show", () => child.showInactive())
    // The opener owns the RPC and React tree even when occluded by other apps.
    const throttling = contents.getBackgroundThrottling()
    contents.setBackgroundThrottling(false)
    child.once("closed", () => {
      picture = undefined
      if (!contents.isDestroyed()) contents.setBackgroundThrottling(throttling)
    })
  })
  contents.on("render-process-gone", () => picture?.destroy())
  contents.on("did-start-navigation", (event) => {
    if (event.isMainFrame && !event.isSameDocument) picture?.destroy()
  })
}
