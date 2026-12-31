import { spawn } from "node:child_process"
import { rgPath } from "@vscode/ripgrep"

export function normalizeRipgrepPath(path: string): string {
  const normalized =
    process.platform === "win32" ? path.replaceAll("\\", "/") : path
  return normalized.replace(/^\.\//u, "")
}

export type RipgrepRecordStopReason =
  | "aborted"
  | "consumer_limit"
  | "raw_byte_limit"
  | "record_byte_limit"
  | "timeout"

export type RipgrepRecordResult =
  | {
      readonly ok: true
      readonly stopReason?: RipgrepRecordStopReason
    }
  | { readonly ok: false; readonly message: string }

export async function runRipgrepRecords(
  args: readonly string[],
  input: Readonly<{
    cwd: string
    signal?: AbortSignal
    timeoutMs: number
    maxBytes: number
    maxRecordBytes: number
    delimiter: "newline" | "null" | "filename_count"
    onRecord: (record: string) => boolean
  }>,
): Promise<RipgrepRecordResult> {
  return new Promise((resolve) => {
    // Search owns its executable, independent of the desktop's PATH or the
    // user's shell. Keep the package external and unpacked in desktop builds.
    const child = spawn(rgPath, args, {
      cwd: input.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const delimiter = input.delimiter === "newline" ? 0x0a : 0x00
    const stderr: Buffer[] = []
    let stderrBytes = 0
    let pending = Buffer.alloc(0)
    let bytes = 0
    let settled = false
    let stopReason: RipgrepRecordStopReason | undefined

    const stop = (reason: RipgrepRecordStopReason) => {
      if (stopReason !== undefined) return
      stopReason = reason
      child.kill()
    }
    const consume = (chunk: Buffer) => {
      if (stopReason !== undefined) return
      const remaining = input.maxBytes - bytes
      const accepted = chunk.subarray(0, Math.max(0, remaining))
      bytes += accepted.byteLength
      pending = Buffer.concat([pending, accepted])

      // Count output uses filename NUL count LF; filenames may themselves
      // contain LF. Only look for the count terminator after its NUL boundary.
      const recordBoundary = () =>
        input.delimiter === "filename_count"
          ? pending.indexOf(0x00) < 0
            ? -1
            : pending.indexOf(0x0a, pending.indexOf(0x00) + 1)
          : pending.indexOf(delimiter)
      let boundary = recordBoundary()
      while (boundary >= 0 && stopReason === undefined) {
        if (boundary > input.maxRecordBytes) {
          stop("record_byte_limit")
          return
        }
        const record = pending.subarray(0, boundary).toString("utf8")
        pending = pending.subarray(boundary + 1)
        if (!input.onRecord(record)) {
          stop("consumer_limit")
          return
        }
        boundary = recordBoundary()
      }
      if (pending.byteLength > input.maxRecordBytes) {
        stop("record_byte_limit")
      } else if (accepted.byteLength < chunk.byteLength) {
        stop("raw_byte_limit")
      }
    }
    const abort = () => stop("aborted")
    const timer = setTimeout(() => stop("timeout"), input.timeoutMs)
    input.signal?.addEventListener("abort", abort, { once: true })
    if (input.signal?.aborted === true) abort()

    child.stdout.on("data", consume)
    child.stderr.on("data", (chunk: Buffer) => {
      const remaining = 64 * 1024 - stderrBytes
      if (remaining <= 0) return
      const accepted = chunk.subarray(0, remaining)
      stderr.push(accepted)
      stderrBytes += accepted.byteLength
    })
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      input.signal?.removeEventListener("abort", abort)
      resolve({
        ok: false,
        message: `Could not launch ripgrep at ${rgPath}${error.code === undefined ? "" : ` (${error.code})`}: ${error.message}`,
      })
    })
    child.on("close", (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      input.signal?.removeEventListener("abort", abort)
      if (stopReason !== undefined) {
        resolve({ ok: true, stopReason })
        return
      }
      if (pending.byteLength > 0) {
        if (pending.byteLength > input.maxRecordBytes) {
          resolve({ ok: true, stopReason: "record_byte_limit" })
          return
        }
        input.onRecord(pending.toString("utf8"))
      }
      if (code === 0 || code === 1) {
        resolve({ ok: true })
        return
      }
      const detail = Buffer.concat(stderr).toString("utf8").trim()
      resolve({
        ok: false,
        message:
          detail.length === 0 ? `ripgrep exited with code ${code}.` : detail,
      })
    })
  })
}
