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
import { Readable } from "node:stream"
import {
  InvalidImageDataError,
  inspectImageBytes,
} from "../kernel/image-metadata.ts"
import { videoContainer } from "../kernel/video-container.ts"
import type {
  AssetCreateUrlResponse,
  AssetResource,
} from "../protocol/asset-access.ts"
import {
  workspaceImageMime,
  workspaceMediaMime,
} from "../shared/workspace-media.ts"

export const ASSET_API_PREFIX = "/api/assets"

// Bound single-image reads and in-memory opaque grant tracking so a burst of
// chat images or a hostile file cannot exhaust memory or file descriptors.
const MAX_IMAGE_BYTES = 16 * 1024 * 1024
// PDF.js reserves a typed array for the entire document even in range mode.
// Cap that buffer at the cost of one 32-megapixel RGBA image.
const MAX_DOCUMENT_BYTES = 128 * 1024 * 1024
// Same decoded-pixel ceiling as T3's fallback image worker (a8f9f9d06).
const MAX_TIFF_PIXELS = 32_000_000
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
    readonly selectRange?: (
      size: number,
    ) => { start: number; end: number } | undefined
  }): Promise<ResolvedAssetHttpResponse | undefined>
  revokeAll(): void
}>

export type AssetAccessOptions = Readonly<{
  /** Internal application paths (state, config, credentials) denied to asset reads. */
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
  maxBytes: number
  device: bigint
  inode: bigint
  revision: string
  expiresAt: number
}>

type InspectedAsset = Readonly<{
  mimeType: string
  width?: number | undefined
  height?: number | undefined
}>

type OpenedAssetFile = Readonly<{
  handle: FileHandle
  info: BigIntStats
  revision: string
}>

function assetByteLimit(resource: AssetResource, mimeType: string): number {
  // Audio and video only need offsets representable by Node's seek API.
  if (resource.kind === "workspace-media") return Number.MAX_SAFE_INTEGER
  // Preserve the smaller conversation budget. SVG validation and TIFF
  // conversion can also read the entire input into server memory.
  if (
    resource.kind === "conversation-image" ||
    mimeType === "image/svg+xml" ||
    mimeType === "image/tiff"
  )
    return MAX_IMAGE_BYTES
  return MAX_DOCUMENT_BYTES
}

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
      const target = await resolveAssetPath(
        resource,
        allowExternalConversationImages,
      )
      const imageSessionId =
        resource.kind === "conversation-image" ? resource.sessionId : undefined
      if (!(await canReadPath(target.canonicalPath, imageSessionId))) {
        throw new AssetAccessError("Asset path is not allowed.", "forbidden")
      }
      const maxBytes = assetByteLimit(resource, target.mimeType)
      const opened = await openVerifiedAssetFile({ ...target, maxBytes })
      let inspected: InspectedAsset
      try {
        inspected = await inspectOpenedAsset(opened, target.mimeType)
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
        maxBytes,
        device: opened.info.dev,
        inode: opened.info.ino,
        revision: opened.revision,
        expiresAt,
      })
      return {
        url: `${ASSET_API_PREFIX}/${token}/${encodeURIComponent(fileBasename)}`,
        expiresAt,
        mimeType: responseMime(inspected.mimeType),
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

      let opened: OpenedAssetFile
      try {
        opened = await openVerifiedAssetFile(grant)
      } catch {
        return undefined
      }

      let handedOff = false
      try {
        const image = grant.mimeType.startsWith("image/")
        // Each seek must read the same revision, including after in-place edits.
        if (!image && opened.revision !== grant.revision) return undefined
        await inspectOpenedAsset(opened, grant.mimeType)
        const mimeType = responseMime(grant.mimeType)
        const etag = `W/"${opened.revision}"`
        const cacheControl = "private, no-store"
        const contentSecurityPolicy = "sandbox; default-src 'none'"
        if (matchesIfNoneMatch(input.ifNoneMatch, etag)) {
          return {
            kind: "not_modified",
            mimeType,
            etag,
            cacheControl,
            contentSecurityPolicy,
          }
        }
        const size = Number(opened.info.size)
        if (grant.mimeType === "image/tiff") {
          // Chromium cannot display TIFF. Decode just the first page from the
          // verified handle, never by reopening a renderer-supplied path.
          const { default: sharp } = await import("sharp")
          const bytes = await readBytesFromStart(opened.handle, size)
          if (!matchesImageHeader(bytes, grant.mimeType)) return undefined
          const png = await sharp(bytes, { limitInputPixels: MAX_TIFF_PIXELS })
            .autoOrient()
            .png()
            .toBuffer()
          return {
            kind: "stream",
            mimeType,
            size: png.length,
            etag,
            cacheControl,
            contentSecurityPolicy,
            stream: Readable.from([png]),
          }
        }
        const range = image ? undefined : input.selectRange?.(size)
        const stream = opened.handle.createReadStream({
          start: range?.start ?? 0,
          end: range?.end ?? size - 1,
          autoClose: true,
        })
        handedOff = true
        return {
          kind: "stream",
          mimeType,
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

function responseMime(mimeType: string): string {
  return mimeType === "image/tiff" ? "image/png" : mimeType
}

async function resolveAssetPath(
  resource: AssetResource,
  allowExternalConversationImages: boolean,
): Promise<Readonly<{ canonicalPath: string; mimeType: string }>> {
  if (resource.kind !== "conversation-image") {
    return resolveWorkspaceAssetPath(
      resource.cwd,
      resource.path,
      resource.kind === "workspace-image"
        ? workspaceImageMime
        : resource.kind === "workspace-media"
          ? workspaceMediaMime
          : (extension) =>
              extension === ".pdf" ? "application/pdf" : undefined,
    )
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
    return resolveWorkspaceAssetPath(resource.cwd, rawPath)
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
      return resolveWorkspaceAssetPath(resource.cwd, rel)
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

async function resolveWorkspaceAssetPath(
  cwd: string,
  path: string,
  mimeFromExtension = imageMimeFromExtension,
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
  const expectedMime = mimeFromExtension(extname(path).toLowerCase())
  if (expectedMime === undefined) {
    throw new AssetAccessError(
      "Unsupported workspace asset type.",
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
  const canonicalMime = mimeFromExtension(extname(canonicalPath).toLowerCase())
  if (canonicalMime !== expectedMime) {
    throw new AssetAccessError(
      "Workspace asset type does not match its target.",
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

async function openVerifiedAssetFile(
  target:
    | Readonly<{ canonicalPath: string; maxBytes: number }>
    | IssuedAssetGrant,
): Promise<OpenedAssetFile> {
  const { canonicalPath, maxBytes } = target
  const before = await lstatOrThrow(canonicalPath)
  if (!before.isFile()) {
    throw new AssetAccessError(
      "Only regular files can be previewed.",
      "forbidden",
    )
  }
  if (before.size <= 0n || before.size > maxBytes) {
    throw new AssetAccessError(
      "File is empty or exceeds the preview size limit.",
      "invalid_input",
    )
  }
  if (
    "device" in target &&
    (before.dev !== target.device || before.ino !== target.inode)
  ) {
    throw new AssetAccessError("Asset file changed.", "conflict")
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
      info.size > maxBytes
    ) {
      throw new AssetAccessError(
        "Asset file changed while opening.",
        "conflict",
      )
    }
    if ((await realpathOrThrow(canonicalPath)) !== canonicalPath) {
      throw new AssetAccessError(
        "Asset path changed while opening.",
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

async function inspectOpenedAsset(
  { handle, info }: OpenedAssetFile,
  expectedMime: string,
): Promise<InspectedAsset> {
  const size = Number(info.size)
  if (expectedMime === "application/pdf") {
    // Match PDF.js's header scan, which tolerates leading bytes.
    const header = await readBytesFromStart(handle, Math.min(size, 1024))
    if (!header.includes("%PDF-"))
      throw new AssetAccessError("File is not a PDF.", "invalid_input")
    return { mimeType: expectedMime }
  }
  if (!expectedMime.startsWith("image/")) {
    // The longest signature we check is WebM's EBML segment in the first 256 bytes.
    const header = await readBytesFromStart(handle, Math.min(size, 256))
    if (!matchesMediaHeader(header, expectedMime))
      throw new AssetAccessError(
        "Media contents do not match the file extension.",
        "invalid_input",
      )
    return { mimeType: expectedMime }
  }
  const initialLength = Math.min(size, IMAGE_HEADER_PROBE_BYTES)
  let bytes = await readBytesFromStart(handle, initialLength)
  if (
    expectedMime === "image/bmp" ||
    expectedMime === "image/x-icon" ||
    expectedMime === "image/avif" ||
    expectedMime === "image/tiff"
  ) {
    if (!matchesImageHeader(bytes, expectedMime))
      throw new AssetAccessError(
        "Image contents do not match its file extension.",
        "invalid_input",
      )
    return { mimeType: expectedMime }
  }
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
    // initial probe window. Keep the retry bounded for streamed workspace files.
    if (
      error instanceof InvalidImageDataError &&
      expectedMime === "image/jpeg" &&
      size > initialLength
    ) {
      const full = await readBytesFromStart(
        handle,
        Math.min(size, MAX_IMAGE_BYTES),
      )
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

function matchesImageHeader(header: Buffer, mime: string): boolean {
  if (header.length < 8) return false
  switch (mime) {
    case "image/bmp":
      return header.length >= 26 && header.toString("latin1", 0, 2) === "BM"
    case "image/x-icon":
      return (
        header.length >= 22 &&
        header.readUInt32LE() === 0x10000 &&
        header.readUInt16LE(4) > 0
      )
    case "image/tiff":
      return (
        header.readUInt32BE() === 0x49492a00 ||
        header.readUInt32BE() === 0x4d4d002a
      )
    case "image/avif": {
      if (header.toString("latin1", 4, 8) !== "ftyp") return false
      const end = Math.min(header.readUInt32BE(), header.length)
      for (let offset = 8; offset + 4 <= end; offset += 4) {
        if (offset === 12) continue // minor version, not a brand
        const brand = header.toString("latin1", offset, offset + 4)
        if (brand === "avif" || brand === "avis") return true
      }
      return false
    }
    default:
      return false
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

function matchesMediaHeader(header: Buffer, mime: string): boolean {
  if (header.length < 12) return false
  const signature = header.toString("latin1", 0, 4)
  const frame = header.readUInt16BE()
  switch (mime) {
    case "audio/wav":
      return signature === "RIFF" && header.toString("latin1", 8, 12) === "WAVE"
    case "audio/flac":
      return signature === "fLaC"
    case "audio/ogg":
    case "video/ogg":
      return signature === "OggS" && header[4] === 0
    case "audio/mpeg":
      return signature.startsWith("ID3") || (frame & 0xffe6) === 0xffe2
    case "audio/aac":
      return signature.startsWith("ID3") || (frame & 0xfff6) === 0xfff0
    case "audio/mp4":
      return (
        header.toString("latin1", 4, 12) === "ftypM4A " ||
        videoContainer(header) === "video/mp4"
      )
    case "audio/webm":
      return videoContainer(header) === "video/webm"
    default:
      return videoContainer(header) === mime
  }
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
    return new AssetAccessError("Asset path does not exist.", "not_found")
  }
  if (code === "EACCES" || code === "EPERM" || code === "ELOOP") {
    return new AssetAccessError("Asset path cannot be accessed.", "forbidden")
  }
  if (error instanceof AssetAccessError) return error
  throw error
}
