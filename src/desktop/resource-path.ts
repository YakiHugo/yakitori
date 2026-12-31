import { realpath, stat } from "node:fs/promises"
import path from "node:path"

const executableExtensions = new Set([
  ".app",
  ".bat",
  ".cmd",
  ".com",
  ".command",
  ".desktop",
  ".dmg",
  ".exe",
  ".msi",
  ".pkg",
  ".ps1",
  ".scr",
])

// LaunchServices can dispatch scripts, profiles or URLs without an executable
// bit. Quick Look does not invoke the file's default handler.
const externalLaunchExtensions = new Set([
  ".applescript",
  ".fileloc",
  ".inetloc",
  ".jar",
  ".mobileconfig",
  ".scpt",
  ".shortcut",
  ".terminal",
  ".webloc",
  ".workflow",
])

export async function resolvePreviewableWorkspaceFile(
  workspace: string,
  requestedPath: string,
): Promise<string> {
  // Check both names: a symlink can lead into or out of Git metadata.
  requireWithinWorkspace(workspace, path.resolve(workspace, requestedPath))
  rejectGitPath(workspace)
  rejectGitPath(requestedPath)
  const targetPath = await resolveWorkspaceFile(workspace, requestedPath)
  rejectGitPath(targetPath)
  return targetPath
}

function rejectGitPath(filePath: string): void {
  if (filePath.toLowerCase().split(path.sep).includes(".git"))
    throw new Error("Git internal files cannot be previewed.")
}

export async function resolveOpenableWorkspaceFile(
  workspace: string,
  requestedPath: string,
): Promise<string> {
  const targetPath = await resolveWorkspaceFile(workspace, requestedPath)
  if (externalLaunchExtensions.has(path.extname(targetPath).toLowerCase()))
    throw new Error("This file type cannot be opened externally.")
  return targetPath
}

async function resolveWorkspaceFile(
  workspace: string,
  requestedPath: string,
): Promise<string> {
  if (!path.isAbsolute(workspace) || !(await stat(workspace)).isDirectory())
    throw new TypeError(
      "File requests require an absolute workspace directory.",
    )
  const workspacePath = await realpath(workspace)
  const targetPath = await realpath(
    path.isAbsolute(requestedPath)
      ? requestedPath
      : path.resolve(workspacePath, requestedPath),
  )
  requireWithinWorkspace(workspacePath, targetPath)

  const metadata = await stat(targetPath)
  if (!metadata.isFile()) {
    throw new Error("File open requests require a regular file.")
  }

  // shell.openPath delegates to the OS default handler. Keep this bridge a
  // file-viewing boundary instead of allowing model-authored links to launch
  // executable files or installers.
  if (
    (metadata.mode & 0o111) !== 0 ||
    executableExtensions.has(path.extname(targetPath).toLowerCase())
  ) {
    throw new Error("Executable files cannot be opened from the transcript.")
  }
  return targetPath
}

function requireWithinWorkspace(
  workspacePath: string,
  targetPath: string,
): void {
  const relative = path.relative(workspacePath, targetPath)
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error("File open requests must stay within the workspace.")
  }
}
