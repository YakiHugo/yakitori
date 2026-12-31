import { randomUUID } from "node:crypto"
import { mkdir, open, readFile } from "node:fs/promises"
import { join } from "node:path"
import { flock } from "fs-ext"

export type RuntimeLockMode = "starting" | "listening" | "draining" | "private"

export type RuntimeLock = {
  readonly path: string
  readonly ownerPid: number
  readonly startedAt: string
  readonly token: string
  readonly mode: RuntimeLockMode
  setMode(mode: RuntimeLockMode): Promise<void>
  release(): Promise<void>
}

export type RuntimeLockInfo = {
  readonly ownerPid: number
  readonly startedAt: string
  readonly token: string
  readonly mode: RuntimeLockMode | undefined
}

export class RuntimeLockHeldError extends Error {
  readonly path: string
  readonly ownerPid: number | undefined
  readonly startedAt: string | undefined
  readonly token: string | undefined
  readonly mode: RuntimeLockMode | undefined

  constructor(path: string, existing?: RuntimeLockInfo) {
    super(
      existing === undefined
        ? "Runtime lock is held by another live process."
        : `Runtime lock is held by live process ${existing.ownerPid} (started ${existing.startedAt}).`,
    )
    this.name = "RuntimeLockHeldError"
    this.path = path
    this.ownerPid = existing?.ownerPid
    this.startedAt = existing?.startedAt
    this.token = existing?.token
    this.mode = existing?.mode
  }
}

export async function acquireRuntimeLock(
  storeDir: string,
  options: { readonly pid?: number; readonly mode?: RuntimeLockMode } = {},
): Promise<RuntimeLock> {
  await mkdir(storeDir, { recursive: true })
  const path = join(storeDir, "runtime.lock")
  const ownerPid = options.pid ?? process.pid
  const startedAt = new Date().toISOString()
  const token = randomUUID()
  let currentMode: RuntimeLockMode = options.mode ?? "starting"
  const file = await open(path, "a+", 0o600)

  try {
    await flockPromise(file.fd, "exnb")
  } catch (error) {
    await file.close()
    if (!isLockConflict(error)) throw error
    const existing = await readRuntimeLockFile(path)
    throw new RuntimeLockHeldError(path, existing)
  }

  async function writeMetadata(mode: RuntimeLockMode): Promise<void> {
    await file.truncate(0)
    await file.write(`${ownerPid}\n${startedAt}\n${token}\n${mode}\n`, 0, "utf8")
    await file.sync()
    currentMode = mode
  }

  try {
    await writeMetadata(currentMode)
  } catch (error) {
    try {
      await flockPromise(file.fd, "un")
    } finally {
      await file.close()
    }
    throw error
  }

  let released = false
  return {
    path,
    ownerPid,
    startedAt,
    token,
    get mode() {
      return currentMode
    },
    async setMode(mode) {
      if (released || mode === currentMode) return
      await writeMetadata(mode)
    },
    async release() {
      if (released) return
      released = true
      try {
        await flockPromise(file.fd, "un")
      } finally {
        await file.close()
      }
    },
  }
}

export function readRuntimeLock(
  storeDir: string,
): Promise<RuntimeLockInfo | undefined> {
  return readRuntimeLockFile(join(storeDir, "runtime.lock"))
}

async function readRuntimeLockFile(
  path: string,
): Promise<RuntimeLockInfo | undefined> {
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch {
    return undefined
  }
  const [pidText, startedAt, token, modeText] = text.split("\n")
  const ownerPid = Number(pidText)
  if (!Number.isInteger(ownerPid) || ownerPid <= 0 || !startedAt || !token) {
    return undefined
  }
  const mode = parseRuntimeLockMode(modeText)
  return { ownerPid, startedAt, token, mode }
}

function parseRuntimeLockMode(
  value: string | undefined,
): RuntimeLockMode | undefined {
  if (
    value === "starting" ||
    value === "listening" ||
    value === "draining" ||
    value === "private"
  ) {
    return value
  }
  return undefined
}

function flockPromise(
  fileDescriptor: number,
  operation: "exnb" | "un",
): Promise<void> {
  return new Promise((resolve, reject) => {
    flock(fileDescriptor, operation, (error) => {
      if (error === null) resolve()
      else reject(error)
    })
  })
}

function isLockConflict(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    ((error as NodeJS.ErrnoException).code === "EAGAIN" ||
      (error as NodeJS.ErrnoException).code === "EWOULDBLOCK")
  )
}
