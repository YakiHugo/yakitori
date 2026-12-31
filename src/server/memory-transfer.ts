import {
  computeMemoryFingerprint,
  MemoryStoreValidationError,
  sanitizeMemorySingleLine,
  sanitizeMemoryText,
  serializeMemoryEntryFile,
  sha256Hex,
  truncateCodePoints,
} from "../core/memory-files.ts"
import {
  createMemoryEntryId,
  type MemoryImportItem,
} from "../core/sqlite-memory-store.ts"
import { memoryKinds } from "../protocol/memory.ts"
import type { MemoryImportParams } from "../protocol/rpc-memory.ts"
import { readCodexMemoryFile } from "./codex-memory-files.ts"
import {
  memoryTransferBytes,
  memoryTransferLimit,
  sensitiveMemory,
} from "../shared/memory-transfer.ts"

function parsePackage({
  text,
  scope,
}: Exclude<MemoryImportParams, { platform: "codex" }>): MemoryImportItem[] {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    // A JSON error can include fragments of private input.
    throw new MemoryStoreValidationError("Invalid Yakitori memory JSON.")
  }
  if (
    !data ||
    typeof data !== "object" ||
    !("schema_version" in data) ||
    data.schema_version !== 1 ||
    !("entries" in data) ||
    !Array.isArray(data.entries) ||
    data.entries.length > memoryTransferLimit
  ) {
    throw new MemoryStoreValidationError(
      "Expected a version 1 Yakitori memory package within the batch limit.",
    )
  }
  return data.entries.map((entry: unknown) => {
    if (!entry || typeof entry !== "object")
      throw new MemoryStoreValidationError("Invalid memory entry.")
    const row = entry as Record<string, unknown>
    if (row.scope !== scope)
      throw new MemoryStoreValidationError(
        "Select the same scope as the exported memories.",
      )
    const kind = memoryKinds.find((value) => value === row.kind)
    if (
      !kind ||
      typeof row.id !== "string" ||
      !row.id.trim() ||
      typeof row.title !== "string" ||
      !sanitizeMemorySingleLine(row.title) ||
      typeof row.body !== "string" ||
      typeof row.pinned !== "boolean" ||
      row.contentFingerprint !==
        computeMemoryFingerprint(`${row.title}\n${row.body}`)
    ) {
      throw new MemoryStoreValidationError(
        "Invalid memory entry or content fingerprint.",
      )
    }
    return {
      sourceId: row.id,
      externalIdentity: sha256Hex(`yakitori\0${row.id}`),
      title: sanitizeMemorySingleLine(row.title),
      body: sanitizeMemoryText(row.body),
      kind,
      pinned: row.pinned,
    }
  })
}

export async function parseMemoryImport(
  params: MemoryImportParams,
): Promise<MemoryImportItem[]> {
  const text =
    params.platform === "codex"
      ? await readCodexMemoryFile(params.layout, params.file)
      : params.text
  if (Buffer.byteLength(text) > memoryTransferBytes)
    throw new MemoryStoreValidationError(
      "Memory import is too large. Split it into smaller batches.",
    )
  if (params.platform === "yakitori") return parsePackage(params)
  if (/^\s*[{[]/.test(text) || /-----BEGIN .*PRIVATE KEY/.test(text))
    throw new MemoryStoreValidationError(
      "Paste only a list of memories without credentials.",
    )
  const lines = sanitizeMemoryText(text)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  const bullet = /^(?:[-*+•]|\d+[.)])\s+/
  const list =
    params.platform !== "codex" && lines.some((line) => bullet.test(line))
  const notes = lines.filter((line) =>
    list ? bullet.test(line) : !/^(?:#|```)/.test(line),
  )
  if (notes.length > memoryTransferLimit)
    throw new MemoryStoreValidationError(
      `Preview up to ${memoryTransferLimit} memories at once.`,
    )
  return notes.map((line) => {
    const note = line.replace(bullet, "").trim()
    const [heading, ...tail] = note.split(" — ")
    const body = tail.length ? tail.join(" — ").trim() : note
    const title = tail.length
      ? sanitizeMemorySingleLine(heading ?? "")
      : truncateCodePoints(body, 60)
    return {
      title,
      body,
      pinned: false,
      kind: params.platform === "codex" ? "reference" : "preference",
      externalIdentity: sha256Hex(
        `${params.platform === "codex" ? `codex:${params.layout}/${params.file}` : params.platform}\0${computeMemoryFingerprint(note)}`,
      ),
    }
  })
}

export function importBlocker(item: MemoryImportItem, projectKey?: string) {
  if (sensitiveMemory(`${item.title}\n${item.body}`)) return "sensitive"
  try {
    // Include the actual frontmatter in the per-file byte budget.
    serializeMemoryEntryFile({
      ...item,
      id: createMemoryEntryId(),
      origin: "imported",
      userModified: false,
      ...(projectKey
        ? ({ scope: "project", projectKey } as const)
        : ({ scope: "global" } as const)),
      revision: 1,
      createdAtMs: 0,
      updatedAtMs: 0,
    })
  } catch (error) {
    if (error instanceof MemoryStoreValidationError) return "oversized"
    throw error
  }
}
