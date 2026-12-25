import { useWorkspaceStore } from "../store/workspace-store.ts"
import type { FileTarget, UrlTarget } from "../tool-presentation.ts"
import { writeClipboardText } from "./clipboard.ts"

type FileLocation = Omit<FileTarget, "kind"> & { endLine?: number }

export function fileActionLabel(path: string, workspaceRoot?: string) {
  return path.startsWith("/") || workspaceRoot ? "Open file" : "Copy path"
}

export async function openFileTarget(
  target: FileLocation,
  workspaceRoot?: string,
  event?: Pick<MouseEvent, "metaKey" | "ctrlKey">,
): Promise<void> {
  if (event?.metaKey || event?.ctrlKey)
    return openFileExternally(target, workspaceRoot)

  const { path, line, endLine } = target
  const range =
    line === undefined
      ? undefined
      : { startLine: line, ...(endLine === undefined ? {} : { endLine }) }
  const workspace = useWorkspaceStore.getState()
  if (path.startsWith("/")) {
    const separator = path.lastIndexOf("/")
    workspace.openFile(
      path.slice(separator + 1),
      path.slice(0, separator) || "/",
      range,
    )
  } else if (workspaceRoot) {
    workspace.openFile(path, workspaceRoot, range)
  } else {
    await copyFilePath(target)
  }
}

export async function openFileExternally(
  target: FileLocation,
  workspaceRoot?: string,
): Promise<void> {
  if (window.yakitoriDesktop !== undefined) {
    await window.yakitoriDesktop.openFile({
      path: target.path,
      ...(target.line === undefined ? {} : { line: target.line }),
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    })
    return
  }
  await copyFilePath(target, workspaceRoot)
}

export async function openUrlTarget(target: UrlTarget): Promise<void> {
  if (window.yakitoriDesktop !== undefined) {
    await window.yakitoriDesktop.openUrl({ url: target.url })
    return
  }
  window.open(target.url, "_blank", "noopener,noreferrer")
}

function copyFilePath({ path, line }: FileLocation, workspaceRoot?: string) {
  const absolute =
    path.startsWith("/") || !workspaceRoot
      ? path
      : `${workspaceRoot.replace(/\/$/, "")}/${path.replace(/^\.\//, "")}`
  return writeClipboardText(
    line === undefined ? absolute : `${absolute}:${line}`,
  )
}
