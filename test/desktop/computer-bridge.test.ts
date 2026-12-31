import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type BrowserWindow, shell } from "electron"
import { expect, it, vi } from "vitest"
import { registerComputerPicture } from "../../src/desktop/computer-picture.ts"
import { registerComputerPrivacy } from "../../src/desktop/computer-privacy.ts"

vi.mock("electron", () => ({
  shell: { openExternal: vi.fn(), showItemInFolder: vi.fn() },
  screen: {
    getDisplayMatching: () => ({
      workArea: { x: 0, y: 0, width: 1280, height: 720 },
    }),
  },
}))

const origin = "http://127.0.0.1:4142"

it("restricts Computer privacy actions to the GUI, fixed panes and local bundle", ({
  onTestFinished,
}) => {
  const directory = mkdtempSync(join(tmpdir(), "yakitori-computer-"))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const bundle = join(directory, "Yakitori Computer.app")
  const mainFrame = { url: origin }
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const ipc = { handle: handlers.set.bind(handlers) }
  const webContents = { mainFrame, ipc }
  const window = { webContents, isDestroyed: () => false }
  registerComputerPrivacy(window as unknown as BrowserWindow, bundle, origin)
  const privacy = handlers.get("yakitori:computer-privacy")
  const reveal = handlers.get("yakitori:computer-reveal-helper")
  if (!privacy || !reveal) throw new Error("Missing Computer IPC handlers")
  const event = { sender: webContents, senderFrame: mainFrame }
  expect(() => privacy(event, "https://untrusted.example")).toThrow(TypeError)
  expect(() => reveal(event)).toThrow("unavailable")
  mkdirSync(bundle)
  expect(() => reveal({ ...event, senderFrame: {} })).toThrow("untrusted frame")
  mainFrame.url = "https://untrusted.example"
  expect(() => privacy(event, "accessibility")).toThrow("untrusted origin")
  expect(shell.openExternal).not.toHaveBeenCalled()
  expect(shell.showItemInFolder).not.toHaveBeenCalled()
  mainFrame.url = origin
  privacy(event, "accessibility")
  privacy(event, "screenRecording")
  const settings = "x-apple.systempreferences:com.apple.preference.security?"
  expect(shell.openExternal).toHaveBeenCalledWith(
    `${settings}Privacy_Accessibility`,
  )
  expect(shell.openExternal).toHaveBeenCalledWith(
    `${settings}Privacy_ScreenCapture`,
  )
  reveal(event, "/untrusted.app")
  expect(shell.showItemInFolder).toHaveBeenCalledWith(bundle)
})

it("only opens the two named picture sizes without renderer window options", () => {
  const webContents = Object.assign(new EventEmitter(), {
    getURL: () => origin,
    setWindowOpenHandler: vi.fn(),
  })
  const window = { webContents, getBounds: () => ({}) }
  registerComputerPicture(window as unknown as BrowserWindow, origin)
  const open = webContents.setWindowOpenHandler.mock.calls[0]?.[0]
  const url = `${origin}/computer-picture.html`
  const frameName = "yakitori-computer-picture"
  const large = `${frameName}-large`
  expect(open({ url, frameName })).toMatchObject({
    action: "allow",
    overrideBrowserWindowOptions: { width: 240, height: 150 },
  })
  expect(open({ url, frameName: large })).toMatchObject({
    action: "allow",
    overrideBrowserWindowOptions: { width: 420, height: 300 },
  })
  expect(open({ url, frameName: `${large}r` })).toEqual({ action: "deny" })
  expect(open({ url, frameName: large, features: "width=900" })).toEqual({
    action: "deny",
  })
})
