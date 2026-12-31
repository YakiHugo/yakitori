import {
  assetSourceKey,
  attachmentFiles,
  type AttachmentFile,
  isImageAttachment,
  isPdfAttachment,
  isVideoFile,
  type UserAttachment,
} from "../protocol/asset-types.ts"
import {
  ATTACHMENT_FILE_SAFETY_BYTES,
  attachmentUploadPath,
  uploadIdFromAttachment,
} from "../protocol/attachment-upload.ts"
import { inputRecoveryMemory } from "./input-recovery-memory.ts"
import { rolloutAssetUrl } from "../protocol/asset-url.ts"
import { translate } from "./i18n/use-translation.ts"
import { sampleVideo } from "./video-frames.ts"

export function formatAttachmentBytes(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`
  if (sizeBytes < 1024 * 1024 * 1024)
    return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(sizeBytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

export async function appendPickedAttachments(
  current: readonly UserAttachment[],
  sessionId: string | undefined,
  selectionId: string,
  apiBase = window.location.origin,
): Promise<readonly UserAttachment[]> {
  const added = await requireDesktopBridge().importPickedAttachments({
    ...(sessionId === undefined ? {} : { sessionId }),
    selectionId,
  })
  return [...current, ...(await prepareDesktopFiles(added, sessionId, apiBase))]
}

export async function pickAttachments(): Promise<
  { readonly selectionId: string } | undefined
> {
  return requireDesktopBridge().pickAttachments()
}

export async function discardPickedAttachments(
  selectionId: string,
): Promise<void> {
  await requireDesktopBridge().discardPickedAttachments({ selectionId })
}

// Must be invoked inside the user gesture, before queuing asynchronous imports.
export function pickAttachmentFiles(): Promise<readonly File[]> {
  const input = document.createElement("input")
  input.type = "file"
  input.multiple = true
  input.accept =
    ".pdf,.png,.jpg,.jpeg,.gif,.webp,.mp4,.mov,.webm,application/pdf,image/png,image/jpeg,image/gif,image/webp,video/mp4,video/quicktime,video/webm"
  input.hidden = true
  document.body.append(input)
  return new Promise((resolve, reject) => {
    const finish = (files: readonly File[]) => {
      input.remove()
      resolve(files)
    }
    input.addEventListener(
      "change",
      () => finish(Array.from(input.files ?? [])),
      { once: true },
    )
    input.addEventListener("cancel", () => finish([]), { once: true })
    try {
      input.click()
    } catch (error) {
      input.remove()
      reject(error)
    }
  })
}

export function createAttachmentUploadClient(
  apiBase: string,
  request: typeof fetch = fetch,
) {
  const endpoint = (uploadId: string) =>
    new URL(attachmentUploadPath(uploadId), apiBase)
  return {
    async upload(
      file: File,
      uploadId: string,
      signal?: AbortSignal,
    ): Promise<AttachmentFile> {
      const response = await request(endpoint(uploadId), {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Yakitori-Attachment": "upload",
          "X-Attachment-Name": encodeURIComponent(file.name),
        },
        body: file,
        ...(signal === undefined ? {} : { signal }),
      })
      if (!response.ok)
        throw new Error(`Attachment upload failed (${response.status}).`)
      const result: unknown = await response.json()
      const attachment =
        typeof result === "object" && result !== null && "attachment" in result
          ? result.attachment
          : undefined
      if (
        (!isImageAttachment(attachment) &&
          !isPdfAttachment(attachment) &&
          !isVideoFile(attachment)) ||
        uploadIdFromAttachment(attachment) !== uploadId
      ) {
        throw new Error("Invalid attachment upload response.")
      }
      return attachment
    },
    async discard(uploadId: string): Promise<void> {
      const response = await request(endpoint(uploadId), {
        method: "DELETE",
        headers: { "X-Yakitori-Attachment": "upload" },
      })
      if (!response.ok)
        throw new Error(`Attachment cleanup failed (${response.status}).`)
    },
  }
}

export function validateAttachmentFiles(files: readonly File[]): void {
  if (
    files.some(
      (file) =>
        ![
          "image/png",
          "image/jpeg",
          "image/gif",
          "image/webp",
          "application/pdf",
          "video/mp4",
          "video/quicktime",
          "video/webm",
        ].includes(file.type) &&
        !(
          (file.type === "" || file.type === "application/octet-stream") &&
          /\.(pdf|png|jpe?g|gif|webp|mp4|mov|webm)$/i.test(file.name)
        ),
    )
  ) {
    throw new Error(
      translate(
        "Only PDF, PNG, JPEG, GIF, WebP, MP4, MOV, and WebM files can be attached.",
      ),
    )
  }
  if (
    files.some(
      (file) => file.size === 0 || file.size > ATTACHMENT_FILE_SAFETY_BYTES,
    )
  ) {
    throw new Error(
      translate("Attachment must contain data and be no larger than 50 MB."),
    )
  }
}

async function prepareAttachment(
  original: AttachmentFile,
  apiBase: string,
  upload: (file: File) => Promise<AttachmentFile | undefined>,
  signal?: AbortSignal,
): Promise<UserAttachment> {
  if (!isVideoFile(original)) return original
  const { file, durationMs } = await sampleVideo(
    attachmentUrl(original, apiBase),
    signal,
  )
  const storyboard = await upload(file)
  if (!isImageAttachment(storyboard) || storyboard.mediaType !== "image/jpeg")
    throw new Error(translate("Could not save the sampled video frames."))
  return { ...original, storyboard, durationMs }
}

async function prepareDesktopFiles(
  files: readonly AttachmentFile[],
  sessionId: string | undefined,
  apiBase: string,
  signal?: AbortSignal,
) {
  const bridge = requireDesktopBridge()
  const staged = [...files]
  const ready: UserAttachment[] = []
  try {
    for (const item of files) {
      ready.push(
        await prepareAttachment(
          item,
          apiBase,
          async (file) => {
            const result = await bridge.importAttachmentFiles({
              ...(sessionId === undefined ? {} : { sessionId }),
              files: [file],
            })
            staged.push(...result)
            return result[0]
          },
          signal,
        ),
      )
    }
    return ready
  } catch (error) {
    await bridge.discardDraftAttachments(staged)
    throw error
  }
}

export async function appendAttachmentFiles(
  current: readonly UserAttachment[],
  sessionId: string | undefined,
  files: readonly File[],
  apiBase = window.location.origin,
  signal?: AbortSignal,
): Promise<readonly UserAttachment[]> {
  validateAttachmentFiles(files)
  if (window.yakitoriDesktop !== undefined) {
    const added = await window.yakitoriDesktop.importAttachmentFiles({
      ...(sessionId === undefined ? {} : { sessionId }),
      files,
    })
    return [
      ...current,
      ...(await prepareDesktopFiles(added, sessionId, apiBase, signal)),
    ]
  }
  const client = createAttachmentUploadClient(apiBase)
  const added: UserAttachment[] = []
  const attempted: string[] = []
  const upload = (file: File) => {
    signal?.throwIfAborted()
    const uploadId = crypto.randomUUID()
    attempted.push(uploadId)
    return client.upload(file, uploadId, signal)
  }
  try {
    for (const file of files) {
      added.push(
        await prepareAttachment(await upload(file), apiBase, upload, signal),
      )
    }
    return [...current, ...added]
  } catch (error) {
    // A lost response can still have stored bytes. Revoke that fixed handle
    // too, without replaying the upload or disturbing the existing draft.
    const failures = await discardUploads(client, attempted)
    if (failures.length)
      throw new AggregateError(
        [error, ...failures],
        "Attachment upload failed and some temporary files could not be removed.",
      )
    throw error
  }
}

export async function discardDraftAttachments(
  attachments: readonly UserAttachment[],
  apiBase = window.location.origin,
): Promise<void> {
  // A submitted draft leaves the editor before admission settles. Recovery
  // owns those staging files until the server confirms or rejects delivery.
  const pendingFiles = new Set(
    attachmentFiles(inputRecoveryMemory.pendingAttachments(apiBase)).map(
      (attachment) => assetSourceKey(attachment.file),
    ),
  )
  const discarded = attachmentFiles(attachments).filter(
    (attachment) => !pendingFiles.has(assetSourceKey(attachment.file)),
  )
  if (discarded.length === 0) return
  const client = createAttachmentUploadClient(apiBase)
  const uploadIds = [
    ...new Set(
      discarded.flatMap((attachment) => {
        const id = uploadIdFromAttachment(attachment)
        return id === undefined ? [] : [id]
      }),
    ),
  ]
  const native = discarded.filter(
    (attachment) => uploadIdFromAttachment(attachment) === undefined,
  )
  const failures: unknown[] = []
  // Invoke the native bridge synchronously, as editor disposal already expects.
  if (native.length && window.yakitoriDesktop !== undefined) {
    try {
      await window.yakitoriDesktop.discardDraftAttachments(native)
    } catch (error) {
      failures.push(error)
    }
  }
  failures.push(...(await discardUploads(client, uploadIds)))
  if (failures.length)
    throw new AggregateError(
      failures,
      "Some temporary attachments could not be removed.",
    )
}

// Cleanup shares the server's bounded upload capacity. Never fan out a draft's
// DELETEs, and try every handle even if one request fails.
async function discardUploads(
  client: ReturnType<typeof createAttachmentUploadClient>,
  uploadIds: readonly string[],
): Promise<unknown[]> {
  const failures: unknown[] = []
  for (const uploadId of uploadIds) {
    try {
      await client.discard(uploadId)
    } catch (error) {
      failures.push(error)
    }
  }
  return failures
}

export function attachmentUrl(
  attachment: AttachmentFile,
  apiBase = window.location.origin,
): string {
  const url = rolloutAssetUrl(attachment.file, apiBase)
  if (url === undefined) throw new Error("Invalid attachment source.")
  return url
}

function requireDesktopBridge(): YakitoriDesktopBridge {
  if (window.yakitoriDesktop === undefined) {
    throw new Error("Attachments require the Yakitori desktop app.")
  }
  return window.yakitoriDesktop
}
