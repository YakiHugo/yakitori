import { isStorageKey } from "./storage-key.ts"

export type RolloutAssetReference = Readonly<{
  rolloutId: string
  path: string
}>

// Like Codex image references, the source names stored content or a URL.
// Provider file IDs are request adaptation state, never a portable asset source.
export type AssetSource = RolloutAssetReference | Readonly<{ url: string }>

export type ImageDetail = "high" | "original"

export type ImageAttachment = Readonly<{
  name: string
  mediaType: "image/gif" | "image/jpeg" | "image/png" | "image/webp"
  sizeBytes: number
  detail?: ImageDetail
  file: AssetSource
}>

export type PdfAttachment = Readonly<{
  name: string
  mediaType: "application/pdf"
  sizeBytes: number
  file: AssetSource
}>

export type VideoFile = Readonly<{
  name: string
  mediaType: "video/mp4" | "video/quicktime" | "video/webm"
  sizeBytes: number
  file: AssetSource
}>

// Uploads own individual files. A message owns both the playable original
// and its timestamped contact sheet, so replay never needs a decoder.
export type AttachmentFile = ImageAttachment | PdfAttachment | VideoFile
export type VideoAttachment = VideoFile &
  Readonly<{
    storyboard: ImageAttachment
    durationMs: number
    // Only the connection selected at submission may receive the original.
    // Replaying a frames-only message must never upgrade it to a raw upload.
    originalFor?: string
  }>
export type UserAttachment = ImageAttachment | PdfAttachment | VideoAttachment

export function attachmentFiles(
  attachments: readonly UserAttachment[],
): AttachmentFile[] {
  return attachments.flatMap((item): AttachmentFile[] => {
    if (!("storyboard" in item)) return [item]
    const { storyboard, durationMs: _, originalFor: __, ...video } = item
    return [video, storyboard]
  })
}

export function isAssetSource(value: unknown): value is AssetSource {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false
  const source = value as Record<string, unknown>
  return "url" in source
    ? Object.keys(source).length === 1 && assetHttpUrl(source.url) !== undefined
    : Object.keys(source).every(
        (key) => key === "rolloutId" || key === "path",
      ) &&
        isStorageKey(source.rolloutId) &&
        typeof source.path === "string"
}

export function assetHttpUrl(value: unknown): string | undefined {
  if (
    typeof value !== "string" ||
    value.trim() !== value ||
    [...value].some(
      (character) =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    )
  )
    return undefined
  const url = URL.parse(value)
  return url &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    !url.username &&
    !url.password
    ? url.href
    : undefined
}

export function assetSourceKey(source: AssetSource): string {
  return "url" in source ? source.url : `${source.rolloutId}\0${source.path}`
}

export function isImageAttachment(value: unknown): value is ImageAttachment {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false
  const image = value as Record<string, unknown>
  return (
    Object.keys(image).every((key) =>
      ["name", "mediaType", "detail", "file", "sizeBytes"].includes(key),
    ) &&
    typeof image.name === "string" &&
    typeof image.mediaType === "string" &&
    ["image/gif", "image/jpeg", "image/png", "image/webp"].includes(
      image.mediaType,
    ) &&
    (image.detail === undefined ||
      image.detail === "high" ||
      image.detail === "original") &&
    typeof image.sizeBytes === "number" &&
    Number.isSafeInteger(image.sizeBytes) &&
    image.sizeBytes >= 0 &&
    isAssetSource(image.file)
  )
}

export function isPdfAttachment(value: unknown): value is PdfAttachment {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false
  const pdf = value as Record<string, unknown>
  return (
    Object.keys(pdf).every((key) =>
      ["name", "mediaType", "file", "sizeBytes"].includes(key),
    ) &&
    typeof pdf.name === "string" &&
    pdf.name.length > 0 &&
    pdf.mediaType === "application/pdf" &&
    typeof pdf.sizeBytes === "number" &&
    Number.isSafeInteger(pdf.sizeBytes) &&
    pdf.sizeBytes >= 0 &&
    isAssetSource(pdf.file)
  )
}

export function isVideoFile(value: unknown): value is VideoFile {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false
  const video = value as Record<string, unknown>
  return (
    Object.keys(video).every((key) =>
      ["name", "mediaType", "sizeBytes", "file"].includes(key),
    ) &&
    typeof video.name === "string" &&
    video.name.length > 0 &&
    (video.mediaType === "video/mp4" ||
      video.mediaType === "video/quicktime" ||
      video.mediaType === "video/webm") &&
    typeof video.sizeBytes === "number" &&
    Number.isSafeInteger(video.sizeBytes) &&
    video.sizeBytes > 0 &&
    isAssetSource(video.file) &&
    !("url" in video.file)
  )
}

export function isVideoAttachment(value: unknown): value is VideoAttachment {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false
  const { storyboard, durationMs, originalFor, ...video } = value as Record<
    string,
    unknown
  >
  return (
    isVideoFile(video) &&
    (originalFor === undefined ||
      (typeof originalFor === "string" && originalFor.length > 0)) &&
    isImageAttachment(storyboard) &&
    storyboard.mediaType === "image/jpeg" &&
    storyboard.sizeBytes > 0 &&
    !("url" in storyboard.file) &&
    typeof durationMs === "number" &&
    Number.isSafeInteger(durationMs) &&
    durationMs > 0
  )
}
