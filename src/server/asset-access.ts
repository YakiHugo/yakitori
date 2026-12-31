import { randomBytes } from "node:crypto"
import { type BigIntStats, constants } from "node:fs"
import { type FileHandle, lstat, open, realpath, stat } from "node:fs/promises"
import {
  basename,
  extname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path"
import type { Readable } from "node:stream"
import {
  inspectImageBytes,
  InvalidImageDataError,
} from "../kernel/image-metadata.ts"
import type {
  AssetCreateUrlResponse,
  AssetResource,
} from "../protocol/asset-access.ts"

export const ASSET_API_PREFIX = "/api/assets"

// Bound single-image reads and in-memory opaque grant tracking so a burst of
// chat images or a hostile file cannot exhaust memory or file descriptors.
const MAX_IMAGE_BYTES = 16 * 1024 * 1024
const IMAGE_HEADER_PROBE_BYTES = 64 * 1024
const DEFAULT_GRANT_TTL_MS = 60 * 60 * 1000
const MAX_ACTIVE_GRANTS = 2_048

export class AssetAccessError extends Error {
  readonly code: "invalid_input" | "not_found" | "forbidden" | "conflict"

  constructor(
    message: string,
    code: "invalid_input" | "not_found" | "forbidden" | "conflict",
  ) {
    super(message)
    this.name = "AssetAccessError"
    this.code = code
  }
}

export type ResolvedAssetStream = Readonly<{
  kind: "stream"
  mimeType: string
  size: number
  etag: string
  cacheControl: string
  contentSecurityPolicy: string
  stream: Readable
}>

export type ResolvedAssetNotModified = Readonly<{
  kind: "not_modified"
  mimeType: string
  etag: string
  cacheControl: string
  contentSecurityPolicy: string
}>

export type ResolvedAssetHttpResponse =
  | ResolvedAssetStream
  | ResolvedAssetNotModified

export type AssetAccessService = Readonly<{
  createUrl(resource: AssetResource): Promise<AssetCreateUrlResponse>
  resolveHttp(input: {
    readonly token: string
    readonly filename: string
    readonly ifNoneMatch?: string | undefined
  }): Promise<ResolvedAssetHttpResponse | undefined>
  revokeAll(): void
}>

export type AssetAccessOptions = Readonly<{
  /** Internal application paths (state, config, credentials) denied to image reads. */
  internalRoots?: readonly string[]
  /** Expected directory under the canonical store, derived from server metadata. */
  resolveSessionFilesRoot?(sessionId: string): Promise<string | undefined>
  /** Grant lifetime in milliseconds (defaults to 1 hour). */
  ttlMs?: number
  /** Clock hook for deterministic tests. */
  now?: () => number
  /** Whether local-mode conversation messages may read external absolute images. */
  allowExternalConversationImages?: boolean
}>

type IssuedAssetGrant = Readonly<{
  canonicalPath: string
  imageSessionId: string | undefined
  basename: string
  mimeType: string
  device: bigint
  inode: bigint
  revision: string
  expiresAt: number
}>

type InspectedImage = Readonly<{
  mimeType: string
  width?: number | undefined
  height?: number | undefined
}>

type OpenedImageFile = Readonly<{
  handle: FileHandle
  info: BigIntStats
  revision: string
}>

export function createAssetAccess(
  options: AssetAccessOptions = {},
): AssetAccessService {
  const ttlMs = options.ttlMs ?? DEFAULT_GRANT_TTL_MS
  const now = options.now ?? (() => Date.now())
  const allowExternalConversationImages =
    options.allowExternalConversationImages ?? true
  const rawInternalRoots = (options.internalRoots ?? [])
    .filter((entry) => entry.length > 0)
    .map((entry) => resolve(entry))
  const grants = new Map<string, IssuedAssetGrant>()

  const canReadPath = async (
    canonicalPath: string,
    imageSessionId: string | undefined,
  ): Promise<boolean> => {
    if (hasGitSegment(canonicalPath) || isPosixDevicePath(canonicalPath))
      return false
    const resolved = new Set<string>()
    for (const root of rawInternalRoots) {
      resolved.add(root)
      try {
        resolved.add(await realpath(root))
      } catch {
        // An internal directory that has not been created yet still stays blocked
        // by its resolved lexical path.
      }
    }
    const blocked = [...resolved].filter((root) =>
      isWithinRoot(root, canonicalPath),
    )
    if (blocked.length === 0) return true
    if (!imageSessionId || !options.resolveSessionFilesRoot) return false

    // Compare the real file to the expected directory. Following a symlink
    // on the directory itself could authorize a different session's files.
    const filesRoot = await options.resolveSessionFilesRoot(imageSessionId)
    return (
      filesRoot !== undefined &&
      isWithinRoot(filesRoot, canonicalPath) &&
      blocked.every(
        (root) => root !== filesRoot && isWithinRoot(root, filesRoot),
      )
    )
  }

  const pruneGrants = (currentTime: number): void => {
    for (const [token, grant] of grants) {
      if (grant.expiresAt <= currentTime) grants.delete(token)
    }
    while (grants.size >= MAX_ACTIVE_GRANTS) {
      const oldest = grants.keys().next().value
      if (oldest === undefined) break
      grants.delete(oldest)
    }
  }

  return {
    async createUrl(resource: AssetResource): Promise<AssetCreateUrlResponse> {
      const target = await resolveImagePath(
        resource,
        allowExternalConversationImages,
      )
      const imageSessionId =
        resource.kind === "conversation-image" ? resource.sessionId : undefined
      if (!(await canReadPath(target.canonicalPath, imageSessionId))) {
        throw new AssetAccessError("Image path is not allowed.", "forbidden")
      }
      const opened = await openVerifiedImageFile(target.canonicalPath)
      let inspected: InspectedImage
      try {
        inspected = await inspectOpenedImage(
          opened.handle,
          opened.info.size,
          target.mimeType,
        )
      } finally {
        await opened.handle.close()
      }

      const currentTime = now()
      pruneGrants(currentTime)
      const token = randomBytes(24).toString("base64url")
      const expiresAt = currentTime + ttlMs
      const fileBasename = basename(target.canonicalPath)
      grants.set(token, {
        canonicalPath: target.canonicalPath,
        imageSessionId,
        basename: fileBasename,
        mimeType: inspected.mimeType,
        device: opened.info.dev,
        inode: opened.info.ino,
        revision: opened.revision,
        expiresAt,
      })
      return {
        url: `${ASSET_API_PREFIX}/${token}/${encodeURIComponent(fileBasename)}`,
        expiresAt,
        mimeType: inspected.mimeType,
        revision: opened.revision,
        ...(inspected.width === undefined ? {} : { width: inspected.width }),
        ...(inspected.height === undefined ? {} : { height: inspected.height }),
      }
    },

    async resolveHttp(input): Promise<ResolvedAssetHttpResponse | undefined> {
      const grant = grants.get(input.token)
      if (grant === undefined) return undefined
      if (grant.expiresAt <= now()) {
        grants.delete(input.token)
        return undefined
      }
      if (input.filename !== grant.basename) return undefined

      if (!(await canReadPath(grant.canonicalPath, grant.imageSessionId))) {
        grants.delete(input.token)
        return undefined
      }

      let opened: OpenedImageFile
      try {
        opened = await openVerifiedImageFile(grant.canonicalPath, {
          device: grant.device,
          inode: grant.inode,
        })
      } catch {
        return undefined
      }

      let handedOff = false
      try {
        await inspectOpenedImage(
          opened.handle,
          opened.info.size,
          grant.mimeType,
        )
        const etag = `W/"${opened.revision}"`
        const cacheControl = "private, no-store"
        const contentSecurityPolicy = "sandbox; default-src 'none'"
        if (matchesIfNoneMatch(input.ifNoneMatch, etag)) {
          return {
            kind: "not_modified",
            mimeType: grant.mimeType,
            etag,
            cacheControl,
            contentSecurityPolicy,
          }
        }
        const size = Number(opened.info.size)
        const stream = opened.handle.createReadStream({
          start: 0,
          end: size - 1,
          autoClose: true,
        })
        handedOff = true
        return {
          kind: "stream",
          mimeType: grant.mimeType,
          size,
          etag,
          cacheControl,
          contentSecurityPolicy,
          stream,
        }
      } catch {
        return undefined
      } finally {
        if (!handedOff) await opened.handle.close().catch(() => {})
      }
    },

    revokeAll(): void {
      grants.clear()
    },
  }
}

async function resolveImagePath(
  resource: AssetResource,
  allowExternalConversationImages: boolean,
): Promise<Readonly<{ canonicalPath: string; mimeType: string }>> {
  if (resource.kind === "workspace-image") {
    return resolveWorkspaceImagePath(resource.cwd, resource.path)
  }
  const rawPath = resource.path
  if (!rawPath || rawPath.includes("\0") || isNetworkOrDevicePath(rawPath)) {
    throw new AssetAccessError("Image path is not allowed.", "invalid_input")
  }
  if (!isAbsolute(rawPath)) {
    if (!resource.cwd) {
      throw new AssetAccessError(
        "Workspace root is required for relative image paths.",
        "invalid_input",
      )
    }
    return resolveWorkspaceImagePath(resource.cwd, rawPath)
  }
  if (hasGitSegment(rawPath) || isPosixDevicePath(rawPath)) {
    throw new AssetAccessError("Image path is not allowed.", "forbidden")
  }
  if (resource.cwd) {
    const lexicalCwd = resolve(resource.cwd)
    const canonicalCwd = await resolveWorkspaceRoot(resource.cwd)
    const candidate = resolve(rawPath)
    const matchedRoot = isWithinRoot(canonicalCwd, candidate)
      ? canonicalCwd
      : isWithinRoot(lexicalCwd, candidate)
        ? lexicalCwd
        : undefined
    if (matchedRoot !== undefined) {
      const rel = relative(matchedRoot, candidate)
      if (!rel) {
        throw new AssetAccessError(
          "Image path must reference a file.",
          "invalid_input",
        )
      }
      return resolveWorkspaceImagePath(resource.cwd, rel)
    }
  }
  if (!allowExternalConversationImages) {
    throw new AssetAccessError(
      "External image paths are not allowed in this context.",
      "forbidden",
    )
  }
  const candidate = resolve(rawPath)
  const expectedMime = imageMimeFromExtension(extname(candidate).toLowerCase())
  if (expectedMime === undefined) {
    throw new AssetAccessError(
      "Only PNG, JPEG, WebP, GIF, and SVG images can be previewed.",
      "invalid_input",
    )
  }
  // Refuse a final-component symlink pointing to another directory while still
  // allowing canonical OS parent links such as /tmp -> /private/tmp on macOS.
  const leafStat = await lstatOrThrow(candidate)
  if (!leafStat.isFile()) {
    throw new AssetAccessError(
      "Only regular local image files can be previewed.",
      "forbidden",
    )
  }
  const canonicalPath = await realpathOrThrow(candidate)
  const canonicalMime = imageMimeFromExtension(
    extname(canonicalPath).toLowerCase(),
  )
  if (canonicalMime !== expectedMime) {
    throw new AssetAccessError(
      "Only PNG, JPEG, WebP, GIF, and SVG images can be previewed.",
      "invalid_input",
    )
  }
  return { canonicalPath, mimeType: canonicalMime }
}

async function resolveWorkspaceImagePath(
  cwd: string,
  path: string,
): Promise<Readonly<{ canonicalPath: string; mimeType: string }>> {
  if (
    !path ||
    isAbsolute(path) ||
    path.includes("\0") ||
    isNetworkOrDevicePath(path)
  ) {
    throw new AssetAccessError(
      "path must be relative to the workspace.",
      "invalid_input",
    )
  }
  const expectedMime = imageMimeFromExtension(extname(path).toLowerCase())
  if (expectedMime === undefined) {
    throw new AssetAccessError(
      "Only PNG, JPEG, WebP, GIF, and SVG images can be previewed.",
      "invalid_input",
    )
  }
  const canonicalCwd = await resolveWorkspaceRoot(cwd)
  const candidate = resolve(canonicalCwd, path)
  if (!isWithinRoot(canonicalCwd, candidate)) {
    throw new AssetAccessError(
      "Path must stay within the workspace.",
      "forbidden",
    )
  }
  if (hasGitSegment(relative(canonicalCwd, candidate))) {
    throw new AssetAccessError(
      "Git internal files cannot be previewed.",
      "forbidden",
    )
  }
  const canonicalPath = await realpathOrThrow(candidate)
  if (!isWithinRoot(canonicalCwd, canonicalPath)) {
    throw new AssetAccessError(
      "Path must stay within the workspace.",
      "forbidden",
    )
  }
  const canonicalMime = imageMimeFromExtension(
    extname(canonicalPath).toLowerCase(),
  )
  if (canonicalMime !== expectedMime) {
    throw new AssetAccessError(
      "Only PNG, JPEG, WebP, GIF, and SVG images can be previewed.",
      "invalid_input",
    )
  }
  return { canonicalPath, mimeType: canonicalMime }
}

async function resolveWorkspaceRoot(cwd: string): Promise<string> {
  if (!isAbsolute(cwd) || cwd.includes("\0") || isNetworkOrDevicePath(cwd)) {
    throw new AssetAccessError(
      "cwd must be a local absolute directory path.",
      "invalid_input",
    )
  }
  const canonical = await realpathOrThrow(cwd)
  const info = await statOrThrow(canonical)
  if (!info.isDirectory()) {
    throw new AssetAccessError("cwd must be a directory.", "invalid_input")
  }
  return canonical
}

async function openVerifiedImageFile(
  canonicalPath: string,
  expectedIdentity?: Readonly<{ device: bigint; inode: bigint }>,
): Promise<OpenedImageFile> {
  const before = await lstatOrThrow(canonicalPath)
  if (!before.isFile()) {
    throw new AssetAccessError(
      "Only regular image files can be previewed.",
      "forbidden",
    )
  }
  if (before.size <= 0n || before.size > BigInt(MAX_IMAGE_BYTES)) {
    throw new AssetAccessError(
      `Image must be between 1 and ${MAX_IMAGE_BYTES} bytes.`,
      "invalid_input",
    )
  }
  if (
    expectedIdentity !== undefined &&
    (before.dev !== expectedIdentity.device ||
      before.ino !== expectedIdentity.inode)
  ) {
    throw new AssetAccessError("Image file changed.", "conflict")
  }
  const flags =
    constants.O_RDONLY |
    (process.platform === "win32"
      ? 0
      : constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0))
  let handle: FileHandle
  try {
    handle = await open(canonicalPath, flags)
  } catch (error) {
    throw mapFsError(error)
  }
  let accepted = false
  try {
    const info = await handle.stat({ bigint: true })
    if (
      !info.isFile() ||
      info.dev !== before.dev ||
      info.ino !== before.ino ||
      info.size <= 0n ||
      info.size > BigInt(MAX_IMAGE_BYTES)
    ) {
      throw new AssetAccessError(
        "Image file changed while opening.",
        "conflict",
      )
    }
    if (
      expectedIdentity !== undefined &&
      (info.dev !== expectedIdentity.device ||
        info.ino !== expectedIdentity.inode)
    ) {
      throw new AssetAccessError("Image file changed.", "conflict")
    }
    if ((await realpathOrThrow(canonicalPath)) !== canonicalPath) {
      throw new AssetAccessError(
        "Image path changed while opening.",
        "conflict",
      )
    }
    accepted = true
    return {
      handle,
      info,
      revision: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
    }
  } finally {
    if (!accepted) await handle.close().catch(() => {})
  }
}

async function inspectOpenedImage(
  handle: FileHandle,
  sizeBigInt: bigint,
  expectedMime: string,
): Promise<InspectedImage> {
  const size = Number(sizeBigInt)
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_IMAGE_BYTES) {
    throw new AssetAccessError(
      `Image exceeds the ${MAX_IMAGE_BYTES}-byte limit.`,
      "invalid_input",
    )
  }
  const initialLength = Math.min(size, IMAGE_HEADER_PROBE_BYTES)
  let bytes = await readBytesFromStart(handle, initialLength)
  if (expectedMime === "image/svg+xml") {
    if (size > initialLength) bytes = await readBytesFromStart(handle, size)
    if (bytes.includes(0)) {
      throw new AssetAccessError(
        "SVG file is not valid UTF-8.",
        "invalid_input",
      )
    }
    let text: string
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    } catch {
      throw new AssetAccessError(
        "SVG file is not valid UTF-8.",
        "invalid_input",
      )
    }
    if (!/<svg[\s>]/i.test(text)) {
      throw new AssetAccessError(
        "File is not a valid SVG image.",
        "invalid_input",
      )
    }
    return { mimeType: "image/svg+xml" }
  }
  try {
    const metadata = inspectImageBytes(bytes)
    if (metadata.mediaType !== expectedMime) {
      throw new AssetAccessError(
        "Image contents do not match its file extension.",
        "invalid_input",
      )
    }
    return {
      mimeType: metadata.mediaType,
      width: metadata.width,
      height: metadata.height,
    }
  } catch (error) {
    // JPEG files with large EXIF/ICC headers may place the SOF frame past the
    // initial probe window; retry once with the bounded full file before failing.
    if (
      error instanceof InvalidImageDataError &&
      expectedMime === "image/jpeg" &&
      size > initialLength
    ) {
      const full = await readBytesFromStart(handle, size)
      try {
        const metadata = inspectImageBytes(full)
        if (metadata.mediaType !== expectedMime) {
          throw new AssetAccessError(
            "Image contents do not match its file extension.",
            "invalid_input",
          )
        }
        return {
          mimeType: metadata.mediaType,
          width: metadata.width,
          height: metadata.height,
        }
      } catch (retryError) {
        if (retryError instanceof AssetAccessError) throw retryError
        throw new AssetAccessError(
          "File is not a valid image.",
          "invalid_input",
        )
      }
    }
    if (error instanceof AssetAccessError) throw error
    throw new AssetAccessError("File is not a valid image.", "invalid_input")
  }
}

async function readBytesFromStart(
  handle: FileHandle,
  length: number,
): Promise<Buffer> {
  const buffer = Buffer.alloc(length)
  let offset = 0
  while (offset < length) {
    const { bytesRead } = await handle.read(
      buffer,
      offset,
      length - offset,
      offset,
    )
    if (bytesRead === 0) break
    offset += bytesRead
  }
  return buffer.subarray(0, offset)
}

function imageMimeFromExtension(extension: string): string | undefined {
  switch (extension) {
    case ".png":
      return "image/png"
    case ".jpg":
    case ".jpeg":
      return "image/jpeg"
    case ".webp":
      return "image/webp"
    case ".gif":
      return "image/gif"
    case ".svg":
      return "image/svg+xml"
  }
}

function isNetworkOrDevicePath(path: string): boolean {
  return path.startsWith("\\\\") || path.startsWith("//")
}

function isPosixDevicePath(path: string): boolean {
  if (process.platform === "win32") return false
  const normalized = resolve(path)
  return normalized === "/dev" || normalized.startsWith("/dev/")
}

function hasGitSegment(path: string): boolean {
  return path.split(/[\\/]/).some((segment) => segment.toLowerCase() === ".git")
}

function isWithinRoot(root: string, target: string): boolean {
  const rel = relative(root, target)
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
  )
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false
  const stripWeak = (value: string) => value.trim().replace(/^w\//i, "")
  const target = stripWeak(etag)
  return header
    .split(",")
    .some((part) => part.trim() === "*" || stripWeak(part) === target)
}

async function lstatOrThrow(path: string): Promise<BigIntStats> {
  try {
    return await lstat(path, { bigint: true })
  } catch (error) {
    throw mapFsError(error)
  }
}

async function statOrThrow(path: string): Promise<BigIntStats> {
  try {
    return await stat(path, { bigint: true })
  } catch (error) {
    throw mapFsError(error)
  }
}

async function realpathOrThrow(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    throw mapFsError(error)
  }
}

function mapFsError(error: unknown): AssetAccessError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === "ENOENT" || code === "ENOTDIR") {
    return new AssetAccessError("Image path does not exist.", "not_found")
  }
  if (code === "EACCES" || code === "EPERM" || code === "ELOOP") {
    return new AssetAccessError("Image path cannot be accessed.", "forbidden")
  }
  if (error instanceof AssetAccessError) return error
  throw error
}
