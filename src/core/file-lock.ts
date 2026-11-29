import { type FileHandle, open, readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { flock } from "fs-ext"

export type OwnedFileLock = {
  readonly path: string
  readonly file: FileHandle
  readonly removeOnRelease: boolean
  released: boolean
}

export async function acquireOwnedLock(
  path: string,
  conflictMessage: string,
  removeOnRelease = false,
  waitForOwnership = false,
): Promise<OwnedFileLock> {
  const file = await open(path, "a+")
  try {
    await flockPromise(file.fd, waitForOwnership ? "ex" : "exnb")
    return { path, file, removeOnRelease, released: false }
  } catch (error) {
    await file.close()
    if (isLockConflict(error)) throw new Error(conflictMessage)
    throw error
  }
}

export async function lockPathIsHeld(path: string): Promise<boolean> {
  const file = await open(path, "a+")
  try {
    await flockPromise(file.fd, "exnb")
    await flockPromise(file.fd, "un")
    return false
  } catch (error) {
    if (isLockConflict(error)) return true
    throw error
  } finally {
    await file.close()
  }
}

export async function hasAnyLiveLock(directory: string): Promise<boolean> {
  for (const file of await readdir(directory)) {
    if (!file.endsWith(".lock")) continue
    if (await lockPathIsHeld(join(directory, file))) return true
  }
  return false
}

export async function releaseOwnedLock(lock: OwnedFileLock): Promise<void> {
  if (!lock.released) {
    try {
      await flockPromise(lock.file.fd, "un")
    } finally {
      lock.released = true
      await lock.file.close()
    }
  }
  if (lock.removeOnRelease) await rm(lock.path, { force: true })
}

function flockPromise(
  fileDescriptor: number,
  operation: "ex" | "exnb" | "un",
): Promise<void> {
  return new Promise((resolve, reject) => {
    flock(fileDescriptor, operation, (error) => {
      if (error === null) resolve()
      else reject(error)
    })
  })
}

function isLockConflict(error: unknown): boolean {
  return hasErrorCode(error, "EAGAIN") || hasErrorCode(error, "EWOULDBLOCK")
}

export function hasErrorCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as Error & Readonly<{ code?: string }>).code === code
  )
}
