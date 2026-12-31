import { randomUUID } from "node:crypto"
import { open, readFile, rename, unlink } from "node:fs/promises"
import { join } from "node:path"
import { isLoopbackHost } from "./cors.ts"

export type ServerOwnerKind = "desktop" | "serve"

export type PersistedServerState = Readonly<{
  schemaVersion: 1
  instanceId: string
  pid: number
  startedAt: string
  endpoint: string
  protocolVersion: number
  serverVersion: string
  owner: ServerOwnerKind
}>

const SERVER_STATE_FILENAME = "server-state.json"

export function serverStatePath(sessionStoreRoot: string): string {
  return join(sessionStoreRoot, SERVER_STATE_FILENAME)
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "EPERM"
    )
  }
}

export async function writePersistedServerState(
  sessionStoreRoot: string,
  state: PersistedServerState,
): Promise<string> {
  const target = serverStatePath(sessionStoreRoot)
  const tempPath = join(
    sessionStoreRoot,
    `.${SERVER_STATE_FILENAME}.${process.pid}.${randomUUID()}.tmp`,
  )
  const file = await open(tempPath, "wx", 0o600)
  try {
    await file.writeFile(`${JSON.stringify(state, null, 2)}\n`, "utf8")
    await file.sync()
  } catch (error) {
    await file.close().catch(() => {})
    await unlink(tempPath).catch(() => {})
    throw error
  }
  await file.close()
  try {
    await rename(tempPath, target)
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
  return target
}

export async function readPersistedServerState(
  sessionStoreRoot: string,
): Promise<PersistedServerState | undefined> {
  let raw: string
  try {
    raw = await readFile(serverStatePath(sessionStoreRoot), "utf8")
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  return parsePersistedServerState(parsed)
}

export async function clearPersistedServerState(
  sessionStoreRoot: string,
  expectedInstanceId?: string,
): Promise<void> {
  const path = serverStatePath(sessionStoreRoot)
  if (expectedInstanceId !== undefined) {
    const current = await readPersistedServerState(sessionStoreRoot)
    if (current !== undefined && current.instanceId !== expectedInstanceId) {
      return
    }
  }
  try {
    await unlink(path)
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      return
    }
    throw error
  }
}

function parsePersistedServerState(
  value: unknown,
): PersistedServerState | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const record = value as Record<string, unknown>
  if (record.schemaVersion !== 1) return undefined
  if (typeof record.instanceId !== "string" || record.instanceId.length === 0)
    return undefined
  if (
    typeof record.pid !== "number" ||
    !Number.isInteger(record.pid) ||
    record.pid <= 0
  )
    return undefined
  if (typeof record.startedAt !== "string" || record.startedAt.length === 0)
    return undefined
  if (typeof record.endpoint !== "string" || !isLoopbackUrl(record.endpoint))
    return undefined
  if (
    typeof record.protocolVersion !== "number" ||
    !Number.isInteger(record.protocolVersion) ||
    record.protocolVersion <= 0
  )
    return undefined
  if (typeof record.serverVersion !== "string") return undefined
  if (record.owner !== "desktop" && record.owner !== "serve") return undefined
  return {
    schemaVersion: 1,
    instanceId: record.instanceId,
    pid: record.pid,
    startedAt: record.startedAt,
    endpoint: record.endpoint,
    protocolVersion: record.protocolVersion,
    serverVersion: record.serverVersion,
    owner: record.owner,
  }
}

function isLoopbackUrl(text: string): boolean {
  try {
    const url = new URL(text)
    if (url.protocol !== "http:" && url.protocol !== "ws:") return false
    return isLoopbackHost(url.hostname)
  } catch {
    return false
  }
}
