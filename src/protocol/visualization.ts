// Bound each accepted document and the corresponding desktop IPC payload.
// This matches Open WebUI's render_visualization limit (v0.14.0).
export const visualizationHtmlBytes = 256 * 1024
// Titles recur in activity, completion and search. At three UTF-8 bytes per
// UTF-16 unit the text takes at most 480 bytes per copy (under half a KiB).
export const visualizationTitleLength = 160

export function isVisualizationTitle(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= visualizationTitleLength &&
    value.isWellFormed() &&
    value.trim() === value &&
    !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
  )
}

export function isVisualizationId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^viz_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      value,
    )
  )
}

export type VisualizationReference = Readonly<{
  id: string
  title: string
  itemId: string
  version: 1
}>

export type VisualizationAddress = Readonly<{
  sessionId: string
  rolloutId: string
  turnId: string
  id: string
}>

export type VisualizationContent = Readonly<{
  privateContent: Readonly<Record<string, string>>
  modelContent: string
}>

export type VisualizationState = Readonly<{
  revision: number
  content: VisualizationContent
}>

export type VisualizationDocument = Readonly<{
  html: string
  state: VisualizationState
}>
export type VisualizationUpdateResult = Readonly<{
  updated: boolean
  state: VisualizationState
}>
export const emptyVisualizationState: VisualizationState = {
  revision: 0,
  content: { privateContent: {}, modelContent: "" },
}

// Keep the private JSON within one 4 KiB SQLite page worth of data and
// an attached summary within 512 UTF-8 bytes (the size of a short title).
const encoder = new TextEncoder()
function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    Object.prototype.toString.call(value) === "[object Object]"
  )
}
function isPrivateContent(
  value: unknown,
): value is VisualizationContent["privateContent"] {
  if (!isRecord(value)) return false
  let size = 0
  for (const [key, entry] of Object.entries(value)) {
    if (
      key.length === 0 ||
      !key.isWellFormed() ||
      typeof entry !== "string" ||
      !entry.isWellFormed()
    )
      return false
    size += key.length + entry.length
    if (size > 4096) return false
  }
  return encoder.encode(JSON.stringify(value)).byteLength <= 4096
}

export function isVisualizationContent(
  value: unknown,
): value is VisualizationContent {
  if (!isRecord(value) || Object.keys(value).length !== 2) return false
  const { modelContent, privateContent } = value
  return (
    typeof modelContent === "string" &&
    modelContent.length <= 512 &&
    modelContent.isWellFormed() &&
    !/[\p{Cc}\p{Zp}\p{Zl}\p{Bidi_Control}]/u.test(modelContent) &&
    encoder.encode(modelContent).byteLength <= 512 &&
    isPrivateContent(privateContent)
  )
}

// Only the form values travel back into the frame. Nothing in the frame can
// name a session, change the active thread or submit an input.
export type VisualizationRestore = Readonly<{
  revision: number
  privateContent: VisualizationContent["privateContent"]
}>

export function isVisualizationRestore(
  value: unknown,
): value is VisualizationRestore {
  if (!isRecord(value) || Object.keys(value).length !== 2) return false
  const { revision, privateContent } = value
  return (
    Number.isSafeInteger(revision) &&
    Number(revision) >= 0 &&
    isPrivateContent(privateContent)
  )
}

// The document rectangle and its visible intersection, in host CSS pixels.
export type VisualizationLayout = Readonly<{
  visible: boolean
  top: number
  left: number
  right: number
  bottom: number
  x: number
  y: number
  width: number
  height: number
  dark: boolean
}>

export type VisualizationEvent =
  | Readonly<{ id: string; kind: "height" | "wheel"; value: number }>
  | Readonly<{ id: string; kind: "ready" | "focus" | "failed" }>
  | Readonly<{
      id: string
      kind: "interaction"
      revision: number
      content: VisualizationContent
      selection: boolean
    }>

// This id identifies one mount, never a durable resource or a filesystem path.
export type VisualizationBridge = Readonly<{
  mount(id: string, html: string): Promise<void>
  restore(id: string, state: VisualizationRestore): void
  layout(id: string, box: VisualizationLayout): void
  close(id: string): void
  subscribe(listener: (event: VisualizationEvent) => void): () => void
}>
