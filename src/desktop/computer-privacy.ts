import { lstatSync } from "node:fs"
import { type BrowserWindow, shell } from "electron"
import { requireTrustedSender } from "./resource-opener.ts"

export function registerComputerPrivacy(
  window: BrowserWindow,
  bundle: string,
  origin: string,
): void {
  const trusted = (event: Electron.IpcMainInvokeEvent) => {
    requireTrustedSender(event.sender, event.senderFrame, window)
    if (!event.senderFrame || new URL(event.senderFrame.url).origin !== origin)
      throw new Error("Refusing a Computer request from an untrusted origin.")
  }
  const { ipc } = window.webContents
  ipc.handle("yakitori:computer-privacy", (event, permission: unknown) => {
    trusted(event)
    if (permission !== "accessibility" && permission !== "screenRecording")
      throw new TypeError("Unknown Computer permission.")
    const pane =
      permission === "accessibility"
        ? "Privacy_Accessibility"
        : "Privacy_ScreenCapture"
    return shell.openExternal(
      `x-apple.systempreferences:com.apple.preference.security?${pane}`,
    )
  })
  ipc.handle("yakitori:computer-reveal-helper", (event) => {
    trusted(event)
    if (!lstatSync(bundle, { throwIfNoEntry: false })?.isDirectory())
      throw new Error("Yakitori Computer.app is unavailable.")
    shell.showItemInFolder(bundle)
  })
}
