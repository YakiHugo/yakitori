import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Worker } from "node:worker_threads"
import { readFailure, UsageFileError } from "./files.ts"
import type { ExternalSourceId } from "./types.ts"
import type {
  ChangedUsageFile,
  WorkerReply,
  WorkerRequest,
} from "./usage-scan-worker.ts"

export async function scanChanges(
  source: ExternalSourceId,
  homeDir: string,
  changes: ChangedUsageFile[],
  signal: AbortSignal,
  receive: (reply: Exclude<WorkerReply, { kind: "done" }>) => void,
) {
  let scratchDir = ""
  let worker: Worker | undefined
  let abort: (() => void) | undefined
  try {
    if (changes.some(({ file }) => file.sqlite)) {
      try {
        scratchDir = await mkdtemp(join(tmpdir(), "yakitori-usage-"))
      } catch (error) {
        const warning = readFailure(error)
        if (warning)
          throw new UsageFileError(
            `Cannot create private SQLite snapshot (${warning})`,
          )
        throw error
      }
    }
    signal.throwIfAborted()
    worker = new Worker(
      new URL(
        import.meta.url.endsWith(".ts")
          ? "./usage-scan-worker.ts"
          : "./usage-scan-worker.js",
        import.meta.url,
      ),
      {
        workerData: {
          source,
          homeDir,
          changes,
          scratchDir,
        } satisfies WorkerRequest,
        execArgv: [],
      },
    )
    const running = worker
    await new Promise<void>((resolve, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener("abort", abort, { once: true })
      running.once("error", (error) => {
        const warning = readFailure(error)
        reject(warning ? new UsageFileError(warning) : error)
      })
      running.once("exit", (code) =>
        reject(new Error(`Usage scanner exited early (${code})`)),
      )
      running.on("message", (reply: WorkerReply) => {
        if (signal.aborted) return
        if (reply.kind === "done") return resolve()
        try {
          receive(reply)
          running.postMessage("committed")
        } catch (error) {
          running.removeAllListeners("message")
          reject(error)
        }
      })
    })
  } finally {
    if (abort) signal.removeEventListener("abort", abort)
    await worker?.terminate()
    if (scratchDir) await rm(scratchDir, { recursive: true, force: true })
  }
}
