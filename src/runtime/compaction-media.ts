import {
  type RolloutAssets,
  toolFileReference,
} from "../core/rollout-assets.ts"
import type { ResponseItemEnvelope } from "../core/rollout.ts"
import {
  assetSourceKey,
  type RolloutAssetReference,
} from "../protocol/asset-types.ts"
import { ModelFailureError } from "./errors.ts"
import { MediaBudgetError } from "./models/asset-media.ts"
import type { ModelMessage, ModelUserContentBlock } from "./models/model.ts"

export function isMediaBudgetFailure(error: unknown): boolean {
  return (
    error instanceof ModelFailureError &&
    error.failure.stage === "request_build" &&
    error.failure.providerCode === MediaBudgetError.code
  )
}

function resourceFile(block: ModelUserContentBlock) {
  if (block.type === "text" || !block.file || "url" in block.file) return
  return block.file
}

// Collect only owned files, never arbitrary paths from tool text, signed
// URLs, or read grants. Budget this appendix as one tool result.
export function withCheckpointResources(
  summary: string,
  history: readonly ResponseItemEnvelope[],
  assets: RolloutAssets | undefined,
  rolloutId: string,
  maxBytes: number,
): { summary: string; resources?: readonly RolloutAssetReference[] } {
  if (!assets) return { summary }
  const files = new Map<string, RolloutAssetReference>()
  let remaining = maxBytes
  function add(file: RolloutAssetReference, path: string) {
    if (files.has(path)) return
    const bytes = Buffer.byteLength(JSON.stringify(path)) + 1
    if (bytes > remaining) return
    files.set(path, file)
    remaining -= bytes
  }
  for (let i = history.length - 1; i >= 0 && remaining > 0; i--) {
    const entry = history[i]
    for (const file of entry?.checkpointResources ?? [])
      add(file, assets.resolve(file))
    const item = entry?.item
    if (item?.role === "assistant") {
      for (const block of item.content) {
        if (block.type !== "image_output") continue
        const file = resourceFile(block.image)
        if (file) add(file, assets.resolve(file))
      }
      continue
    }
    if (item?.role !== "tool" && item?.role !== "user") continue
    for (const block of item.content) {
      const file = resourceFile(block)
      if (file) add(file, assets.resolve(file))
      if (block.type === "video" && "path" in block.storyboard.file)
        add(block.storyboard.file, assets.resolve(block.storyboard.file))
      if (item.role !== "tool" || block.type !== "text") continue
      for (const name of ["result.txt", "output.log", "page.txt"]) {
        if (!block.text.includes(name)) continue
        const reference = toolFileReference(rolloutId, item.toolCallId, name)
        const owned = assets.resolve(reference)
        if (block.text.includes(owned)) add(reference, owned)
      }
    }
  }
  if (!files.size) return { summary }
  // A path quoted by this summary can still be omitted by the next one.
  const paths = [...files.keys()].filter((path) => !summary.includes(path))
  return {
    summary:
      paths.length === 0
        ? summary
        : `${summary}\n\nSaved resources (paths only, re-read as needed)\n${JSON.stringify(paths)}`,
    resources: [...files.values()],
  }
}

export function mediaAsReferences(
  message: ModelMessage,
  assets: RolloutAssets | undefined,
): ModelMessage {
  if (message.role !== "tool" && message.role !== "user") return message
  if (!message.content.some((block) => block.type !== "text")) return message
  const content = message.content.map((block) => {
    if (block.type === "text") return block
    const file = resourceFile(
      block.type === "video" ? { type: "image", ...block.storyboard } : block,
    )
    const path = file && (assets?.resolve(file) ?? file.path)
    return {
      type: "text" as const,
      text: `[${block.type} not sent because the request exceeded its media limit. Read in smaller batches${path ? ` using ${block.type === "document" ? "read_document" : "view_image"} with path ${JSON.stringify(path)}` : " from the original source"}.]`,
    }
  })
  return { ...message, content }
}

// A media-only checkpoint preserves calls, results and text exactly. First
// checkpoint the sampled prefix. Only a second rejection can consume a new
// tool batch when older media existed. Never rewrite fresh user attachments.
export function mediaBudgetCheckpoint(
  history: readonly ResponseItemEnvelope[],
  sampledThrough: string | undefined,
  priorItemIds: ReadonlySet<string>,
  assets: RolloutAssets | undefined,
  olderOnly: boolean,
) {
  const lastSampled = history.findIndex(({ id }) => id === sampledThrough)
  // A PDF projected as a page-selection notice can become admissible on a
  // different model. A text-only replay of that notice must never checkpoint
  // the original media. Only a new media batch can create fresh pressure.
  if (
    olderOnly &&
    !history.some(
      ({ id, item }, index) =>
        !priorItemIds.has(id) &&
        index > lastSampled &&
        (item.role === "user" || item.role === "tool") &&
        item.content.some((block) => block.type !== "text"),
    )
  )
    return undefined
  for (const older of [true, false]) {
    if (!older && olderOnly) return undefined
    let changed = false
    const replacement = history.map((entry, index) => {
      const previousTurn = priorItemIds.has(entry.id)
      if (older !== (previousTurn || index <= lastSampled)) return entry
      if (entry.item.role === "user" && !previousTurn) return entry
      if (entry.item.role !== "user" && entry.item.role !== "tool") return entry
      const item = mediaAsReferences(entry.item, assets)
      if (item === entry.item) return entry
      changed = true
      const files = new Map<string, RolloutAssetReference>()
      for (const file of entry.checkpointResources ?? [])
        files.set(assetSourceKey(file), file)
      for (const block of entry.item.content) {
        const file = resourceFile(block)
        if (file) files.set(assetSourceKey(file), file)
        if (block.type === "video" && "path" in block.storyboard.file)
          files.set(
            assetSourceKey(block.storyboard.file),
            block.storyboard.file,
          )
      }
      return files.size
        ? { ...entry, item, checkpointResources: [...files.values()] }
        : { ...entry, item }
    })
    if (changed)
      return {
        baseHistoryLength: history.length,
        expectedPrefix: history,
        replacement,
        summary: older
          ? "Earlier media replaced with references to fit the request media limit."
          : "The latest tool media exceeded the request limit. Read the saved files in smaller batches.",
      }
  }
  return undefined
}
