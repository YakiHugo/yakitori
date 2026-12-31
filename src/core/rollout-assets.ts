import { createHash, randomUUID } from "node:crypto"
import { constants, type ReadStream } from "node:fs"
import {
  type FileHandle,
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  stat,
} from "node:fs/promises"
import { basename, dirname, join, posix, resolve, sep } from "node:path"
import { ATTACHMENT_FILE_SAFETY_BYTES } from "../protocol/attachment-upload.ts"
import { isStorageKey } from "../kernel/ids.ts"
import { inspectImageBytes } from "../kernel/image-metadata.ts"
import { videoContainer } from "../kernel/video-container.ts"
import { attachmentFiles, isVideoFile } from "../protocol/asset-types.ts"
import type {
  AssetSource,
  AttachmentFile,
  RolloutAssetReference,
  UserAttachment,
} from "../protocol/asset-types.ts"

export type StoredAttachment = AttachmentFile &
  Readonly<{ file: RolloutAssetReference }>

// Bound disk snapshots, allocations and parser input independently of provider
// quotas. A request may contain multiple attachments subject to runtime budgets.
const MAX_IMAGE_METADATA_BYTES = 1024 * 1024

export type AttachmentBytesInput = {
  readonly name: string
  readonly data: Uint8Array
}

export class AttachmentConflictError extends Error {
  override readonly name = "AttachmentConflictError"
}

export type PreparedAttachments = {
  readonly attachments: readonly UserAttachment[]
  rollback(): Promise<void>
}

export type RolloutAssetMutationLease = <T>(
  rolloutId: string,
  mutate: () => Promise<T>,
  toolDirectory?: string,
) => Promise<T>

export type RolloutAssetStore = {
  initialize(): Promise<void>
  withRolloutAssetMutation: RolloutAssetMutationLease
  retainEphemeralRolloutAssets(rolloutId: string): () => void
}

export type RolloutAssets = {
  saveToolFile(
    rolloutId: string,
    toolCallId: string,
    name: string,
    bytes: Uint8Array,
  ): Promise<{ reference: RolloutAssetReference; path: string }>

  importAttachmentPaths(
    rolloutId: string,
    ownerId: string,
    paths: readonly string[],
  ): Promise<readonly StoredAttachment[]>
  importAttachmentBytes(
    rolloutId: string,
    ownerId: string,
    items: readonly AttachmentBytesInput[],
  ): Promise<readonly StoredAttachment[]>
  promoteAttachments(
    rolloutId: string,
    ownerId: string,
    attachments: readonly (UserAttachment | AttachmentFile)[],
  ): Promise<PreparedAttachments>
  copyAttachments(
    rolloutId: string,
    ownerId: string,
    attachments: readonly (UserAttachment | AttachmentFile)[],
  ): Promise<PreparedAttachments>
  discardRequestAttachments(rolloutId: string, ownerId: string): Promise<void>
  discardDraftAttachments(attachments: readonly AttachmentFile[]): Promise<void>
  discardEphemeralRolloutFiles(rolloutId: string): Promise<void>
  read(reference: AssetSource): Promise<Buffer>
  openRead(
    reference: AssetSource,
    selectRange?: (
      totalBytes: number,
    ) => { start: number; end: number } | undefined,
  ): Promise<{ readonly stream: ReadStream; readonly totalBytes: number }>
  resolve(reference: AssetSource): string
}

export function createRolloutAssets(
  storageRoot: string,
  options: Readonly<{
    withMutationLease: RolloutAssetMutationLease
    validatePdf?: (bytes: Uint8Array) => Promise<void>
    validateImage?: (bytes: Uint8Array) => Promise<void>
  }>,
): RolloutAssets {
  const storageRootPath = resolve(storageRoot)
  const root = join(storageRootPath, "files")
  const filesDirectory = (id: string) => join(root, id)

  function resolveReference(reference: AssetSource): string {
    if ("url" in reference)
      throw new Error("External URLs are not owned rollout files.")
    requireRolloutId(reference.rolloutId)
    requireRelativeFilePath(reference.path)
    const filesDir = filesDirectory(reference.rolloutId)
    const path = resolve(filesDir, reference.path)
    if (path !== filesDir && !path.startsWith(`${filesDir}${sep}`)) {
      throw new Error("Rollout asset path escapes its rollout directory.")
    }
    return path
  }

  return {
    async discardEphemeralRolloutFiles(rolloutId) {
      requireRolloutId(rolloutId)
      await options.withMutationLease(rolloutId, () =>
        rm(join(root, rolloutId), { recursive: true, force: true }),
      )
    },
    async importAttachmentPaths(rolloutId, ownerId, paths) {
      requireRolloutId(rolloutId)
      requirePathSegment(ownerId, "attachment owner")
      return options.withMutationLease(rolloutId, async () => {
        const ownerDirectory = fileNameForId(ownerId)
        const attachments: StoredAttachment[] = []
        const createdPaths: string[] = []
        try {
          for (const [index, sourcePath] of paths.entries()) {
            const name = basename(sourcePath)
            requireAttachmentName(name)
            const snapshot = await copyAttachmentSnapshot({
              validatePdf: options.validatePdf,
              validateImage: options.validateImage,
              root: join(root, rolloutId),
              sourcePath,
              stagingDirectory: join(
                filesDirectory(rolloutId),
                "attachments",
                "staging",
                ownerDirectory,
              ),
            })
            const reference = attachmentReference(
              rolloutId,
              "staging",
              ownerDirectory,
              index,
              snapshot.mediaType,
            )
            const targetPath = resolveReference(reference)
            try {
              await requireMatchingAttachmentSlot(targetPath)
              if (
                await linkOnce(
                  join(root, rolloutId),
                  snapshot.path,
                  targetPath,
                  snapshot.sizeBytes,
                )
              )
                createdPaths.push(targetPath)
            } finally {
              await rm(snapshot.path, { force: true })
            }
            attachments.push({
              name,
              mediaType: snapshot.mediaType,
              sizeBytes: snapshot.sizeBytes,
              ...(snapshot.mediaType.startsWith("image/")
                ? { detail: "high" as const }
                : {}),
              file: reference,
            })
          }
          return attachments
        } catch (error) {
          await Promise.all(
            createdPaths.map((path) => rm(path, { force: true })),
          )
          throw error
        }
      })
    },

    async importAttachmentBytes(rolloutId, ownerId, items) {
      requireRolloutId(rolloutId)
      requirePathSegment(ownerId, "attachment owner")
      return options.withMutationLease(rolloutId, async () => {
        const ownerDirectory = fileNameForId(ownerId)
        const attachments: StoredAttachment[] = []
        const createdPaths: string[] = []
        try {
          for (const [index, item] of items.entries()) {
            requireAttachmentName(item.name)
            requireAttachmentSize(item.data.byteLength)
            const bytes = Buffer.from(item.data)
            const { mediaType } = await inspectAttachmentBytes(bytes, options)
            const reference = attachmentReference(
              rolloutId,
              "staging",
              ownerDirectory,
              index,
              mediaType,
            )
            const targetPath = resolveReference(reference)
            await requireMatchingAttachmentSlot(targetPath)
            if (await writeOnce(join(root, rolloutId), targetPath, bytes))
              createdPaths.push(targetPath)
            attachments.push({
              name: item.name,
              mediaType,
              sizeBytes: bytes.byteLength,
              ...(mediaType.startsWith("image/")
                ? { detail: "high" as const }
                : {}),
              file: reference,
            })
          }
          return attachments
        } catch (error) {
          await Promise.all(
            createdPaths.map((path) => rm(path, { force: true })),
          )
          throw error
        }
      })
    },

    async promoteAttachments(rolloutId, ownerId, files) {
      const attachments = files.map(requireMessageAttachment)
      requireRolloutId(rolloutId)
      requirePathSegment(ownerId, "attachment owner")
      return options.withMutationLease(rolloutId, async () => {
        const ownerDirectory = fileNameForId(ownerId)
        const promoted: AttachmentFile[] = []
        const createdPaths: string[] = []
        const rollback = () =>
          Promise.all(
            createdPaths.map((path) => rm(path, { force: true })),
          ).then(() => undefined)
        try {
          for (const [index, attachment] of attachmentFiles(
            attachments,
          ).entries()) {
            if ("url" in attachment.file) {
              promoted.push(attachment)
              continue
            }
            requireDraftAttachment(rolloutId, attachment)
            const file = attachmentReference(
              rolloutId,
              "requests",
              ownerDirectory,
              index,
              attachment.mediaType,
            )
            const targetPath = resolveReference(file)
            await requireMatchingAttachmentSlot(targetPath)
            const existing = await inspectStoredAttachmentIfPresent(
              targetPath,
              options,
            )
            if (existing !== undefined) {
              requireMatchingAttachmentMetadata(existing, attachment, true)
              const sourcePath = resolveReference(attachment.file)
              const source = await inspectStoredAttachmentIfPresent(
                sourcePath,
                options,
              )
              if (source !== undefined) {
                requireMatchingAttachmentMetadata(source, attachment)
                const [sourceBytes, existingBytes] = await Promise.all([
                  readFile(sourcePath),
                  readFile(targetPath),
                ])
                if (!sourceBytes.equals(existingBytes)) {
                  throw new AttachmentConflictError(
                    "A different attachment already exists for this request.",
                  )
                }
              }
              promoted.push({ ...attachment, file })
              continue
            }
            const sourcePath = resolveReference(attachment.file)
            const source = await inspectStoredAttachment(sourcePath, options)
            requireMatchingAttachmentMetadata(source, attachment)
            if (
              await linkOnce(
                join(root, rolloutId),
                sourcePath,
                targetPath,
                source.sizeBytes,
              )
            ) {
              createdPaths.push(targetPath)
            }
            promoted.push({ ...attachment, file })
          }
          return {
            attachments: bindAttachmentFiles(attachments, promoted),
            rollback,
          }
        } catch (error) {
          await rollback()
          throw error
        }
      })
    },

    async copyAttachments(rolloutId, ownerId, files) {
      const attachments = files.map(requireMessageAttachment)
      requireRolloutId(rolloutId)
      requirePathSegment(ownerId, "attachment owner")
      return options.withMutationLease(rolloutId, async () => {
        const ownerDirectory = fileNameForId(ownerId)
        const copied: AttachmentFile[] = []
        const createdPaths: string[] = []
        const rollback = () =>
          Promise.all(
            createdPaths.map((path) => rm(path, { force: true })),
          ).then(() => undefined)
        try {
          for (const [index, attachment] of attachmentFiles(
            attachments,
          ).entries()) {
            if ("url" in attachment.file) {
              copied.push(attachment)
              continue
            }
            const sourcePath = resolveReference(attachment.file)
            const file = attachmentReference(
              rolloutId,
              "requests",
              ownerDirectory,
              index,
              attachment.mediaType,
            )
            const targetPath = resolveReference(file)
            await requireMatchingAttachmentSlot(targetPath)
            const existing = await inspectStoredAttachmentIfPresent(
              targetPath,
              options,
            )
            if (existing !== undefined)
              requireMatchingAttachmentMetadata(existing, attachment, true)
            const source =
              existing === undefined
                ? await inspectStoredAttachment(sourcePath, options)
                : await inspectStoredAttachmentIfPresent(sourcePath, options)
            // Like promotion, a copied request snapshot survives cleanup of
            // its original draft and remains available for lost-response retries.
            if (source === undefined) {
              copied.push({ ...attachment, file })
              continue
            }
            requireMatchingAttachmentMetadata(source, attachment)
            if (existing === undefined) {
              if (
                await linkOnce(
                  join(root, rolloutId),
                  sourcePath,
                  targetPath,
                  source.sizeBytes,
                )
              ) {
                createdPaths.push(targetPath)
              }
            } else {
              const [sourceBytes, existingBytes] = await Promise.all([
                readFile(sourcePath),
                readFile(targetPath),
              ])
              if (!sourceBytes.equals(existingBytes)) {
                throw new AttachmentConflictError(
                  "A different attachment already exists for this request.",
                )
              }
            }
            copied.push({ ...attachment, file })
          }
          return {
            attachments: bindAttachmentFiles(attachments, copied),
            rollback,
          }
        } catch (error) {
          await rollback()
          throw error
        }
      })
    },

    async discardRequestAttachments(rolloutId, ownerId) {
      requireRolloutId(rolloutId)
      requirePathSegment(ownerId, "attachment owner")
      await rm(
        join(
          filesDirectory(rolloutId),
          "attachments",
          "requests",
          fileNameForId(ownerId),
        ),
        { recursive: true, force: true },
      )
    },

    async discardDraftAttachments(attachments) {
      await Promise.all(
        attachments.map(async (attachment) => {
          if ("url" in attachment.file) return
          requireDraftAttachment(attachment.file.rolloutId, attachment)
          await rm(resolveReference(attachment.file), { force: true })
        }),
      )
    },

    async saveToolFile(rolloutId, toolCallId, name, bytes) {
      requireRolloutId(rolloutId)
      requirePathSegment(toolCallId, "tool call id")
      const reference = toolFileReference(rolloutId, toolCallId, name)
      const path = resolveReference(reference)
      return options.withMutationLease(
        rolloutId,
        async () => {
          await writeOnce(join(root, rolloutId), path, Buffer.from(bytes))
          return { reference, path }
        },
        posix.dirname(reference.path),
      )
    },

    async read(reference) {
      const path = resolveReference(reference)
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const stat = await handle.stat()
        if (!stat.isFile())
          throw new Error("Rollout asset is not a regular file.")
        return await handle.readFile()
      } finally {
        await handle.close()
      }
    },

    async openRead(reference, selectRange) {
      const path = resolveReference(reference)
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const file = await handle.stat()
        if (!file.isFile())
          throw new Error("Rollout asset is not a regular file.")
        return {
          stream: handle.createReadStream(selectRange?.(file.size)),
          totalBytes: file.size,
        }
      } catch (error) {
        await handle.close()
        throw error
      }
    },

    resolve: resolveReference,
  }
}

function requireMessageAttachment(
  item: UserAttachment | AttachmentFile,
): UserAttachment {
  if ("storyboard" in item) return item
  if (isVideoFile(item))
    throw new Error("Video attachments require sampled frames.")
  return item
}

function bindAttachmentFiles(
  original: readonly UserAttachment[],
  stored: readonly AttachmentFile[],
): UserAttachment[] {
  let index = 0
  const next = () => {
    const item = stored[index++]
    if (!item) throw new Error("Missing promoted attachment file.")
    return item.file
  }
  return original.map((item) => {
    const file = next()
    return "storyboard" in item
      ? { ...item, file, storyboard: { ...item.storyboard, file: next() } }
      : { ...item, file }
  })
}

function requireRolloutId(rolloutId: string): void {
  if (isStorageKey(rolloutId)) return
  throw new Error(`Invalid rollout id ${rolloutId}.`)
}

function attachmentReference(
  rolloutId: string,
  namespace: "staging" | "requests",
  ownerDirectory: string,
  index: number,
  mediaType: UserAttachment["mediaType"],
): RolloutAssetReference {
  return {
    rolloutId,
    path: posix.join(
      "attachments",
      namespace,
      ownerDirectory,
      `${String(index + 1)}${attachmentExtension(mediaType)}`,
    ),
  }
}

type AttachmentValidators = Readonly<{
  validatePdf?: ((bytes: Uint8Array) => Promise<void>) | undefined
  validateImage?: ((bytes: Uint8Array) => Promise<void>) | undefined
}>

async function inspectAttachmentBytes(
  bytes: Buffer,
  validators: AttachmentValidators = {},
): Promise<{ mediaType: UserAttachment["mediaType"] }> {
  if (bytes.subarray(0, 5).toString("ascii") !== "%PDF-") {
    const mediaType = videoContainer(bytes)
    if (mediaType) return { mediaType }
    const metadata = inspectImageBytes(bytes)
    await validators.validateImage?.(bytes)
    return metadata
  }
  if (validators.validatePdf === undefined)
    throw new Error("PDF attachment validation is unavailable.")
  await validators.validatePdf(Uint8Array.from(bytes))
  return { mediaType: "application/pdf" }
}

async function inspectStoredAttachment(
  path: string,
  validators: AttachmentValidators = {},
): Promise<{ mediaType: AttachmentFile["mediaType"]; sizeBytes: number }> {
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const file = await handle.stat()
    if (!file.isFile())
      throw new Error("Draft attachment must be a non-empty regular file.")
    requireAttachmentSize(file.size)
    const header = Buffer.alloc(Math.min(file.size, MAX_IMAGE_METADATA_BYTES))
    const { bytesRead } = await handle.read(header, 0, header.byteLength, 0)
    if (bytesRead !== header.byteLength)
      throw new Error("Attachment changed while its metadata was being read.")
    // Only images and PDFs have server-side decoders. Avoid allocating another
    // full copy of the video for every snapshot promotion and retry.
    const video = videoContainer(header)
    if (video) return { mediaType: video, sizeBytes: file.size }
    const bytes =
      validators.validateImage !== undefined ||
      header.subarray(0, 5).toString("ascii") === "%PDF-"
        ? await readBoundedAttachment(handle, file.size)
        : header
    return {
      mediaType: (await inspectAttachmentBytes(bytes, validators)).mediaType,
      sizeBytes: file.size,
    }
  } finally {
    await handle.close()
  }
}

async function readBoundedAttachment(
  handle: FileHandle,
  sizeBytes: number,
): Promise<Buffer> {
  requireAttachmentSize(sizeBytes)
  const bytes = Buffer.alloc(sizeBytes)
  let offset = 0
  while (offset < sizeBytes) {
    const read = await handle.read(
      bytes,
      offset,
      Math.min(64 * 1024, sizeBytes - offset),
      offset,
    )
    if (read.bytesRead === 0)
      throw new Error("Attachment changed while being read.")
    offset += read.bytesRead
  }
  const extra = await handle.read(Buffer.alloc(1), 0, 1, sizeBytes)
  if (extra.bytesRead !== 0)
    throw new Error("Attachment changed while being read.")
  return bytes
}

async function inspectStoredAttachmentIfPresent(
  path: string,
  validators: AttachmentValidators = {},
) {
  try {
    return await inspectStoredAttachment(path, validators)
  } catch (error) {
    if (isNotFound(error)) return undefined
    throw error
  }
}

function requireMatchingAttachmentMetadata(
  stored: Awaited<ReturnType<typeof inspectStoredAttachment>>,
  attachment: AttachmentFile,
  conflictOnMismatch = false,
): void {
  if (
    stored.sizeBytes !== attachment.sizeBytes ||
    stored.mediaType !== attachment.mediaType
  ) {
    if (conflictOnMismatch)
      throw new AttachmentConflictError(
        "A different attachment already exists for this request.",
      )
    throw new Error("Draft attachment metadata does not match its file.")
  }
}

function requireAttachmentName(name: string): void {
  if (
    name.length === 0 ||
    Buffer.byteLength(name, "utf8") > 255 ||
    name.includes("\0")
  ) {
    throw new Error("Attachment name is invalid.")
  }
}

function requireDraftAttachment(
  rolloutId: string,
  attachment: AttachmentFile,
): void {
  if (
    "url" in attachment.file ||
    attachment.file.rolloutId !== rolloutId ||
    !isStagingAttachmentPath(attachment.file.path)
  ) {
    throw new Error("Attachment is not a draft owned by this rollout.")
  }
  requireAttachmentName(attachment.name)
}

function isStagingAttachmentPath(path: string): boolean {
  const segments = path.split("/")
  return (
    segments.length === 4 &&
    segments[0] === "attachments" &&
    segments[1] === "staging" &&
    segments[2] !== "" &&
    segments[3] !== ""
  )
}

function requireAttachmentSize(sizeBytes: number): void {
  if (
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes <= 0 ||
    sizeBytes > ATTACHMENT_FILE_SAFETY_BYTES
  ) {
    throw new Error(
      "Attachment must be a non-empty file within the 50 MB local safety boundary.",
    )
  }
}

async function copyAttachmentSnapshot(input: {
  readonly root: string
  readonly sourcePath: string
  readonly stagingDirectory: string
  readonly validatePdf: AttachmentValidators["validatePdf"]
  readonly validateImage: AttachmentValidators["validateImage"]
}) {
  // Open and bound the source before creating a snapshot; copyFile would copy an
  // arbitrarily large file, or a file growing during import, before validation.
  const source = await open(
    input.sourcePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  let temporaryPath: string | undefined
  try {
    const file = await source.stat()
    if (!file.isFile()) throw new Error("Attachment must be a regular file.")
    requireAttachmentSize(file.size)
    await ensureDirectoryChain(input.root, input.stagingDirectory)
    temporaryPath = join(
      input.stagingDirectory,
      `.snapshot-${randomUUID()}.tmp`,
    )
    const target = await open(temporaryPath, "wx", 0o600)
    try {
      const chunk = Buffer.alloc(64 * 1024)
      let offset = 0
      while (true) {
        const { bytesRead } = await source.read(
          chunk,
          0,
          chunk.byteLength,
          offset,
        )
        if (bytesRead === 0) break
        requireAttachmentSize(offset + bytesRead)
        await target.writeFile(chunk.subarray(0, bytesRead))
        offset += bytesRead
      }
      await target.sync()
    } finally {
      await target.close()
    }
    const metadata = await inspectStoredAttachment(temporaryPath, input)
    return { ...metadata, path: temporaryPath }
  } catch (error) {
    if (temporaryPath !== undefined) await rm(temporaryPath, { force: true })
    throw error
  } finally {
    await source.close()
  }
}

// The caller holds the rollout mutation lease. Extensions identify media for
// serving, but an ordered request slot has only one owner regardless of type.
async function requireMatchingAttachmentSlot(path: string): Promise<void> {
  let names: string[]
  try {
    names = await readdir(dirname(path))
  } catch (error) {
    if (isNotFound(error)) return
    throw error
  }
  const name = basename(path)
  const prefix = `${name.split(".")[0]}.`
  if (
    names.some(
      (existing) =>
        existing !== name &&
        existing.startsWith(prefix) &&
        !existing.endsWith(".tmp"),
    )
  )
    throw new AttachmentConflictError(
      "A different attachment already exists for this request.",
    )
}

async function linkOnce(
  root: string,
  sourcePath: string,
  path: string,
  sourceBytes: number,
): Promise<boolean> {
  const directory = dirname(path)
  await ensureDirectoryChain(root, directory)
  let linked = false
  try {
    await link(sourcePath, path)
    linked = true
    await syncDirectory(directory)
    return true
  } catch (error) {
    if (linked) {
      await rm(path, { force: true })
      throw error
    }
    if (!isAlreadyExists(error)) throw error
    const existing = await stat(path)
    if (!existing.isFile() || existing.size !== sourceBytes) {
      throw new AttachmentConflictError(
        "A different rollout asset already exists at this path.",
      )
    }
    const [source, target] = await Promise.all([
      readFile(sourcePath),
      readFile(path),
    ])
    if (!source.equals(target)) {
      throw new AttachmentConflictError(
        "A different attachment already exists for this request.",
      )
    }
    return false
  }
}

async function writeOnce(
  root: string,
  path: string,
  bytes: Buffer,
): Promise<boolean> {
  const directory = dirname(path)
  await ensureDirectoryChain(root, directory)
  // An empty command log is already complete at exclusive creation. Only
  // nonempty assets need a staging file to hide partial writes.
  const temporaryPath = bytes.length ? `${path}.${randomUUID()}.tmp` : undefined
  try {
    if (temporaryPath) {
      const handle = await open(temporaryPath, "wx", 0o600)
      try {
        await handle.writeFile(bytes)
        await handle.sync()
      } finally {
        await handle.close()
      }
    }

    let created = false
    try {
      if (temporaryPath) {
        await link(temporaryPath, path)
        created = true
        await syncDirectory(directory)
      } else {
        const log = await open(path, "wx", 0o600)
        created = true
        try {
          // Drain both syncs before releasing the lease, even on failure.
          const syncs = await Promise.allSettled([
            log.sync(),
            syncDirectory(directory),
          ])
          for (const sync of syncs)
            if (sync.status === "rejected") throw sync.reason
        } finally {
          await log.close()
        }
      }
      return true
    } catch (error) {
      if (created) {
        await rm(path, { force: true })
        throw error
      }
      if (!isAlreadyExists(error)) throw error
      const existing = await readFile(path)
      if (!existing.equals(bytes)) {
        throw new Error(
          "A different rollout asset already exists at this path.",
        )
      }
      await syncDirectory(directory)
      return false
    }
  } finally {
    if (temporaryPath) await rm(temporaryPath, { force: true })
  }
}

export function rolloutAssetDirectory(
  storageRoot: string,
  rolloutId: string,
): string {
  requireRolloutId(rolloutId)
  return join(storageRoot, "files", rolloutId)
}

export async function ensureRolloutAssetDirectory(
  storageRoot: string,
  rolloutId: string,
  tools = false,
) {
  const directory = rolloutAssetDirectory(storageRoot, rolloutId)
  await ensureDirectoryChain(
    storageRoot,
    tools ? join(directory, "tools") : directory,
  )
}

async function ensureDirectoryChain(root: string, target: string) {
  const rootMetadata = await stat(root)
  if (!rootMetadata.isDirectory()) {
    throw new Error("Physical rollout bundle is not a directory.")
  }
  const relativePath = target.slice(root.length).replace(/^[/\\]/, "")
  const segments = relativePath
    .split(sep)
    .filter((segment) => segment.length > 0)
  let parent = root
  for (const segment of segments) {
    const directory = join(parent, segment)
    try {
      await mkdir(directory, { mode: 0o700 })
      await syncDirectory(parent)
    } catch (error) {
      if (!isAlreadyExists(error)) throw error
    }
    parent = directory
  }
}

async function syncDirectory(path: string): Promise<void> {
  if (process.platform === "win32") return
  const handle = await open(path, constants.O_RDONLY)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

function requireRelativeFilePath(path: string): void {
  if (
    path.length === 0 ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path
      .split("/")
      .some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error("Invalid rollout asset path.")
  }
}

function requirePathSegment(value: string, name: string): void {
  if (
    value.length === 0 ||
    value === "." ||
    value === ".." ||
    /[\\/]/.test(value)
  ) {
    throw new Error(`Invalid ${name}.`)
  }
}

export function toolFileReference(
  rolloutId: string,
  toolCallId: string,
  name: string,
) {
  requirePathSegment(name, "tool file name")
  return {
    rolloutId,
    path: posix.join("tools", fileNameForId(toolCallId), name),
  }
}

function fileNameForId(value: string): string {
  if (
    Buffer.byteLength(value, "utf8") <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) &&
    !value.endsWith(".") &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)
  ) {
    return value
  }
  return `id-${createHash("sha256").update(value).digest("hex")}`
}

function attachmentExtension(mediaType: UserAttachment["mediaType"]): string {
  if (mediaType === "application/pdf") return ".pdf"
  if (mediaType === "video/quicktime") return ".mov"
  if (mediaType === "image/jpeg") return ".jpg"
  return `.${mediaType.split("/")[1]}`
}

function isAlreadyExists(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "EEXIST"
  )
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  )
}
