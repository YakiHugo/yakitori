import { computerUseServerName } from "../protocol/connections.ts"
import type { ToolExecutionItem } from "../protocol/events.ts"
import type { ExecutionEntry } from "../shared/execution-view.ts"
import { type Translate, translators } from "./i18n/messages.ts"
import { rolloutAssetUrl } from "../protocol/asset-url.ts"

type ToolEntry = Extract<ExecutionEntry, { readonly kind: "tool" }>
type McpExecution = Extract<
  ToolExecutionItem,
  { readonly type: "mcp_tool_call" }
>

export type ComputerAppContext = Readonly<{
  byPid: ReadonlyMap<number, string>
  byWindowId: ReadonlyMap<number, string>
  bySnapshotId: ReadonlyMap<string, string>
}>

export type ComputerCaptureImage = Readonly<{
  key: string
  src: string
  alt: string
}>

export const EMPTY_COMPUTER_APP_CONTEXT: ComputerAppContext = {
  byPid: new Map(),
  byWindowId: new Map(),
  bySnapshotId: new Map(),
}

export function isComputerToolExecution(
  execution: ToolExecutionItem,
): execution is McpExecution {
  return (
    execution.type === "mcp_tool_call" &&
    execution.server === computerUseServerName
  )
}

export function isComputerToolEntry(entry: ExecutionEntry): entry is ToolEntry {
  return entry.kind === "tool" && isComputerToolExecution(entry.execution)
}

export function buildComputerAppContext(
  entries: readonly ExecutionEntry[],
): ComputerAppContext {
  const computerEntries = entries.filter(isComputerToolEntry)
  if (computerEntries.length === 0) return EMPTY_COMPUTER_APP_CONTEXT

  const byPid = new Map<number, string>()
  const byWindowId = new Map<number, string>()
  const bySnapshotId = new Map<string, string>()

  for (const entry of computerEntries) {
    if (!isComputerToolExecution(entry.execution)) continue
    const args = recordOf(entry.execution.arguments) ?? recordOf(entry.execution.input)
    const argsAppName = extractAppNameFromRecord(args)
    const argsPid = integerOf(args?.pid)
    const argsWindowId = integerOf(args?.window_id)

    if (argsAppName !== undefined) {
      if (argsPid !== undefined) byPid.set(argsPid, argsAppName)
      if (argsWindowId !== undefined) byWindowId.set(argsWindowId, argsAppName)
    }

    const text = entryResultText(entry)
    if (!text) continue

    const parsed = parseJsonRecord(text)
    if (parsed !== undefined) {
      if (Array.isArray(parsed.apps)) {
        for (const item of parsed.apps) {
          const app = recordOf(item)
          const pid = integerOf(app?.pid)
          const name = extractAppNameFromRecord(app)
          if (pid !== undefined && name !== undefined) byPid.set(pid, name)
        }
      }
      if (Array.isArray(parsed.windows)) {
        for (const item of parsed.windows) {
          const win = recordOf(item)
          const pid = integerOf(win?.pid)
          const windowId = integerOf(win?.window_id)
          const appName = pid === undefined ? undefined : byPid.get(pid)
          if (windowId !== undefined && appName !== undefined)
            byWindowId.set(windowId, appName)
        }
      }

      const nestedApp = recordOf(parsed.app)
      const nestedPid = integerOf(nestedApp?.pid)
      const nestedName = extractAppNameFromRecord(nestedApp)
      if (nestedPid !== undefined && nestedName !== undefined)
        byPid.set(nestedPid, nestedName)

      const topPid = integerOf(parsed.pid)
      const topWindowId = integerOf(parsed.window_id)
      const topName = extractAppNameFromRecord(parsed) ?? argsAppName
      if (topPid !== undefined && topName !== undefined)
        byPid.set(topPid, topName)

      const resolved =
        (topWindowId === undefined ? undefined : byWindowId.get(topWindowId)) ??
        (topPid === undefined ? undefined : byPid.get(topPid)) ??
        (argsWindowId === undefined
          ? undefined
          : byWindowId.get(argsWindowId)) ??
        (argsPid === undefined ? undefined : byPid.get(argsPid)) ??
        topName

      if (resolved !== undefined) {
        if (topWindowId !== undefined) byWindowId.set(topWindowId, resolved)
        const snapshotId = stringOf(parsed.snapshot_id)?.trim()
        if (snapshotId) bySnapshotId.set(snapshotId, resolved)
      }
      continue
    }

    const header = parseObservationHeader(text)
    const pid = header.pid ?? argsPid
    const windowId = header.windowId ?? argsWindowId
    const resolved =
      (windowId === undefined ? undefined : byWindowId.get(windowId)) ??
      (pid === undefined ? undefined : byPid.get(pid)) ??
      argsAppName
    if (resolved !== undefined) {
      if (windowId !== undefined) byWindowId.set(windowId, resolved)
      if (header.snapshotId !== undefined)
        bySnapshotId.set(header.snapshotId, resolved)
    }
  }

  if (byPid.size === 0 && byWindowId.size === 0 && bySnapshotId.size === 0)
    return EMPTY_COMPUTER_APP_CONTEXT

  return { byPid, byWindowId, bySnapshotId }
}

export function resolveComputerAppName(
  entry: ToolEntry,
  context: ComputerAppContext = EMPTY_COMPUTER_APP_CONTEXT,
): string | undefined {
  if (!isComputerToolExecution(entry.execution)) return undefined
  const args = recordOf(entry.execution.arguments) ?? recordOf(entry.execution.input)
  const direct = extractAppNameFromRecord(args)
  if (direct !== undefined) return direct

  const windowId = integerOf(args?.window_id)
  if (windowId !== undefined) {
    const byWindow = context.byWindowId.get(windowId)
    if (byWindow !== undefined) return byWindow
  }

  const pid = integerOf(args?.pid)
  if (pid !== undefined) {
    const byPid = context.byPid.get(pid)
    if (byPid !== undefined) return byPid
  }

  const snapshotId = stringOf(args?.snapshot_id)?.trim()
  if (snapshotId) {
    const bySnapshot = context.bySnapshotId.get(snapshotId)
    if (bySnapshot !== undefined) return bySnapshot
  }

  const text = entryResultText(entry)
  if (!text) return undefined
  const parsed = parseJsonRecord(text)
  if (parsed !== undefined) {
    const ownName =
      extractAppNameFromRecord(parsed) ??
      extractAppNameFromRecord(recordOf(parsed.app))
    if (ownName !== undefined) return ownName
    const ownWindow = integerOf(parsed.window_id)
    if (ownWindow !== undefined) {
      const byWindow = context.byWindowId.get(ownWindow)
      if (byWindow !== undefined) return byWindow
    }
    const ownPid = integerOf(parsed.pid)
    if (ownPid !== undefined) {
      const byPid = context.byPid.get(ownPid)
      if (byPid !== undefined) return byPid
    }
    return undefined
  }

  const header = parseObservationHeader(text)
  if (header.windowId !== undefined) {
    const byWindow = context.byWindowId.get(header.windowId)
    if (byWindow !== undefined) return byWindow
  }
  if (header.pid !== undefined) {
    const byPid = context.byPid.get(header.pid)
    if (byPid !== undefined) return byPid
  }
  return undefined
}

export function computerEntryImages(
  entry: ToolEntry,
  apiBase: string,
  t: Translate = translators.en,
): readonly ComputerCaptureImage[] {
  const parts = entry.resultContent
  if (parts === undefined || parts.length === 0) return []
  const images: ComputerCaptureImage[] = []
  for (const [index, part] of parts.entries()) {
    if (part.type !== "image") continue
    const src =
      part.file === undefined
        ? `data:${part.mediaType};base64,${part.data}`
        : rolloutAssetUrl(part.file, apiBase)
    if (src === undefined) continue
    const alt =
      part.file === undefined
        ? t("Screenshot")
        : (part.name ??
          ("url" in part.file ? undefined : part.file.path.split("/").at(-1)) ??
          t("Screenshot"))
    images.push({
      key: `${entry.toolCallId}:${index}`,
      src,
      alt,
    })
  }
  return images
}

export function latestComputerImage(
  entries: readonly ToolEntry[],
  apiBase: string,
  t: Translate = translators.en,
): ComputerCaptureImage | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (entry === undefined) continue
    const images = computerEntryImages(entry, apiBase, t)
    const last = images.at(-1)
    if (last !== undefined) return last
  }
  return undefined
}

export function extractAppNameFromRecord(
  record: Record<string, unknown> | undefined,
): string | undefined {
  if (record === undefined) return undefined
  const name = (stringOf(record.app_name) ?? stringOf(record.name))?.trim()
  if (name) return truncateAppName(name)
  const path = stringOf(record.app_path)?.trim()
  if (path) {
    const base = path.split(/[\\/]/).filter(Boolean).at(-1)
    if (base) return truncateAppName(base.replace(/\.app$/i, ""))
  }
  const bundle = stringOf(record.bundle_id)?.trim()
  if (bundle && /^[A-Za-z0-9.-]{1,128}$/.test(bundle))
    return truncateAppName(bundle)
  return undefined
}

function entryResultText(entry: ToolEntry): string | undefined {
  if (entry.resultText && entry.resultText.trim().length > 0)
    return entry.resultText
  const textPart = entry.resultContent?.find((part) => part.type === "text")
  return textPart?.type === "text" ? textPart.text : undefined
}

function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim()
  if (!trimmed.startsWith("{")) return undefined
  try {
    return recordOf(JSON.parse(trimmed))
  } catch {
    return undefined
  }
}

function parseObservationHeader(text: string): {
  snapshotId?: string
  pid?: number
  windowId?: number
} {
  let snapshotId: string | undefined
  let pid: number | undefined
  let windowId: number | undefined
  const lines = text.split("\n", 32)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line.startsWith("<ax-")) break
    const colon = line.indexOf(":")
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim()
    if (key === "snapshot_id" && value.length > 0) {
      snapshotId = value.replace(/^"|"$/g, "")
    } else if (key === "pid") {
      const parsed = Number(value)
      if (Number.isInteger(parsed)) pid = parsed
    } else if (key === "window_id") {
      const parsed = Number(value)
      if (Number.isInteger(parsed)) windowId = parsed
    }
  }
  return {
    ...(snapshotId === undefined ? {} : { snapshotId }),
    ...(pid === undefined ? {} : { pid }),
    ...(windowId === undefined ? {} : { windowId }),
  }
}

function truncateAppName(value: string): string {
  const line = value.replace(/\s+/g, " ").trim()
  return line.length <= 48 ? line : `${line.slice(0, 47)}…`
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function integerOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value)
    ? value
    : undefined
}
