import { type BrowserWindow, clipboard, ipcMain, nativeImage } from "electron"
import { requireTrustedSender } from "./resource-opener.ts"

const MAX_CLIPBOARD_IMAGE_BYTES = 50_000_000

export function registerClipboardWriter(trustedWindow: BrowserWindow): void {
  ipcMain.handle("yakitori:write-clipboard-text", (event, text: unknown) => {
    requireTrustedSender(event.sender, event.senderFrame, trustedWindow)
    if (typeof text !== "string")
      throw new TypeError("Clipboard text must be a string.")
    clipboard.writeText(text)
  })
  ipcMain.handle("yakitori:write-clipboard-image", (event, data: unknown) => {
    requireTrustedSender(event.sender, event.senderFrame, trustedWindow)
    if (!(data instanceof Uint8Array))
      throw new TypeError("Clipboard image data must be a Uint8Array.")
    if (data.byteLength === 0 || data.byteLength > MAX_CLIPBOARD_IMAGE_BYTES)
      throw new RangeError("Clipboard image data is empty or exceeds 50 MB.")
    const image = nativeImage.createFromBuffer(
      Buffer.from(data.buffer, data.byteOffset, data.byteLength),
    )
    if (image.isEmpty())
      throw new Error("Could not decode image for clipboard.")
    clipboard.writeImage(image)
  })
}
