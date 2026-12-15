import type { BrowserWindow } from "electron"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { registerClipboardWriter } from "../../src/desktop/clipboard-writer.ts"

type Request = { sender: unknown; senderFrame: unknown }
type Handler = (event: Request, value: unknown) => void
const electron = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  writeText: vi.fn(),
  writeImage: vi.fn(),
  createFromBuffer: vi.fn((buffer: Buffer) => ({
    buffer,
    isEmpty: () => buffer.byteLength === 0,
  })),
}))
vi.mock("electron", () => ({
  clipboard: {
    writeText: electron.writeText,
    writeImage: electron.writeImage,
  },
  nativeImage: {
    createFromBuffer: electron.createFromBuffer,
  },
  ipcMain: {
    handle: (channel: string, handler: Handler) =>
      electron.handlers.set(channel, handler),
  },
}))

beforeEach(() => {
  electron.handlers.clear()
  electron.writeText.mockReset()
  electron.writeImage.mockReset()
  electron.createFromBuffer.mockReset()
  electron.createFromBuffer.mockImplementation((buffer: Buffer) => ({
    buffer,
    isEmpty: () => buffer.byteLength === 0,
  }))
})

function register() {
  const mainFrame = {}
  const webContents = { mainFrame }
  const isDestroyed = vi.fn(() => false)
  registerClipboardWriter({
    webContents,
    isDestroyed,
  } as unknown as BrowserWindow)
  const handler = electron.handlers.get("yakitori:write-clipboard-text")
  const imageHandler = electron.handlers.get("yakitori:write-clipboard-image")
  if (!handler || !imageHandler)
    throw new Error("Clipboard IPC handlers were not registered.")
  return {
    handler,
    imageHandler,
    event: { sender: webContents, senderFrame: mainFrame },
    isDestroyed,
  }
}

describe("trusted desktop clipboard writes", () => {
  it("writes exact Unicode and multiline text from the main GUI frame", () => {
    const { handler, event } = register()
    handler(event, "复制\nconst answer = 42;\n")
    expect(electron.writeText).toHaveBeenCalledWith(
      "复制\nconst answer = 42;\n",
    )
  })

  it("refuses remote browser contents, subframes, and a closed GUI before writing", () => {
    const { handler, event, isDestroyed } = register()
    expect(() => handler({ ...event, sender: {} }, "remote")).toThrow(
      "untrusted frame",
    )
    expect(() => handler({ ...event, senderFrame: {} }, "iframe")).toThrow(
      "untrusted frame",
    )
    expect(() => handler({ ...event, senderFrame: null }, "detached")).toThrow(
      "untrusted frame",
    )
    isDestroyed.mockReturnValue(true)
    expect(() => handler(event, "closed")).toThrow("untrusted frame")
    expect(electron.writeText).not.toHaveBeenCalled()
  })

  it("rejects nontext input and propagates native failure to the caller", () => {
    const { handler, event } = register()
    expect(() => handler(event, { text: "not a string" })).toThrow(
      "must be a string",
    )
    expect(electron.writeText).not.toHaveBeenCalled()
    electron.writeText.mockImplementation(() => {
      throw new Error("Clipboard busy")
    })
    expect(() => handler(event, "retry me")).toThrow("Clipboard busy")
  })

  it("decodes and writes trusted image bytes and rejects untrusted or invalid payloads", () => {
    const { imageHandler, event, isDestroyed } = register()
    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    imageHandler(event, payload)
    expect(electron.createFromBuffer).toHaveBeenCalledTimes(1)
    const created = electron.createFromBuffer.mock.results[0]?.value
    expect(electron.writeImage).toHaveBeenCalledWith(created)

    expect(() => imageHandler({ ...event, sender: {} }, payload)).toThrow(
      "untrusted frame",
    )
    expect(() => imageHandler(event, "not bytes")).toThrow("Uint8Array")
    expect(() => imageHandler(event, new Uint8Array())).toThrow("empty")
    electron.createFromBuffer.mockReturnValueOnce({
      buffer: Buffer.alloc(0),
      isEmpty: () => true,
    })
    expect(() => imageHandler(event, payload)).toThrow("Could not decode")

    isDestroyed.mockReturnValue(true)
    expect(() => imageHandler(event, payload)).toThrow("untrusted frame")
    expect(electron.writeImage).toHaveBeenCalledTimes(1)
  })
})
