import { readFileSync } from "node:fs"
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runInNewContext } from "node:vm"
import type { BrowserWindow } from "electron"
import { afterEach, expect, it, vi } from "vitest"
import { registerResourceOpener } from "../../src/desktop/resource-opener.ts"

type Sender = { sender: unknown; senderFrame: unknown }
type Handler = (event: Sender, input: unknown) => Promise<void>
const handlers = vi.hoisted(() => new Map<string, Handler>())
const openPath = vi.hoisted(() => vi.fn(async (_path: string) => ""))
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: Handler) =>
      handlers.set(channel, handler),
  },
  shell: { openPath },
}))

const preload = readFileSync(
  new URL("../../src/desktop/preload.cjs", import.meta.url),
  "utf8",
)

function register(platform: NodeJS.Platform, workspace: string) {
  const origin = "http://127.0.0.1:4142"
  const webContents = { mainFrame: { url: `${origin}/` } }
  const event: Sender = {
    sender: webContents,
    senderFrame: webContents.mainFrame,
  }
  const previewFile = vi.fn()
  const window = { webContents, isDestroyed: () => false, previewFile }
  const host = process.platform
  try {
    Object.defineProperty(process, "platform", { value: platform })
    registerResourceOpener(
      workspace,
      window as unknown as BrowserWindow,
      origin,
    )
  } finally {
    Object.defineProperty(process, "platform", { value: host })
  }

  let bridge: YakitoriDesktopBridge | undefined
  runInNewContext(preload, {
    process: { platform },
    require: () => ({
      contextBridge: {
        exposeInMainWorld(name: string, api: YakitoriDesktopBridge) {
          if (name === "yakitoriDesktop") bridge = api
        },
      },
      ipcRenderer: {
        invoke(channel: string, input: unknown) {
          const handler = handlers.get(channel)
          if (!handler) throw new Error(`Missing handler for ${channel}`)
          return handler(event, input)
        },
      },
    }),
  })
  if (!bridge) throw new Error("Missing desktop bridge")
  return { bridge, previewFile, event, webContents }
}

afterEach(() => handlers.clear())

it("omits Quick Look in both processes outside macOS", () => {
  const { bridge } = register("linux", tmpdir())
  expect(bridge.previewFile).toBeUndefined()
  expect(handlers.has("yakitori:preview-file")).toBe(false)
})

it("only hands local documents to the shell for the still-trusted app page", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-open-"))
  try {
    const workspaceRoot = join(root, "project")
    await mkdir(workspaceRoot)
    const document = join(workspaceRoot, "document.txt")
    await writeFile(document, "document")
    await writeFile(join(workspaceRoot, "profile.Terminal"), "profile")
    await symlink("profile.Terminal", join(workspaceRoot, "alias.txt"))
    await writeFile(join(workspaceRoot, "link.webloc"), "link")
    const { bridge, webContents } = register("darwin", join(root, "startup"))
    const input = { workspaceRoot, path: "document.txt" }
    for (const path of ["alias.txt", "link.webloc"])
      await expect(bridge.openFile({ workspaceRoot, path })).rejects.toThrow(
        "cannot be opened externally",
      )

    const pending = bridge.openFile(input)
    const trustedUrl = webContents.mainFrame.url
    webContents.mainFrame.url = "https://example.org/"
    await expect(pending).rejects.toThrow("untrusted origin")
    await expect(bridge.openFile(input)).rejects.toThrow("untrusted origin")
    expect(openPath).not.toHaveBeenCalled()

    webContents.mainFrame.url = trustedUrl
    await bridge.openFile(input)
    expect(openPath).toHaveBeenCalledExactlyOnceWith(await realpath(document))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it("only previews an explicit workspace file for the still-trusted main frame", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-preview-"))
  try {
    const workspaceRoot = join(root, "project")
    const document = join(workspaceRoot, "document.txt")
    await mkdir(join(workspaceRoot, ".git"), { recursive: true })
    await writeFile(document, "document")
    await writeFile(join(workspaceRoot, ".git", "config"), "private")
    await writeFile(join(root, "outside.txt"), "outside")
    await writeFile(join(workspaceRoot, "setup.pkg"), "installer")
    await symlink(document, join(workspaceRoot, "alias.txt"))
    await symlink(document, join(workspaceRoot, ".git", "alias.txt"))
    await symlink(".git/config", join(workspaceRoot, "config.txt"))
    await symlink("../outside.txt", join(workspaceRoot, "outside.txt"))

    const { bridge, previewFile, event, webContents } = register("darwin", root)
    const preview = bridge.previewFile
    const handler = handlers.get("yakitori:preview-file")
    if (!preview || !handler) throw new Error("Missing Quick Look bridge")
    await expect(handler(event, { path: "outside.txt" })).rejects.toThrow(
      "workspace root",
    )
    for (const [path, reason] of [
      ["../outside.txt", "within the workspace"],
      ["outside.txt", "within the workspace"],
      [".git/config", "Git internal files"],
      [".git/alias.txt", "Git internal files"],
      ["config.txt", "Git internal files"],
      ["setup.pkg", "Executable files"],
      [".", "regular file"],
    ] as const) {
      await expect(preview({ workspaceRoot, path })).rejects.toThrow(reason)
    }

    const input = { workspaceRoot, path: "alias.txt" }
    for (const sender of [
      { ...event, sender: {} },
      { ...event, senderFrame: {} },
    ]) {
      await expect(handler(sender, input)).rejects.toThrow("untrusted frame")
    }
    const pending = preview(input)
    webContents.mainFrame = { ...webContents.mainFrame }
    await expect(pending).rejects.toThrow("untrusted frame")
    expect(previewFile).not.toHaveBeenCalled()

    event.senderFrame = webContents.mainFrame
    await preview(input)
    expect(previewFile).toHaveBeenCalledExactlyOnceWith(
      await realpath(document),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
