import { createHash, randomUUID } from "node:crypto"
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs"
import { tmpdir } from "node:os"
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path"
import {
  MEMORY_ENTRY_MAX_BYTES,
  MEMORY_INDEX_MAX_BYTES,
  MEMORY_INDEX_MAX_LINES,
  type MemoryKind,
  type MemoryOrigin,
  type MemoryScope,
  memoryKinds,
  memoryOrigins,
  memoryScopes,
} from "../protocol/memory.ts"

export class MemoryStoreValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "MemoryStoreValidationError"
  }
}

export class MemoryStoreConflictError extends Error {
  readonly expected?: string | number
  readonly actual?: string | number

  constructor(
    message: string,
    details?: Readonly<{
      expected?: string | number
      actual?: string | number
      cause?: unknown
    }>,
  ) {
    super(
      message,
      details?.cause === undefined ? undefined : { cause: details.cause },
    )
    this.name = "MemoryStoreConflictError"
    if (details?.expected !== undefined) this.expected = details.expected
    if (details?.actual !== undefined) this.actual = details.actual
  }
}

export class MemoryStoreNotFoundError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "MemoryStoreNotFoundError"
  }
}

export type MemoryEntryFileData = Readonly<{
  id: string
  scope: MemoryScope
  projectKey?: string
  kind: MemoryKind
  title: string
  origin: MemoryOrigin
  userModified: boolean
  pinned: boolean
  revision: number
  createdAtMs: number
  updatedAtMs: number
  body: string
}>

export type MemoryIndexEntryInput = Readonly<{
  id: string
  title: string
  relativePath: string
  summary: string
  pinned: boolean
  updatedAtMs: number
}>

export type RenderMemoryIndexInput = Readonly<{
  scope: MemoryScope
  title: string
  entries: readonly MemoryIndexEntryInput[]
  maxBytes?: number
  maxLines?: number
}>

export type RenderedMemoryIndex = Readonly<{
  text: string
  byteCount: number
  includedCount: number
  omittedCount: number
}>

export type AtomicWriteResult = Readonly<{
  absolutePath: string
  sha256: string
  byteCount: number
  mtimeMs: number
}>

export type ProjectMemoryKeyInput = Readonly<{
  projectId?: string
  projectRoot: string
  isEphemeralPath?: (canonicalPath: string) => boolean
}>

export type ProjectMemoryKeyResult =
  | Readonly<{ ephemeral: true }>
  | Readonly<{
      ephemeral: false
      projectKey: string
      canonicalIdentity: string
    }>

const ALLOWED_FRONTMATTER_KEYS = new Set([
  "id",
  "scope",
  "project_key",
  "kind",
  "title",
  "origin",
  "user_modified",
  "pinned",
  "revision",
  "created_at",
  "updated_at",
])

const REQUIRED_FRONTMATTER_KEYS = [
  "id",
  "scope",
  "kind",
  "title",
  "origin",
  "user_modified",
  "pinned",
  "revision",
  "created_at",
  "updated_at",
] as const

const YAML_RESERVED_PLAIN_WORDS = new Set([
  "true",
  "false",
  "null",
  "~",
  "yes",
  "no",
  "on",
  "off",
])

const MEMORY_SUMMARY_MAX_CHARS = 150

export function sha256Hex(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex")
}

export function sanitizeMemoryText(text: string): string {
  const normalized = text
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .normalize("NFC")
  let result = ""
  for (const ch of normalized) {
    const code = ch.codePointAt(0)
    if (code === undefined) continue
    if (isDisallowedMemoryCodePoint(code)) continue
    result += ch
  }
  return result
}

export function sanitizeMemorySingleLine(text: string): string {
  return sanitizeMemoryText(text)
    .replace(/[\t\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

export function truncateCodePoints(text: string, maxChars: number): string {
  if (maxChars <= 0) return ""
  const chars = [...text]
  if (chars.length <= maxChars) return text
  if (maxChars === 1) return "…"
  return `${chars
    .slice(0, maxChars - 1)
    .join("")
    .trimEnd()}…`
}

export function deriveMemorySummary(body: string, title?: string): string {
  const cleaned = sanitizeMemoryText(body)
    .split("\n")
    .map((line) =>
      line
        .replace(/^#+\s*/, "")
        .replace(/^[-*+]\s+/, "")
        .trim(),
    )
    .filter((line) => line.length > 0)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
  const source = cleaned || sanitizeMemorySingleLine(title ?? "")
  return truncateCodePoints(source, MEMORY_SUMMARY_MAX_CHARS)
}

export function computeMemoryFingerprint(text: string): string {
  const normalized = sanitizeMemoryText(text)
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
  return sha256Hex(normalized)
}

export function serializeMemoryEntryFile(
  entry: MemoryEntryFileData,
  options?: Readonly<{ maxBytes?: number }>,
): string {
  const maxBytes = options?.maxBytes ?? MEMORY_ENTRY_MAX_BYTES
  validateEntryFields(entry)
  const cleanTitle = sanitizeMemorySingleLine(entry.title)
  if (cleanTitle === "") {
    throw new MemoryStoreValidationError(
      "Memory entry title must not be empty.",
    )
  }
  const cleanBody = sanitizeMemoryText(entry.body)
  const lines: string[] = [
    "---",
    `id: ${formatYamlScalarString(entry.id)}`,
    `scope: ${entry.scope}`,
  ]
  if (entry.scope === "project") {
    lines.push(`project_key: ${formatYamlScalarString(entry.projectKey ?? "")}`)
  }
  lines.push(
    `kind: ${entry.kind}`,
    `title: ${formatYamlScalarString(cleanTitle)}`,
    `origin: ${entry.origin}`,
    `user_modified: ${entry.userModified ? "true" : "false"}`,
    `pinned: ${entry.pinned ? "true" : "false"}`,
    `revision: ${entry.revision}`,
    `created_at: ${new Date(entry.createdAtMs).toISOString()}`,
    `updated_at: ${new Date(entry.updatedAtMs).toISOString()}`,
    "---",
  )

  const serialized =
    cleanBody === ""
      ? `${lines.join("\n")}\n`
      : `${lines.join("\n")}\n\n${cleanBody}\n`

  const byteLength = Buffer.byteLength(serialized, "utf8")
  if (byteLength > maxBytes) {
    throw new MemoryStoreValidationError(
      `Memory entry exceeds maximum size of ${maxBytes} UTF-8 bytes (${byteLength} bytes).`,
    )
  }
  return serialized
}

export function parseMemoryEntryFile(content: string): MemoryEntryFileData {
  if (content.includes("\0")) {
    throw new MemoryStoreValidationError(
      "Memory entry file must not contain null bytes.",
    )
  }
  const normalized = content.replaceAll("\r\n", "\n").replaceAll("\r", "\n")
  if (!normalized.startsWith("---\n")) {
    throw new MemoryStoreValidationError(
      "Memory entry file must begin with YAML frontmatter delimiter '---'.",
    )
  }
  const lines = normalized.split("\n")
  let closingIndex = -1
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line !== undefined && /^---[ \t]*$/.test(line)) {
      closingIndex = i
      break
    }
  }
  if (closingIndex === -1) {
    throw new MemoryStoreValidationError(
      "Memory entry file is missing closing YAML frontmatter delimiter '---'.",
    )
  }

  const rawValues = new Map<string, string>()
  for (let i = 1; i < closingIndex; i += 1) {
    const line = lines[i] ?? ""
    if (line.trim() === "") continue
    if (/^[ \t]/.test(line)) {
      throw new MemoryStoreValidationError(
        `Nested or indented YAML structures are not allowed in memory frontmatter (line ${i + 1}).`,
      )
    }
    if (/^(?:-|\[|\{|&|\*|!|#|\?)/.test(line)) {
      throw new MemoryStoreValidationError(
        `Unsupported YAML construct in memory frontmatter (line ${i + 1}).`,
      )
    }
    const colonIndex = line.indexOf(":")
    if (colonIndex <= 0) {
      throw new MemoryStoreValidationError(
        `Invalid frontmatter line (line ${i + 1}).`,
      )
    }
    const key = line.slice(0, colonIndex)
    if (!/^[a-z_]+$/.test(key) || !ALLOWED_FRONTMATTER_KEYS.has(key)) {
      throw new MemoryStoreValidationError(
        `Unsupported frontmatter key '${key}'.`,
      )
    }
    if (rawValues.has(key)) {
      throw new MemoryStoreValidationError(
        `Duplicate frontmatter key '${key}'.`,
      )
    }
    const rawValue = line.slice(colonIndex + 1).trim()
    if (rawValue === "") {
      throw new MemoryStoreValidationError(
        `Frontmatter key '${key}' must have an inline scalar value.`,
      )
    }
    rawValues.set(key, parseRestrictedYamlScalar(rawValue, key))
  }

  for (const required of REQUIRED_FRONTMATTER_KEYS) {
    if (!rawValues.has(required)) {
      throw new MemoryStoreValidationError(
        `Missing required frontmatter key '${required}'.`,
      )
    }
  }

  const id = rawValues.get("id") ?? ""
  const scopeRaw = rawValues.get("scope") ?? ""
  const projectKeyRaw = rawValues.get("project_key")
  const kindRaw = rawValues.get("kind") ?? ""
  const titleRaw = rawValues.get("title") ?? ""
  const originRaw = rawValues.get("origin") ?? ""
  const userModifiedRaw = rawValues.get("user_modified") ?? ""
  const pinnedRaw = rawValues.get("pinned") ?? ""
  const revisionRaw = rawValues.get("revision") ?? ""
  const createdAtRaw = rawValues.get("created_at") ?? ""
  const updatedAtRaw = rawValues.get("updated_at") ?? ""

  if (!isMemoryScope(scopeRaw)) {
    throw new MemoryStoreValidationError(`Invalid memory scope '${scopeRaw}'.`)
  }
  if (!isMemoryKind(kindRaw)) {
    throw new MemoryStoreValidationError(`Invalid memory kind '${kindRaw}'.`)
  }
  if (!isMemoryOrigin(originRaw)) {
    throw new MemoryStoreValidationError(
      `Invalid memory origin '${originRaw}'.`,
    )
  }
  const userModified = parseStrictBoolean(userModifiedRaw, "user_modified")
  const pinned = parseStrictBoolean(pinnedRaw, "pinned")
  const revision = parsePositiveInteger(revisionRaw, "revision")
  const createdAtMs = parseTimestampMs(createdAtRaw, "created_at")
  const updatedAtMs = parseTimestampMs(updatedAtRaw, "updated_at")

  if (scopeRaw === "project") {
    if (projectKeyRaw === undefined || projectKeyRaw.trim() === "") {
      throw new MemoryStoreValidationError(
        "Project-scoped memory entry must include 'project_key'.",
      )
    }
  } else if (projectKeyRaw !== undefined && projectKeyRaw.trim() !== "") {
    throw new MemoryStoreValidationError(
      "Global-scoped memory entry must not include 'project_key'.",
    )
  }

  const cleanTitle = sanitizeMemorySingleLine(titleRaw)
  if (cleanTitle === "") {
    throw new MemoryStoreValidationError(
      "Memory entry title must not be empty.",
    )
  }

  let bodyLines = lines.slice(closingIndex + 1)
  if (bodyLines[0] === "") {
    bodyLines = bodyLines.slice(1)
  }
  if (bodyLines.length > 0 && bodyLines[bodyLines.length - 1] === "") {
    bodyLines = bodyLines.slice(0, -1)
  }
  const body = sanitizeMemoryText(bodyLines.join("\n"))

  const parsed: MemoryEntryFileData = {
    id,
    scope: scopeRaw,
    ...(scopeRaw === "project" && projectKeyRaw !== undefined
      ? { projectKey: projectKeyRaw }
      : {}),
    kind: kindRaw,
    title: cleanTitle,
    origin: originRaw,
    userModified,
    pinned,
    revision,
    createdAtMs,
    updatedAtMs,
    body,
  }
  validateEntryFields(parsed)
  return parsed
}

export function resolveSafeMemoryPath(
  rootDir: string,
  relativePath: string,
): string {
  if (rootDir === "" || rootDir.includes("\0")) {
    throw new MemoryStoreValidationError("Invalid memory root directory.")
  }
  if (relativePath === "" || relativePath.includes("\0")) {
    throw new MemoryStoreValidationError("Invalid memory relative path.")
  }
  if (
    isAbsolute(relativePath) ||
    relativePath.startsWith("/") ||
    relativePath.startsWith("\\") ||
    /^[A-Za-z]:/.test(relativePath)
  ) {
    throw new MemoryStoreValidationError(
      `Memory path must be relative: '${relativePath}'.`,
    )
  }
  if (relativePath.includes("\\")) {
    throw new MemoryStoreValidationError(
      `Memory relative path must use '/' separators: '${relativePath}'.`,
    )
  }

  const segments = relativePath.split("/")
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new MemoryStoreValidationError(
        `Unsafe path segment in memory path: '${relativePath}'.`,
      )
    }
  }

  const resolvedRoot = resolve(rootDir)
  assertNotSymlinkIfExists(resolvedRoot, "memory root")

  const target = resolve(resolvedRoot, ...segments)
  const rel = relative(resolvedRoot, target)
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new MemoryStoreValidationError(
      `Memory path escapes root directory: '${relativePath}'.`,
    )
  }

  let current = resolvedRoot
  for (const segment of segments) {
    current = join(current, segment)
    const existed = assertNotSymlinkIfExists(current, relativePath)
    if (!existed) break
  }

  return target
}

export function writeMemoryFileAtomic(
  rootDir: string,
  relativePath: string,
  content: string,
  expectedPriorSha256?: string | null,
): AtomicWriteResult {
  const absolutePath = resolveSafeMemoryPath(rootDir, relativePath)
  const parentDir = dirname(absolutePath)
  mkdirSync(parentDir, { recursive: true, mode: 0o700 })
  // Re-verify no symlink was introduced when creating directories.
  resolveSafeMemoryPath(rootDir, relativePath)

  if (expectedPriorSha256 !== undefined) {
    const existing = readExistingRegularFile(absolutePath, relativePath)
    if (existing !== undefined) {
      const actualSha = sha256Hex(existing)
      if (expectedPriorSha256 === null || actualSha !== expectedPriorSha256) {
        throw new MemoryStoreConflictError(
          `Memory file '${relativePath}' changed on disk.`,
          {
            ...(expectedPriorSha256 === null
              ? {}
              : { expected: expectedPriorSha256 }),
            actual: actualSha,
          },
        )
      }
    }
  } else {
    // Still reject overwriting a symlink or directory.
    assertRegularFileOrMissing(absolutePath, relativePath)
  }

  const buffer = Buffer.from(content, "utf8")
  const tempPath = join(parentDir, `.tmp-${process.pid}-${randomUUID()}.md.tmp`)
  let fd: number | undefined
  try {
    fd = openSync(tempPath, "wx", 0o600)
    let written = 0
    while (written < buffer.length) {
      written += writeSync(fd, buffer, written, buffer.length - written)
    }
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(tempPath, absolutePath)
    fsyncDirectoryBestEffort(parentDir)
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore cleanup close error.
      }
    }
    try {
      unlinkSync(tempPath)
    } catch {
      // Ignore cleanup unlink error.
    }
    throw error
  }

  const stats = statSync(absolutePath)
  return {
    absolutePath,
    sha256: sha256Hex(buffer),
    byteCount: buffer.length,
    mtimeMs: Math.trunc(stats.mtimeMs),
  }
}

export function removeMemoryFileSafe(
  rootDir: string,
  relativePath: string,
  expectedPriorSha256?: string,
): boolean {
  const absolutePath = resolveSafeMemoryPath(rootDir, relativePath)
  const existing = readExistingRegularFile(absolutePath, relativePath)
  if (existing === undefined) return false

  if (expectedPriorSha256 !== undefined) {
    const actualSha = sha256Hex(existing)
    if (actualSha !== expectedPriorSha256) {
      throw new MemoryStoreConflictError(
        `Memory file '${relativePath}' changed on disk before deletion.`,
        { expected: expectedPriorSha256, actual: actualSha },
      )
    }
  }

  unlinkSync(absolutePath)
  fsyncDirectoryBestEffort(dirname(absolutePath))
  return true
}

export function renderMemoryIndex(
  input: RenderMemoryIndexInput,
): RenderedMemoryIndex {
  const maxBytes = input.maxBytes ?? MEMORY_INDEX_MAX_BYTES
  const maxLines = input.maxLines ?? MEMORY_INDEX_MAX_LINES
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new MemoryStoreValidationError("maxBytes must be a positive integer.")
  }
  if (!Number.isSafeInteger(maxLines) || maxLines <= 0) {
    throw new MemoryStoreValidationError("maxLines must be a positive integer.")
  }

  const header = `# ${sanitizeMemorySingleLine(input.title) || (input.scope === "global" ? "Global Memory" : "Project Memory")}`
  const sorted = [...input.entries].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    if (a.updatedAtMs !== b.updatedAtMs) return b.updatedAtMs - a.updatedAtMs
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })

  if (sorted.length === 0) {
    const emptyText = fitSingleLineBudget(`${header}\n`, maxBytes)
    return {
      text: emptyText,
      byteCount: Buffer.byteLength(emptyText, "utf8"),
      includedCount: 0,
      omittedCount: 0,
    }
  }

  const formattedEntries = sorted.map((entry) => formatIndexEntryLine(entry))
  const allLines = [header, "", ...formattedEntries]
  const allText = `${allLines.join("\n")}\n`
  const allBytes = Buffer.byteLength(allText, "utf8")
  if (allLines.length <= maxLines && allBytes <= maxBytes) {
    return {
      text: allText,
      byteCount: allBytes,
      includedCount: sorted.length,
      omittedCount: 0,
    }
  }

  const includedLines: string[] = []
  for (let i = 0; i < formattedEntries.length; i += 1) {
    const line = formattedEntries[i]
    if (line === undefined) continue
    const nextCount = i + 1
    const omitted = sorted.length - nextCount
    const candidateLines =
      omitted === 0
        ? [header, "", ...includedLines, line]
        : [header, "", ...includedLines, line, formatOmittedFooter(omitted)]
    const candidateText = `${candidateLines.join("\n")}\n`
    if (
      candidateLines.length <= maxLines &&
      Buffer.byteLength(candidateText, "utf8") <= maxBytes
    ) {
      includedLines.push(line)
    } else {
      break
    }
  }

  const omittedCount = sorted.length - includedLines.length
  const footer = formatOmittedFooter(omittedCount)
  let finalLines =
    omittedCount === 0
      ? [header, "", ...includedLines]
      : maxLines >= 3
        ? [header, "", ...includedLines, footer]
        : maxLines === 2
          ? [header, footer]
          : [footer]

  let finalText = `${finalLines.join("\n")}\n`
  if (Buffer.byteLength(finalText, "utf8") > maxBytes) {
    // Handle extreme tiny-budget cases while preserving the omitted footer.
    finalLines = maxLines >= 2 ? [header, footer] : [footer]
    finalText = `${finalLines.join("\n")}\n`
    if (Buffer.byteLength(finalText, "utf8") > maxBytes) {
      finalText = fitSingleLineBudget(finalText, maxBytes)
    }
  }

  return {
    text: finalText,
    byteCount: Buffer.byteLength(finalText, "utf8"),
    includedCount: includedLines.length,
    omittedCount,
  }
}

export function isDefaultEphemeralMemoryPath(canonicalPath: string): boolean {
  const normalized = canonicalPath.replaceAll("\\", "/")
  const tmpRoots = new Set<string>([
    "/tmp",
    "/var/tmp",
    "/private/tmp",
    "/private/var/tmp",
    tmpdir().replaceAll("\\", "/"),
    canonicalizePath(tmpdir()).replaceAll("\\", "/"),
  ])

  for (const root of tmpRoots) {
    const cleanRoot = root.replace(/\/+$/, "")
    if (
      cleanRoot !== "" &&
      (normalized === cleanRoot || normalized.startsWith(`${cleanRoot}/`))
    ) {
      return true
    }
  }

  return /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T(?:\/|$)/.test(
    normalized,
  )
}

export function resolveProjectMemoryKey(
  input: ProjectMemoryKeyInput,
): ProjectMemoryKeyResult {
  if (input.projectRoot.trim() === "") {
    throw new MemoryStoreValidationError("projectRoot must not be empty.")
  }
  const canonicalRoot = canonicalizePath(input.projectRoot)
  const isEphemeral = input.isEphemeralPath ?? isDefaultEphemeralMemoryPath
  if (isEphemeral(canonicalRoot)) {
    return { ephemeral: true }
  }

  const gitCommonDir = detectGitCommonDir(canonicalRoot)
  let canonicalIdentity: string
  let slugSource: string
  if (gitCommonDir !== undefined) {
    canonicalIdentity = gitCommonDir
    slugSource =
      basename(gitCommonDir) === ".git"
        ? basename(dirname(gitCommonDir))
        : basename(gitCommonDir)
  } else {
    const trimmedProjectId = input.projectId?.trim()
    canonicalIdentity =
      trimmedProjectId !== undefined && trimmedProjectId !== ""
        ? `${trimmedProjectId}:${canonicalRoot}`
        : canonicalRoot
    slugSource = basename(canonicalRoot)
  }

  const slug = sanitizeProjectSlug(slugSource)
  const hash16 = sha256Hex(canonicalIdentity).slice(0, 16)
  return {
    ephemeral: false,
    projectKey: `${slug}-${hash16}`,
    canonicalIdentity,
  }
}

export function isValidProjectKey(value: string): boolean {
  return (
    value !== "" &&
    value !== "." &&
    value !== ".." &&
    /^[A-Za-z0-9._-]+$/.test(value)
  )
}

function detectGitCommonDir(startDir: string): string | undefined {
  let current = startDir
  for (;;) {
    const dotGit = join(current, ".git")
    try {
      const stat = lstatSync(dotGit)
      if (stat.isDirectory()) {
        return canonicalizePath(dotGit)
      }
      if (stat.isFile()) {
        const content = readFileSync(dotGit, "utf8")
        const match = /^gitdir:\s*(.+)$/m.exec(content)
        const rawGitDir = match?.[1]?.trim()
        if (rawGitDir !== undefined && rawGitDir !== "") {
          const resolvedGitDir = canonicalizePath(resolve(current, rawGitDir))
          const commonDirFile = join(resolvedGitDir, "commondir")
          try {
            const commonStat = lstatSync(commonDirFile)
            if (commonStat.isFile()) {
              const commonRel = readFileSync(commonDirFile, "utf8").trim()
              if (commonRel !== "") {
                return canonicalizePath(resolve(resolvedGitDir, commonRel))
              }
            }
          } catch {
            // Fall through when commondir file is absent.
          }
          if (basename(dirname(resolvedGitDir)) === "worktrees") {
            return canonicalizePath(dirname(dirname(resolvedGitDir)))
          }
          return resolvedGitDir
        }
      }
    } catch {
      // .git not present at this level; walk up.
    }

    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

function canonicalizePath(targetPath: string): string {
  const resolved = resolve(targetPath)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

function sanitizeProjectSlug(name: string): string {
  const slug = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/, "")
  return slug || "project"
}

function formatIndexEntryLine(entry: MemoryIndexEntryInput): string {
  const safeTitle = sanitizeMemorySingleLine(entry.title)
    .replaceAll("\\", "\\\\")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]")
  const safePath = sanitizeMemorySingleLine(entry.relativePath)
    .replaceAll(" ", "%20")
    .replaceAll(")", "%29")
  const safeSummary = truncateCodePoints(
    sanitizeMemorySingleLine(entry.summary),
    MEMORY_SUMMARY_MAX_CHARS,
  )
  return safeSummary === ""
    ? `- [${safeTitle}](${safePath})`
    : `- [${safeTitle}](${safePath}) — ${safeSummary}`
}

function formatOmittedFooter(omittedCount: number): string {
  return `... and ${omittedCount} more memories; use memory_search to find them.`
}

function fitSingleLineBudget(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  let out = ""
  const target = Math.max(0, maxBytes - 1)
  for (const ch of text.replace(/\n$/, "")) {
    const next = out + ch
    if (Buffer.byteLength(next, "utf8") > target) break
    out = next
  }
  return maxBytes > 0 ? `${out}\n` : ""
}

function isDisallowedMemoryCodePoint(code: number): boolean {
  // C0 controls except tab (0x09) and LF (0x0A).
  if (
    code <= 0x08 ||
    code === 0x0b ||
    code === 0x0c ||
    (code >= 0x0e && code <= 0x1f)
  ) {
    return true
  }
  // DEL and C1 controls.
  if (code >= 0x7f && code <= 0x9f) return true
  // Invisible formatting, zero-width spaces, bidi controls/isolates, BOM.
  if (
    code === 0x061c ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2069) ||
    code === 0xfeff
  ) {
    return true
  }
  return false
}

function formatYamlScalarString(value: string): string {
  if (
    value !== "" &&
    /^[A-Za-z0-9._:@/-]+$/.test(value) &&
    !YAML_RESERVED_PLAIN_WORDS.has(value.toLowerCase())
  ) {
    return value
  }
  return JSON.stringify(value)
}

function parseRestrictedYamlScalar(rawValue: string, key: string): string {
  if (rawValue.startsWith('"')) {
    if (!rawValue.endsWith('"') || rawValue.length < 2) {
      throw new MemoryStoreValidationError(
        `Unterminated double-quoted string for frontmatter key '${key}'.`,
      )
    }
    try {
      const parsed: unknown = JSON.parse(rawValue)
      if (typeof parsed !== "string") {
        throw new MemoryStoreValidationError(
          `Expected scalar string for frontmatter key '${key}'.`,
        )
      }
      return parsed
    } catch (error) {
      throw new MemoryStoreValidationError(
        `Invalid double-quoted scalar for frontmatter key '${key}'.`,
        { cause: error },
      )
    }
  }

  if (rawValue.startsWith("'")) {
    if (!rawValue.endsWith("'") || rawValue.length < 2) {
      throw new MemoryStoreValidationError(
        `Unterminated single-quoted string for frontmatter key '${key}'.`,
      )
    }
    const inner = rawValue.slice(1, -1)
    // Every internal single quote must be doubled ('').
    for (let i = 0; i < inner.length; i += 1) {
      if (inner[i] === "'") {
        if (inner[i + 1] !== "'") {
          throw new MemoryStoreValidationError(
            `Invalid single-quoted scalar for frontmatter key '${key}'.`,
          )
        }
        i += 1
      }
    }
    return inner.replaceAll("''", "'")
  }

  // Reject YAML flow collections, block scalars, anchors, aliases, tags, or directives.
  if (
    /^(?:\[|\{|\||>|&|\*|!|%|@|`|\?|- )/.test(rawValue) ||
    /(?:^|\s)(?:&|\*|!)\S/.test(rawValue) ||
    /\s#/.test(rawValue)
  ) {
    throw new MemoryStoreValidationError(
      `Unsupported YAML scalar syntax for frontmatter key '${key}'.`,
    )
  }

  return rawValue
}

function parseStrictBoolean(value: string, key: string): boolean {
  if (value === "true") return true
  if (value === "false") return false
  throw new MemoryStoreValidationError(
    `Frontmatter key '${key}' must be boolean 'true' or 'false'.`,
  )
}

function parsePositiveInteger(value: string, key: string): number {
  if (!/^[1-9]\d*$/.test(value)) {
    throw new MemoryStoreValidationError(
      `Frontmatter key '${key}' must be a positive integer.`,
    )
  }
  const num = Number(value)
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new MemoryStoreValidationError(
      `Frontmatter key '${key}' must be a safe positive integer.`,
    )
  }
  return num
}

function parseTimestampMs(value: string, key: string): number {
  if (/^\d+$/.test(value)) {
    const num = Number(value)
    if (Number.isSafeInteger(num) && num >= 0) return num
  }
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) {
    throw new MemoryStoreValidationError(
      `Frontmatter key '${key}' must be a valid timestamp.`,
    )
  }
  return parsed
}

function validateEntryFields(entry: MemoryEntryFileData): void {
  if (entry.id.trim() === "") {
    throw new MemoryStoreValidationError("Memory entry id must not be empty.")
  }
  if (!isMemoryScope(entry.scope)) {
    throw new MemoryStoreValidationError(
      `Invalid memory scope '${entry.scope}'.`,
    )
  }
  if (entry.scope === "project") {
    if (
      entry.projectKey === undefined ||
      !isValidProjectKey(entry.projectKey)
    ) {
      throw new MemoryStoreValidationError(
        "Project-scoped memory entry requires a valid projectKey.",
      )
    }
  } else if (entry.projectKey !== undefined && entry.projectKey !== "") {
    throw new MemoryStoreValidationError(
      "Global-scoped memory entry must not specify projectKey.",
    )
  }
  if (!isMemoryKind(entry.kind)) {
    throw new MemoryStoreValidationError(`Invalid memory kind '${entry.kind}'.`)
  }
  if (!isMemoryOrigin(entry.origin)) {
    throw new MemoryStoreValidationError(
      `Invalid memory origin '${entry.origin}'.`,
    )
  }
  if (!Number.isSafeInteger(entry.revision) || entry.revision < 1) {
    throw new MemoryStoreValidationError(
      "Memory entry revision must be a positive integer.",
    )
  }
  if (
    !Number.isFinite(entry.createdAtMs) ||
    !Number.isFinite(entry.updatedAtMs)
  ) {
    throw new MemoryStoreValidationError(
      "Memory entry timestamps must be finite numbers.",
    )
  }
}

function isMemoryScope(value: string): value is MemoryScope {
  return (memoryScopes as readonly string[]).includes(value)
}

function isMemoryKind(value: string): value is MemoryKind {
  return (memoryKinds as readonly string[]).includes(value)
}

function isMemoryOrigin(value: string): value is MemoryOrigin {
  return (memoryOrigins as readonly string[]).includes(value)
}

function assertNotSymlinkIfExists(targetPath: string, label: string): boolean {
  try {
    const stat = lstatSync(targetPath)
    if (stat.isSymbolicLink()) {
      throw new MemoryStoreValidationError(
        `Symlink is not allowed in memory path: '${label}'.`,
      )
    }
    return true
  } catch (error) {
    if (isEnoent(error)) return false
    throw error
  }
}

function readExistingRegularFile(
  absolutePath: string,
  label: string,
): Buffer | undefined {
  try {
    const stat = lstatSync(absolutePath)
    if (stat.isSymbolicLink()) {
      throw new MemoryStoreValidationError(
        `Symlink is not allowed in memory path: '${label}'.`,
      )
    }
    if (!stat.isFile()) {
      throw new MemoryStoreValidationError(
        `Expected regular file at memory path: '${label}'.`,
      )
    }
    return readFileSync(absolutePath)
  } catch (error) {
    if (isEnoent(error)) return undefined
    throw error
  }
}

function assertRegularFileOrMissing(absolutePath: string, label: string): void {
  try {
    const stat = lstatSync(absolutePath)
    if (stat.isSymbolicLink()) {
      throw new MemoryStoreValidationError(
        `Symlink is not allowed in memory path: '${label}'.`,
      )
    }
    if (!stat.isFile()) {
      throw new MemoryStoreValidationError(
        `Expected regular file at memory path: '${label}'.`,
      )
    }
  } catch (error) {
    if (isEnoent(error)) return
    throw error
  }
}

function fsyncDirectoryBestEffort(dirPath: string): void {
  let fd: number | undefined
  try {
    fd = openSync(dirPath, "r")
    fsyncSync(fd)
  } catch {
    // Directory fsync is best-effort on filesystems that disallow O_RDONLY fsync.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  )
}

export function normalizeRelativeMemoryPath(pathValue: string): string {
  return pathValue.split(sep).join("/")
}
