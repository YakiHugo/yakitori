import { once } from "node:events"
import { parentPort, workerData } from "node:worker_threads"
import type { UsageRecordSession } from "../records.ts"
import { fileSignature, readFailure, UsageFileError } from "./files.ts"
import { externalAdapters } from "./index.ts"
import type { ExternalSourceId, UsageFile } from "./types.ts"

export type ChangedUsageFile = {
  file: UsageFile
  signature: NonNullable<Awaited<ReturnType<typeof fileSignature>>>
}
export type WorkerRequest = {
  source: ExternalSourceId
  homeDir: string
  scratchDir: string
  changes: ChangedUsageFile[]
}
export type WorkerReply =
  | { kind: "file"; change: ChangedUsageFile; sessions: UsageRecordSession[] }
  | { kind: "warning"; path: string; warning: string }
  | { kind: "done" }

const request: WorkerRequest = workerData
const adapter = externalAdapters[request.source](request.homeDir)
const signal = new AbortController().signal
if (!parentPort) throw new Error("Usage scan requires a worker message port")
const port = parentPort
async function publish(reply: Exclude<WorkerReply, { kind: "done" }>) {
  // Backpressure across the worker boundary: only one file can await commit.
  const committed = once(port, "message")
  port.postMessage(reply)
  await committed
}
for (const change of request.changes) {
  const { file, signature } = change
  try {
    const sessions = await adapter.parse(file, signal, request.scratchDir)
    const after = await fileSignature(file, signal)
    if (
      !after ||
      after.mtimeMs !== signature.mtimeMs ||
      after.size !== signature.size ||
      after.wal !== signature.wal
    )
      throw new UsageFileError("File changed during scan")
    await publish({ kind: "file", change, sessions })
  } catch (error) {
    const warning = readFailure(error)
    if (!warning) throw error
    await publish({ kind: "warning", path: file.path, warning })
  }
}
port.postMessage({ kind: "done" } satisfies WorkerReply)
