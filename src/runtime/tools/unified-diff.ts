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
  const before = (input.before ?? "").replace(/\r\n|\r/gu, "\n")
  const after = (input.after ?? "").replace(/\r\n|\r/gu, "\n")
  const oneSided = before === "" || after === ""
  // A new or removed file has a single linear hunk. Skip an oversized one
  // before tokenization; its line prefixes only increase the output size.
  let hunks =
    oneSided && Buffer.byteLength(before || after) > input.maxBytes
      ? undefined
      : structuredPatch(oldName, newName, before, after, undefined, undefined, {
          context: 3,
          maxEditLength: oneSided ? Infinity : DIFF_EDIT_DISTANCE_LIMIT,
        })?.hunks
  if (
    hunks === undefined &&
    !oneSided &&
    Buffer.byteLength(before) + Buffer.byteLength(after) <= input.maxBytes
  ) {
    // Once Myers reaches the CPU boundary, a short full rewrite can still be
    // shown as one valid hunk. The two one-sided patches take linear time and
    // preserve the no-final-newline markers on each side.
    const removal = structuredPatch(oldName, newName, before, "").hunks[0]
    const addition = structuredPatch(oldName, newName, "", after).hunks[0]
    if (removal && addition)
      hunks = [
        {
          ...removal,
          newStart: addition.newStart,
          newLines: addition.newLines,
          lines: [...removal.lines, ...addition.lines],
        },
      ]
  }
  const lines = [`--- ${oldName}\n+++ ${newName}`]
  let bytes = Buffer.byteLength(lines[0] ?? "")
  let truncated = hunks === undefined || bytes > input.maxBytes
  for (const hunk of hunks ?? []) {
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
