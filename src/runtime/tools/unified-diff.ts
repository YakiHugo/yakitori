import { structuredPatch } from "diff"
import { utf8Prefix } from "../instruction-files.ts"

export type BoundedUnifiedDiff = Readonly<{
  format: "unified"
  text: string
  truncated: boolean
}>

// A host CPU boundary: Myers explores quadratically many diagonals as edit
// distance grows. Stop after about half a million frontier steps on rewrites.
const DIFF_EDIT_DISTANCE_LIMIT = 1024

export function createBoundedUnifiedDiff(
  input: Readonly<{
    path: string
    before: string | null
    after: string | null
    maxBytes: number
  }>,
): BoundedUnifiedDiff {
  const oldName = input.before === null ? "/dev/null" : `a/${input.path}`
  const newName = input.after === null ? "/dev/null" : `b/${input.path}`
  const patch = structuredPatch(
    oldName,
    newName,
    (input.before ?? "").replace(/\r\n|\r/gu, "\n"),
    (input.after ?? "").replace(/\r\n|\r/gu, "\n"),
    undefined,
    undefined,
    { context: 3, maxEditLength: DIFF_EDIT_DISTANCE_LIMIT },
  )
  const lines = [`--- ${oldName}\n+++ ${newName}`]
  let bytes = Buffer.byteLength(lines[0] ?? "")
  let truncated = patch === undefined || bytes > input.maxBytes
  for (const hunk of patch?.hunks ?? []) {
    const oldStart = hunk.oldStart - Number(hunk.oldLines === 0)
    const newStart = hunk.newStart - Number(hunk.newLines === 0)
    const header = `@@ -${oldStart},${hunk.oldLines} +${newStart},${hunk.newLines} @@`
    const section = [header, ...hunk.lines].join("\n")
    bytes += 1 + Buffer.byteLength(section)
    if (bytes > input.maxBytes) {
      truncated = true
      break
    }
    lines.push(section)
  }
  if (truncated) {
    const marker = "...[diff truncated]"
    // Preserve complete hunks when reserving room for the trailing notice.
    let size = Buffer.byteLength(lines.join("\n")) + marker.length + 1
    while (lines.length > 1 && size > input.maxBytes) {
      size -= Buffer.byteLength(lines.pop() ?? "") + 1
    }
    if (size > input.maxBytes) lines.length = 0
    lines.push(utf8Prefix(marker, input.maxBytes))
  }
  return { format: "unified", text: lines.join("\n"), truncated }
}
