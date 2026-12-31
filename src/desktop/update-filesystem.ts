import { execFile } from "node:child_process"
import { mkdir, readdir, realpath } from "node:fs/promises"
import { isAbsolute, join, parse, resolve, sep } from "node:path"
import { promisify } from "node:util"

const execute = promisify(execFile)

// The desktop can die before handoff, and the detached installer can still
// be running when the next desktop starts. Each marks the stage before use.
export async function markUpdateOwner(directory: string): Promise<void> {
  await mkdir(join(directory, `.yakitori-owner-${process.pid}`))
}

function hasExited(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    // A reused PID or a permissions failure just defers cleanup.
    return error instanceof Error && "code" in error && error.code === "ESRCH"
  }
}

export async function removeAbandonedUpdates(
  directory: string,
  applicationPath: string,
): Promise<void> {
  if ((await realpath(directory)) !== directory) return
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^build-[a-zA-Z0-9]{6}$/.test(entry.name))
      continue
    const stage = join(directory, entry.name)
    if (
      applicationPath === stage ||
      applicationPath.startsWith(`${stage}${sep}`)
    )
      continue
    try {
      const owners = (await readdir(stage, { withFileTypes: true })).flatMap(
        (file) => {
          const match = /^\.yakitori-owner-([1-9]\d*)$/.exec(file.name)
          return file.isDirectory() && match ? [Number(match[1])] : []
        },
      )
      if (owners.length && owners.every(hasExited))
        await removeUpdateDirectory(stage)
    } catch (error) {
      // An installer may have finished and removed its stage during the scan.
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        continue
      console.error("Could not inspect or remove abandoned update:", error)
    }
  }
}

export async function removeUpdateDirectory(directory: string): Promise<void> {
  if (
    !isAbsolute(directory) ||
    resolve(directory) === parse(resolve(directory)).root
  )
    throw new Error(
      "Update cleanup requires an absolute directory below the filesystem root.",
    )
  // Electron exposes .asar files as virtual directories to fs.lstat. Recursive
  // fs.rm can consequently leave the archive behind and fail with ENOTEMPTY.
  // A native filesystem operation removes the actual bundle files.
  await execute("/bin/rm", ["-rf", "--", directory])
}
