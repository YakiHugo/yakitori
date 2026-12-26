import type { ModelToolContentBlock } from "../../kernel/index.ts"
import type { RolloutAssets } from "../../core/rollout-assets.ts"
import { toolContentText } from "../models/model-tool-content.ts"
import type {
  ToolExecutionContext,
  ToolExecutionResult,
  ToolModelContent,
  ToolOutputBudget,
  ToolResultPresentation,
} from "./types.ts"

export function fitText(text: string, budget: ToolOutputBudget): string {
  // UTF-8 needs at least one byte per UTF-16 code unit. Bound the work
  // before splitting lines, with one extra unit for a crossing surrogate.
  const lines = text
    .slice(0, Math.max(0, budget.maxBytes) + 1)
    .split("\n")
    .slice(0, Math.max(0, budget.maxLines))
    .join("\n")
  const bytes = Buffer.from(lines)
  if (bytes.length <= budget.maxBytes) return lines
  let end = Math.max(0, budget.maxBytes)
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--
  return bytes.subarray(0, end).toString("utf8")
}

// Reserve the control envelope before allocating any space to the body.
export function textPreview(
  text: string,
  budget: ToolOutputBudget,
  notice: string,
): string {
  if (fitText(text, budget) === text) return text
  if (fitText(notice, budget) !== notice) return fitText(notice, budget)
  const preview = fitText(text, {
    maxBytes: budget.maxBytes - Buffer.byteLength(notice) - 1,
    maxLines: budget.maxLines - notice.split("\n").length,
  })
  return preview === "" ? notice : `${notice}\n${preview}`
}

// V8 can keep the entire tool output alive behind a tiny substring. Copy
// only clipped fragments and preserve the original UTF-16 code units.
export function previewSlice(
  text: string,
  start: number,
  end = text.length,
): string {
  if (start === 0 && end >= text.length) return text
  return Buffer.from(text.slice(start, end), "utf16le").toString("utf16le")
}

// Share the head and tail across text blocks without moving any media. The
// prefix and suffix indices below are UTF-16 offsets into the joined text.
function boundedContent(
  content: readonly ModelToolContentBlock[],
  budget: ToolOutputBudget,
  notice: string,
): readonly ModelToolContentBlock[] {
  const text = toolContentText(content)
  if (fitText(text, budget) === text) return content
  const marker = fitText(notice, budget)
  const [head, tail] = previewEnds(text, budget, marker)
  let offset = 0
  let marked = false
  return content.flatMap((block): ModelToolContentBlock[] => {
    if (block.type !== "text") return [block]
    const start = offset
    const end = start + block.text.length
    offset = end + 1
    const parts: ModelToolContentBlock[] = []
    if (start < head.length)
      parts.push({
        type: "text",
        text: previewSlice(block.text, 0, head.length - start),
      })
    if (!marked && end >= head.length) {
      if (marker) parts.push({ type: "text", text: marker })
      marked = true
    }
    if (end > text.length - tail.length)
      parts.push({
        type: "text",
        text: previewSlice(block.text, Math.max(0, text.length - tail.length - start)),
      })
    return parts
  })
}

export function mediaPresentation(
  content: ToolModelContent,
): ToolResultPresentation {
  return {
    toModelContent: (budget) => ({
      ...content,
      content: boundedContent(
        content.content,
        budget,
        "[Tool text truncated; media retained.]",
      ),
    }),
  }
}

// Preserve ordered media and at least one usable address, even when the
// model's entire text allowance is smaller than the filesystem path.
export function recoverablePreview(
  content: readonly ModelToolContentBlock[],
  budget: ToolOutputBudget,
  notice: string,
  control: string,
): ToolModelContent {
  if (fitText(notice, budget) === notice)
    return {
      content: boundedContent(content, budget, notice),
      toolContentTruncated: true,
    }
  if (fitText(control, budget) === control)
    return {
      content: boundedContent(content, budget, control),
      toolContentTruncated: true,
    }
  let placed = false
  const blocks = content.flatMap((block): ModelToolContentBlock[] => {
    if (block.type !== "text") return [block]
    if (placed) return []
    placed = true
    return [{ type: "text", text: control }]
  })
  return {
    content: blocks,
    recoveryControls: [control],
    toolContentTruncated: true,
  }
}

type ProjectContent = (budget: ToolOutputBudget) => Promise<ToolModelContent>

export function createContentProjector(
  content: readonly ModelToolContentBlock[],
  { rolloutAssets, rolloutId, toolCallId }: ToolExecutionContext,
  fileName = "result.txt",
  errorCode?: string,
): ProjectContent {
  const text = toolContentText(content)
  // Later siblings can shrink the same preview repeatedly. Its complete
  // text never changes. Share one durable write for this result only.
  let saving: ReturnType<RolloutAssets["saveToolFile"]> | undefined
  return async (budget) => {
    if (fitText(text, budget) === text)
      return { content, toolContentTruncated: false }
    if (rolloutAssets && rolloutId !== undefined && toolCallId !== undefined)
      saving ??= rolloutAssets.saveToolFile(
        rolloutId,
        toolCallId,
        fileName,
        Buffer.from(text),
      )
    const saved = await saving
    const fullNotice =
      saved === undefined
        ? "[Output truncated. Full output unavailable: no rollout asset storage.]"
        : `[Output truncated. Full text saved to ${saved.path}. Use read_file with offset and limit, or a bounded command for long lines.]`
    const notice = errorCode ? `${errorCode}: ${fullNotice}` : fullNotice
    if (saved)
      return {
        ...recoverablePreview(content, budget, notice, saved.path),
        recoveryFiles: [saved.reference],
      }
    return {
      content: boundedContent(content, budget, notice),
      toolContentTruncated: true,
    }
  }
}

export function createToolOutputProjector(
  result: ToolExecutionResult,
  context: ToolExecutionContext,
  fileName = "result.txt",
  toolName?: string,
): ProjectContent {
  if (!result.presentation && toolName !== "read_file" && result.content)
    return createContentProjector(
      [{ type: "text", text: result.content }],
      context,
      fileName,
      result.ok ? undefined : result.code,
    )
  return (budget) => projectPresentation(result, budget, toolName)
}

export function finalizeToolOutput(
  result: ToolExecutionResult,
  budget: ToolOutputBudget,
  context: ToolExecutionContext,
  fileName = "result.txt",
  toolName?: string,
): Promise<ToolModelContent> {
  return createToolOutputProjector(result, context, fileName, toolName)(budget)
}

async function projectPresentation(
  result: ToolExecutionResult,
  budget: ToolOutputBudget,
  toolName: string | undefined,
): Promise<ToolModelContent> {
  const emptyNotice =
    toolName && result.ok
      ? fitText(`(${toolName} completed with no output)`, budget)
      : ""
  if (result.presentation !== undefined) {
    const projected = await result.presentation.toModelContent(budget)
    const text = toolContentText(projected.content)
    if (fitText(text, budget) !== text) {
      const controls = new Set(projected.recoveryControls)
      const body = toolContentText(
        projected.content.filter(
          (part) => part.type !== "text" || !controls.has(part.text),
        ),
      )
      if (fitText(body, budget) !== body)
        throw new Error("Tool result exceeded its declared output budget.")
    }
    return {
      ...projected,
      ...(emptyNotice &&
      projected.toolContentTruncated !== true &&
      result.content === "" &&
      projected.content.every(
        (part) => part.type === "text" && part.text === "",
      )
        ? { content: [{ type: "text" as const, text: emptyNotice }] }
        : {}),
      toolContentTruncated:
        projected.toolContentTruncated ?? text !== result.content,
    }
  }
  if (toolName === "read_file") {
    // Directory pages and read failures can be obtained again from the same
    // input, just like the regular-file presentation. Never spill the read.
    const text = result.content || emptyNotice
    const notice = result.ok
      ? "[Read preview truncated. Retry with a smaller limit.]"
      : `${result.code}: [Read error truncated.]`
    const preview = textPreview(text, budget, notice)
    return {
      content: [{ type: "text", text: preview }],
      toolContentTruncated: preview !== text,
    }
  }
  return {
    content: [{ type: "text", text: emptyNotice }],
    toolContentTruncated: false,
  }
}

export function headTailPreview(
  text: string,
  budget: ToolOutputBudget,
): string {
  if (fitText(text, budget) === text) return text
  const notice = "[Command preview truncated.]"
  if (fitText(notice, budget) !== notice) return fitText(notice, budget)
  const [head, tail] = previewEnds(text, budget, notice)
  return [head, notice, tail].filter((part) => part !== "").join("\n")
}

function previewEnds(
  text: string,
  budget: ToolOutputBudget,
  marker: string,
): [string, string] {
  const bytes = Math.max(0, budget.maxBytes - Buffer.byteLength(marker) - 2)
  const lines = Math.max(0, budget.maxLines - 1)
  if (lines === 1) return [fitText(text, { maxBytes: bytes, maxLines: 1 }), ""]
  const headLines = Math.max(1, Math.floor(lines * 0.3))
  const head = fitText(text, {
    maxBytes: Math.floor(bytes * 0.3),
    maxLines: Math.min(lines, headLines),
  })
  if (lines === 0 || bytes === 0) return [head, ""]
  const tailLines = text
    .slice(-bytes - 1)
    .split("\n")
    .slice(-Math.max(1, lines - headLines))
    .join("\n")
  const tailBytes = Buffer.from(tailLines)
  let start = Math.max(0, tailBytes.length - (bytes - Buffer.byteLength(head)))
  while (start < tailBytes.length && ((tailBytes[start] ?? 0) & 0xc0) === 0x80)
    start++
  return [head, tailBytes.subarray(start).toString("utf8")]
}
