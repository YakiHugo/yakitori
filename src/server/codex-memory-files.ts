import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  unlink,
} from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { MemoryStoreValidationError } from "../core/memory-files.ts"
import type {
  CodexMemoryDirectory,
  CodexMemoryLayout,
} from "../protocol/rpc-memory.ts"
import { memoryTransferBytes } from "../shared/memory-transfer.ts"

const layouts = ["memories", "memories_v2"] as const
const notes = "extensions/ad_hoc/notes"
const exportedNote =
  /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-yakitori-[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\.md$/i

async function metadata(path: string) {
  try {
    return await lstat(path, { bigint: true })
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined
    throw error
  }
}

async function memoryRoot(layout: CodexMemoryLayout) {
  if (!layouts.includes(layout)) return undefined
  const home = resolve(
    process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"),
  )
  if (!(await metadata(home))?.isDirectory()) return undefined
  const root = join(await realpath(home), layout)
  return (await metadata(root))?.isDirectory() ? root : undefined
}

async function noteDirectory(root: string, create = false) {
  const extension = join(root, "extensions")
  const parent = join(extension, "ad_hoc")
  if (
    !(await metadata(extension))?.isDirectory() ||
    !(await metadata(parent))?.isDirectory() ||
    (await realpath(parent)) !== parent
  )
    return undefined
  const directory = join(root, notes)
  // Codex seeds ad_hoc/instructions.md but can leave notes absent until first use.
  if (create) {
    try {
      await mkdir(directory, { mode: 0o700 })
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "EEXIST")
      )
        throw error
    }
  }
  return (await metadata(directory))?.isDirectory() &&
    (await realpath(directory)) === directory
    ? directory
    : undefined
}

export async function listCodexMemoryFiles(): Promise<
  readonly CodexMemoryDirectory[]
> {
  const result: CodexMemoryDirectory[] = []
  for (const layout of layouts) {
    const root = await memoryRoot(layout)
    if (!root) continue
    const candidates = ["memory_summary.md"]
    if (layout === "memories") candidates.push("MEMORY.md")
    const directory = await noteDirectory(root)
    if (directory)
      for (const name of (await readdir(directory)).sort()) {
        if (name.endsWith(".md") && !exportedNote.test(name))
          candidates.push(`${notes}/${name}`)
      }
    const files: string[] = []
    for (const file of candidates) {
      const info = await metadata(join(root, file))
      if (
        info?.isFile() &&
        info.nlink === 1n &&
        info.size <= memoryTransferBytes
      )
        files.push(file)
    }
    result.push({ layout, root, files })
  }
  return result
}

export async function readCodexMemoryFile(
  layout: CodexMemoryLayout,
  file: string,
): Promise<string> {
  const source = (await listCodexMemoryFiles()).find(
    (item) => item.layout === layout,
  )
  if (!source?.files.includes(file))
    throw new MemoryStoreValidationError("Unavailable Codex memory file.")
  const path = join(source.root, file)
  await using handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  const info = await handle.stat({ bigint: true })
  if (
    !info.isFile() ||
    info.nlink !== 1n ||
    info.size > memoryTransferBytes ||
    (await realpath(path)) !== path
  )
    throw new MemoryStoreValidationError("Invalid Codex memory file.")
  const bytes = Buffer.alloc(Number(info.size))
  let offset = 0
  while (offset < bytes.length) {
    const { bytesRead } = await handle.read(
      bytes,
      offset,
      bytes.length - offset,
    )
    if (!bytesRead) break
    offset += bytesRead
  }
  if (
    offset !== bytes.length ||
    (await handle.stat({ bigint: true })).ctimeNs !== info.ctimeNs
  )
    throw new MemoryStoreValidationError(
      "Codex memory file changed while reading.",
    )
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
}

export async function publishCodexMemoryNote(
  layout: CodexMemoryLayout,
  filename: string,
  text: string,
): Promise<string> {
  if (
    !exportedNote.test(filename) ||
    Buffer.byteLength(text) > memoryTransferBytes
  )
    throw new MemoryStoreValidationError("Invalid Codex memory note.")
  const root = await memoryRoot(layout)
  const directory = root && (await noteDirectory(root, true))
  if (!directory)
    throw new MemoryStoreValidationError("Unavailable Codex ad-hoc directory.")
  const target = join(directory, filename)
  // Publish complete bytes without a check-then-rename overwrite race.
  const temporary = join(directory, `.yakitori-${randomUUID()}.tmp`)
  await using handle = await open(temporary, "wx", 0o600)
  try {
    if ((await realpath(temporary)) !== temporary)
      throw new MemoryStoreValidationError("Invalid Codex note path.")
    await handle.writeFile(text)
    await handle.sync()
    await link(temporary, target)
    return target
  } finally {
    await unlink(temporary)
  }
}
