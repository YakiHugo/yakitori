// Electron denies renderer permission requests, including the web Clipboard
// API. Only the trusted GUI preload exposes the native write-only operations.
export async function writeClipboardText(text: string): Promise<void> {
  if (window.yakitoriDesktop !== undefined) {
    await window.yakitoriDesktop.writeClipboardText(text)
    return
  }
  if (navigator.clipboard?.writeText === undefined)
    throw new Error("Clipboard is unavailable in this browser.")
  await navigator.clipboard.writeText(text)
}

export async function writeClipboardImage(
  pngBlob: Blob | Promise<Blob>,
): Promise<void> {
  if (window.yakitoriDesktop !== undefined) {
    if (window.yakitoriDesktop.writeClipboardImage === undefined)
      throw new Error("Image clipboard is unavailable.")
    const blob = await pngBlob
    await window.yakitoriDesktop.writeClipboardImage(
      new Uint8Array(await blob.arrayBuffer()),
    )
    return
  }
  if (
    navigator.clipboard?.write === undefined ||
    typeof ClipboardItem === "undefined"
  )
    throw new Error("Image clipboard is unavailable in this browser.")
  await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })])
}
