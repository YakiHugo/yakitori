import { createReadStream } from "node:fs"
import { lstat, readdir } from "node:fs/promises"
import { constants } from "node:os"
import { join } from "node:path"
import { pipeline } from "node:stream/promises"
import type { UsageFile } from "./types.ts"

export class UsageFileError extends Error {}

export function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

// A source warning may reach the UI. Do not copy JSON.parse's input excerpt
// (which may contain a private prompt), or arbitrary transcript text, into it.
export function readFailure(error: unknown): string | undefined {
  if (error instanceof UsageFileError) return error.message
  if (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    if (error.code === "ERR_SQLITE_ERROR") {
      // SQLITE_READONLY_ROLLBACK: the private snapshot caught an active
      // source transaction and would need recovery before it could be read.
      if ("errcode" in error && error.errcode === 776)
        return "SQLite transaction in progress"
      return error.message
    }
    if (
      [
        "ERR_FS_FILE_TOO_LARGE",
        "ERR_STRING_TOO_LONG",
        "ERR_WORKER_OUT_OF_MEMORY",
      ].includes(error.code)
    )
      return error.code
    if (error.code in constants.errno) return error.code
  }
  return undefined
}

export async function directoryEntries(path: string, signal: AbortSignal) {
  signal.throwIfAborted()
  try {
    return await readdir(path, { withFileTypes: true })
  } catch (error) {
    if (missing(error)) return []
    throw error
  }
}

export async function regularFile(path: string, signal: AbortSignal) {
  signal.throwIfAborted()
  try {
    const info = await lstat(path)
    return info.isFile() ? info : undefined
  } catch (error) {
    if (missing(error)) return undefined
    throw error
  }
}

export async function fileSignature(file: UsageFile, signal: AbortSignal) {
  const info = await regularFile(file.path, signal)
  if (!info) return undefined
  const wal = file.sqlite
    ? await regularFile(`${file.path}-wal`, signal)
    : undefined
  return {
    mtimeMs: info.mtimeMs,
    size: info.size,
    wal: wal ? `${wal.mtimeMs}/${wal.size}` : "",
  }
}

export async function discoverJsonl(root: string, signal: AbortSignal) {
  const files: UsageFile[] = []
  // Real project/subagent and year/month/day layouts are shallow. Bound the
  // walk even when a user accidentally points a CLI root at an unrelated tree.
  async function walk(dir: string, remainingDepth: number) {
    for (const entry of await directoryEntries(dir, signal)) {
      const path = join(dir, entry.name)
      if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push({ path })
      if (entry.isDirectory() && remainingDepth > 0)
        await walk(path, remainingDepth - 1)
    }
  }
  await walk(root, 12)
  return files
}

export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined
}

export function count(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : 0
}

export function timestamp(value: unknown): number | undefined {
  const ms = typeof value === "number" ? value : Date.parse(text(value) ?? "")
  return Number.isSafeInteger(ms) && Number.isFinite(new Date(ms).getTime())
    ? ms
    : undefined
}

export function jsonObject(
  value: string,
  where: string,
): Record<string, unknown> {
  let item: unknown
  try {
    item = JSON.parse(value)
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new UsageFileError(`Invalid JSON ${where}`)
    throw error
  }
  if (!item || typeof item !== "object" || Array.isArray(item))
    throw new UsageFileError(`Expected a JSON object ${where}`)
  return item as Record<string, unknown>
}

export async function readJsonl(
  path: string,
  signal: AbortSignal,
  visit: (row: Record<string, unknown>, line: number) => void,
) {
  let line = 0
  let completeRows = 0
  let tail = ""
  await pipeline(
    createReadStream(path, { encoding: "utf8", signal }),
    async function* lines(chunks: AsyncIterable<string>) {
      let fragments: string[] = []
      for await (const chunk of chunks) {
        let start = 0
        for (
          let end = chunk.indexOf("\n");
          end !== -1;
          end = chunk.indexOf("\n", start)
        ) {
          fragments.push(chunk.slice(start, end))
          yield fragments.join("")
          fragments = []
          start = end + 1
        }
        // Large tool payloads can occupy many chunks. Join a line once.
        if (start < chunk.length) fragments.push(chunk.slice(start))
      }
      tail = fragments.join("")
    },
    async (lines) => {
      for await (const value of lines) {
        line++
        if (value.trim()) {
          visit(jsonObject(value, `at line ${line}`), line)
          completeRows++
        }
      }
    },
    { signal },
  )
  if (!tail.trim()) return
  // Active logs may end in the middle of the next frame. Commit the complete
  // prefix; an append changes the signature and includes the finished frame.
  // A file containing only a partial frame cannot replace a previous import.
  let last: Record<string, unknown>
  try {
    last = jsonObject(tail, `at line ${line + 1}`)
  } catch (error) {
    if (completeRows > 0 && error instanceof UsageFileError) return
    throw error
  }
  visit(last, line + 1)
}
