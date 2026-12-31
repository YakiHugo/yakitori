import { createHash } from "node:crypto"
import type { RolloutAssets } from "../core/rollout-assets.ts"
import type { RolloutAssetReference } from "../protocol/asset-types.ts"
import type { ExecutionEntry } from "../protocol/execution-view.ts"
import type {
  EngineInheritedContext,
  EngineSessionSnapshot,
} from "../protocol/engine.ts"
import { projectEngineSession } from "../shared/acp-execution-view.ts"
import type { EngineParentHistory } from "./engines/engine.ts"

// Bound the extra text in one prompt independently of provider limits.
const handoffByteLimit = 64 * 1024

function externalSideSnapshot(snapshot: EngineSessionSnapshot, throughSeq: number) {
  const finished = new Set<string>()
  let replayPending = false
  for (const { event, seq } of snapshot.events) {
    if (seq > throughSeq) break
    if (event.type === "session.update") {
      if (event.replayed) replayPending = true
      else if (event.update.sessionUpdate === "session_initialized")
        replayPending = false
    }
    // A disconnect leaves the outcome unknown, including after a restart.
    if (
      event.type === "turn.status" &&
      ["completed", "failed", "cancelled"].includes(event.status)
    )
      finished.add(event.turnId)
  }
  const history = {
    ...snapshot,
    requests: snapshot.requests.filter(
      ({ turnId }) => turnId !== undefined && finished.has(turnId),
    ),
    events: snapshot.events.filter(
      ({ event, seq }) =>
        seq <= throughSeq &&
        ((event.type === "session.update" &&
          (event.replayed ||
            event.update.sessionUpdate === "session_initialized")) ||
          ("turnId" in event &&
            event.turnId !== undefined &&
            finished.has(event.turnId))),
    ),
  }
  return { history, finished, replayPending }
}

function projectSideHistory({
  history,
  finished,
  replayPending,
}: ReturnType<typeof externalSideSnapshot>) {
  // The projection commits only sealed replays. A sealed load can still
  // contain an unanswered draft, which a native fork would copy verbatim.
  const { entries, turnTimings } = projectEngineSession(history).executionView
  const answered = new Set(
    entries.flatMap((entry) =>
      entry.kind === "tool" || (entry.kind === "assistant" && entry.text.trim())
        ? [entry.turnId]
        : [],
    ),
  )
  const drafts = new Set(
    Object.entries(turnTimings).flatMap(([turnId, { inputId }]) =>
      inputId !== undefined && !finished.has(turnId) && !answered.has(turnId)
        ? [inputId]
        : [],
    ),
  )
  return {
    canFork: !replayPending && drafts.size === 0,
    entries: entries.filter(
      (entry) => entry.kind !== "user_input" || !drafts.has(entry.inputId),
    ),
  }
}

function attachmentId(inputId: string, index: number) {
  // Request IDs come from clients. Hash them to keep handles bounded and safe
  // to embed in text prompts and resource URIs.
  return `att:${createHash("sha256")
    .update(JSON.stringify([inputId, index]))
    .digest("hex")}`
}

function parentAttachments({
  history,
}: ReturnType<typeof externalSideSnapshot>) {
  return history.events.flatMap(({ event }) =>
    event.type === "input.submitted"
      ? (event.content?.attachments.flatMap((attachment, index) => {
          const { file, mediaType, name } =
            "storyboard" in attachment ? attachment.storyboard : attachment
          return "url" in file || file.rolloutId !== history.session.id
            ? []
            : [
                {
                  id: attachmentId(event.requestId, index),
                  file,
                  mediaType,
                  name,
                },
              ]
        }) ?? [])
      : [],
  )
}

async function openParentAttachment(
  open: RolloutAssets["openRead"],
  file: RolloutAssetReference,
) {
  try {
    return await open(file)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined
    throw error
  }
}

export function externalSideToolOutput(
  entry: Pick<
    Extract<ExecutionEntry, { kind: "tool" }>,
    "resultText" | "streamOutput" | "resultErrorMessage"
  >,
): string {
  const output = entry.resultText ?? entry.streamOutput
  const error = entry.resultErrorMessage?.trim()
  return [output, error && !output?.includes(error) ? error : undefined]
    .filter(Boolean)
    .join("\n")
}

function externalSideItems(
  entries: readonly ExecutionEntry[],
  attachments: ReadonlySet<string>,
) {
  return entries.flatMap((entry) => {
    switch (entry.kind) {
      case "user_input": {
        const text = [
          entry.text,
          ...(entry.replayedParts?.flatMap((part) =>
            part.type === "image"
              ? ["Attachment: image"]
              : part.type === "resource"
                ? [`Resource: ${part.source.label}\n${part.text ?? ""}`]
                : [],
          ) ?? []),
          ...entry.content.attachments.map((attachment, index) => {
            const id = attachmentId(entry.inputId, index)
            const label =
              "storyboard" in attachment
                ? `${attachment.name} (${attachment.durationMs / 1000}s, timestamped JPEG frames only, no audio)`
                : `${attachment.name} (${attachment.mediaType})`
            return `Attachment${attachments.has(id) ? ` [${id}]` : ""}: ${label}`
          }),
          ...(entry.contextAttachments?.map(
            ({ source, text, comment }) =>
              `Quote from ${source.label}:\n${[text, comment].filter(Boolean).join("\n")}`,
          ) ?? []),
        ]
          .filter(Boolean)
          .join("\n")
        return text.trim()
          ? [{ id: `user:${entry.inputId}`, role: "user", text }]
          : []
      }
      case "assistant":
        return entry.text.trim()
          ? [
              {
                id: entry.itemId,
                role: "assistant",
                text: [
                  entry.text,
                  ...(entry.sources?.map(
                    ({ label, url, location }) =>
                      `Source: ${[label, url, location].filter(Boolean).join(" · ")}`,
                  ) ?? []),
                ].join("\n"),
              },
            ]
          : []
      case "tool": {
        const { execution } = entry
        const details =
          execution.type === "command_execution"
            ? execution.command
            : execution.type === "file_change"
              ? `Changed paths: ${execution.request.paths.join(", ")}`
              : entry.locations
                  ?.map(({ path, line }) =>
                    line === undefined ? path : `${path}:${line}`,
                  )
                  .join(", ")
        return [
          {
            id: `${entry.turnId}:${execution.itemId}`,
            role: "tool",
            text: [
              `${execution.name} (${entry.state})`,
              details,
              externalSideToolOutput(entry),
            ]
              .filter(Boolean)
              .join("\n"),
          },
        ]
      }
      case "turn_terminal":
        return [
          {
            id: `terminal:${entry.turnId}`,
            role: entry.state,
            text: entry.message,
          },
        ]
      default:
        return []
    }
  })
}

export async function externalSideContext(
  snapshot: EngineSessionSnapshot,
  throughSeq = snapshot.events.at(-1)?.seq ?? 0,
  openAttachment?: RolloutAssets["openRead"],
): Promise<{ inheritedContext: EngineInheritedContext; canFork: boolean }> {
  const parent = externalSideSnapshot(snapshot, throughSeq)
  const { entries, canFork } = projectSideHistory(parent)
  const attachmentIds = new Set<string>()
  if (openAttachment) {
    for (const { id, file } of parentAttachments(parent)) {
      const asset = await openParentAttachment(openAttachment, file)
      if (!asset) continue
      asset.stream.destroy()
      attachmentIds.add(id)
    }
  }
  const items = externalSideItems(entries, attachmentIds)
  const included = new Map<number, string>()
  let remaining = handoffByteLimit
  const select = (index: number) => {
    const item = items[index]
    if (!item || included.has(index)) return
    const text = `${item.role}: ${item.text.trim()}\n\n`
    const bytes = Buffer.byteLength(text)
    if (bytes > remaining) return
    included.set(index, text)
    remaining -= bytes
  }
  select(items.findIndex(({ role }) => role === "user"))
  select(items.findLastIndex(({ role }) => role === "user"))
  select(items.findLastIndex(({ role }) => role === "assistant"))
  for (let index = items.length - 1; index >= 0 && remaining > 0; index--)
    select(index)
  const omittedItemIds = items.flatMap(({ id }, index) =>
    included.has(index) ? [] : [id],
  )
  const inheritedContext = {
    sourceSessionId: snapshot.session.id,
    throughSeq,
    summary: [...included]
      .sort(([a], [b]) => a - b)
      .map(([, text]) => text)
      .join("")
      .trimEnd(),
    ...(omittedItemIds.length ? { omittedItemIds } : {}),
    ...(attachmentIds.size ? { attachmentIds: [...attachmentIds] } : {}),
  }
  return { inheritedContext, canFork }
}

export function openExternalParentHistory(
  context: EngineInheritedContext | undefined,
  read: () => EngineSessionSnapshot | undefined,
  openAttachment?: RolloutAssets["openRead"],
): EngineParentHistory | undefined {
  if (!context) return undefined
  const ids = context.nativeFork ? [] : (context.omittedItemIds ?? [])
  const attachmentIds = openAttachment ? (context.attachmentIds ?? []) : []
  if (!ids.length && !attachmentIds.length) return undefined
  const omitted = new Set(ids)
  const attachments = new Set(attachmentIds)
  // Recheck the cutoff on reads, including for IDs saved by older versions.
  const readParent = () => {
    const snapshot = read()
    return snapshot && externalSideSnapshot(snapshot, context.throughSeq)
  }
  return {
    readItem(itemId, offset) {
      const parent = readParent()
      if (!parent)
        return JSON.stringify({ error: "Parent history is unavailable." })
      if (itemId === undefined) {
        const next = offset + 32
        const page = new Set(attachmentIds.slice(offset, next))
        return JSON.stringify({
          itemIds: ids.slice(offset, next),
          ...(page.size
            ? {
                attachments: parentAttachments(parent).flatMap(
                  ({ id, name, mediaType }) =>
                    page.has(id) ? [{ attachmentId: id, name, mediaType }] : [],
                ),
              }
            : {}),
          ...(next < Math.max(ids.length, attachmentIds.length)
            ? { nextOffset: next }
            : {}),
        })
      }
      const item = omitted.has(itemId)
        ? externalSideItems(
            projectSideHistory(parent).entries,
            attachments,
          ).find(({ id }) => id === itemId)
        : undefined
      if (!item) return JSON.stringify({ error: "Unknown omitted item." })
      // MCP offsets are UTF-16 indices. Keep a surrogate pair on the same page.
      const splitsPair = (index: number) =>
        /[\uD800-\uDBFF]/u.test(item.text[index - 1] ?? "") &&
        /[\uDC00-\uDFFF]/u.test(item.text[index] ?? "")
      if (offset > item.text.length || splitsPair(offset))
        return JSON.stringify({ error: "Invalid text offset." })
      const limit = Math.min(offset + 4096, item.text.length)
      const next = splitsPair(limit) ? limit - 1 : limit
      return JSON.stringify({
        itemId,
        role: item.role,
        text: item.text.slice(offset, next),
        ...(next < item.text.length ? { nextOffset: next } : {}),
      })
    },
    async readAttachment(id, maxBytes) {
      if (!attachments.has(id) || !openAttachment)
        return { error: "Unknown parent attachment." }
      const parent = readParent()
      if (!parent) return { error: "Parent history is unavailable." }
      const attachment = parentAttachments(parent).find(
        (entry) => entry.id === id,
      )
      if (!attachment) return { error: "Unknown parent attachment." }
      const asset = await openParentAttachment(openAttachment, attachment.file)
      if (!asset) return { error: "Parent attachment is unavailable." }
      const tooLarge = {
        error: `Parent attachment exceeds the MCP size limit (${maxBytes} bytes).`,
      }
      try {
        if (asset.totalBytes > maxBytes) return tooLarge
        const chunks: Buffer[] = []
        let bytes = 0
        for await (const chunk of asset.stream) {
          if (!Buffer.isBuffer(chunk))
            throw new Error("Parent attachment stream must contain bytes.")
          bytes += chunk.length
          if (bytes > maxBytes) return tooLarge
          chunks.push(chunk)
        }
        return {
          mediaType: attachment.mediaType,
          bytes: Buffer.concat(chunks, bytes),
        }
      } finally {
        asset.stream.destroy()
      }
    },
  }
}
