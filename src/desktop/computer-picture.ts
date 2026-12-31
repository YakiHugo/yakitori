import { type BrowserWindow, screen } from "electron"
import { computerPictureSizes } from "../protocol/preferences.ts"

// The opener renders into an inert document. Never give a popup the desktop
// preload, accept caller-supplied window options or allow a second navigation.
export function registerComputerPicture(main: BrowserWindow, origin: string) {
  const url = new URL("/computer-picture.html", origin).href
  const contents = main.webContents
  let picture: BrowserWindow | undefined
  contents.setWindowOpenHandler((request) => {
    const large = request.frameName === "yakitori-computer-picture-large"
    if (
      request.url !== url ||
      (!large && request.frameName !== "yakitori-computer-picture") ||
      request.postBody ||
      request.features ||
      picture ||
      new URL(contents.getURL()).origin !== origin
    )
      return { action: "deny" }

    const { workArea } = screen.getDisplayMatching(main.getBounds())
    const { width, height } = large
      ? computerPictureSizes.large
      : computerPictureSizes.small
    return {
      action: "allow",
      overrideBrowserWindowOptions: {
        width,
        height,
        x: workArea.x + workArea.width - width - 20,
        y: workArea.y + workArea.height - height - 20,
        minWidth: computerPictureSizes.small.width,
        minHeight: computerPictureSizes.small.height,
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
    // Preserve the nearest corner when expanding a picture placed by a screen edge.
    child.webContents.on(
      "content-bounds-updated",
      (event, { width, height }) => {
        event.preventDefault()
        if (
          !Object.values(computerPictureSizes).some(
            (size) => size.width === width && size.height === height,
          )
        )
          return
        const bounds = child.getBounds()
        const { workArea } = screen.getDisplayMatching(bounds)
        const right =
          bounds.x + bounds.width / 2 > workArea.x + workArea.width / 2
        const bottom =
          bounds.y + bounds.height / 2 > workArea.y + workArea.height / 2
        const x = bounds.x + (right ? bounds.width - width : 0)
        const y = bounds.y + (bottom ? bounds.height - height : 0)
        child.setBounds({
          width,
          height,
          x: Math.max(
            workArea.x,
            Math.min(x, workArea.x + workArea.width - width),
          ),
          y: Math.max(
            workArea.y,
            Math.min(y, workArea.y + workArea.height - height),
          ),
        })
      },
    )
    // Electron emits will-navigate for window.open's own initial request too.
    child.webContents.on("will-navigate", (event) => {
      if (event.url !== url || child.webContents.getURL())
        event.preventDefault()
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
