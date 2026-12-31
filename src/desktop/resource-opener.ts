import { type BrowserWindow, ipcMain, shell } from "electron"
import {
  resolveOpenableWorkspaceFile,
  resolvePreviewableWorkspaceFile,
} from "./resource-path.ts"

const openFileChannel = "yakitori:open-file"
const previewFileChannel = "yakitori:preview-file"
const openUrlChannel = "yakitori:open-url"

export function registerResourceOpener(
  workspace: string,
  trustedWindow: BrowserWindow,
  origin: string,
): void {
  const trusted = (event: Electron.IpcMainInvokeEvent) => {
    requireTrustedSender(event.sender, event.senderFrame, trustedWindow)
    if (!event.senderFrame || new URL(event.senderFrame.url).origin !== origin)
      throw new Error("Refusing a resource request from an untrusted origin.")
  }
  ipcMain.handle(openFileChannel, async (event, input: unknown) => {
    trusted(event)
    const request = requireFileRequest(input)
    // Absolute links open tabs rooted at their containing directory, which
    // need not be a registered project or the startup workspace.
    const targetPath = await resolveOpenableWorkspaceFile(
      request.workspaceRoot ?? workspace,
      request.path,
    )
    trusted(event)
    const error = await shell.openPath(targetPath)
    if (error !== "") throw new Error(error)
  })

  if (process.platform === "darwin") {
    ipcMain.handle(previewFileChannel, async (event, input: unknown) => {
      trusted(event)
      const { workspaceRoot, path } = requireFileRequest(input)
      if (workspaceRoot === undefined)
        throw new TypeError("File previews require a workspace root.")
      const targetPath = await resolvePreviewableWorkspaceFile(
        workspaceRoot,
        path,
      )
      trusted(event)
      trustedWindow.previewFile(targetPath)
    })
  }

  ipcMain.handle(openUrlChannel, async (event, input: unknown) => {
    trusted(event)
    const url = requireHttpUrl(input)
    await shell.openExternal(url.href)
  })
}

export function requireTrustedSender(
  sender: Electron.WebContents,
  senderFrame: Electron.WebFrameMain | null,
  trustedWindow: BrowserWindow,
): void {
  if (
    trustedWindow.isDestroyed() ||
    sender !== trustedWindow.webContents ||
    senderFrame !== trustedWindow.webContents.mainFrame
  ) {
    throw new Error("Refusing a resource request from an untrusted frame.")
  }
}

function requireFileRequest(input: unknown): {
  readonly path: string
  readonly line?: number
  readonly workspaceRoot?: string
} {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input) ||
    !("path" in input) ||
    typeof input.path !== "string" ||
    input.path.length === 0
  ) {
    throw new TypeError("File open request requires a path.")
  }
  if (
    "line" in input &&
    input.line !== undefined &&
    (!Number.isInteger(input.line) || (input.line as number) < 1)
  ) {
    throw new TypeError("File open request line must be a positive integer.")
  }
  if (
    "workspaceRoot" in input &&
    input.workspaceRoot !== undefined &&
    (typeof input.workspaceRoot !== "string" ||
      input.workspaceRoot.length === 0)
  ) {
    throw new TypeError("File open request workspace root must not be empty.")
  }
  return {
    path: input.path,
    ...("line" in input && typeof input.line === "number"
      ? { line: input.line }
      : {}),
    ...("workspaceRoot" in input && typeof input.workspaceRoot === "string"
      ? { workspaceRoot: input.workspaceRoot }
      : {}),
  }
}

function requireHttpUrl(input: unknown): URL {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input) ||
    !("url" in input) ||
    typeof input.url !== "string"
  ) {
    throw new TypeError("URL open request requires a URL.")
  }
  const url = new URL(input.url)
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only HTTP(S) URLs can be opened.")
  }
  return url
}
