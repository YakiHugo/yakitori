import type {
  HistoryOutputBudget,
  ResponseItemEnvelope,
} from "../core/rollout.ts"
import { toolContentText } from "./models/model-tool-content.ts"

export type ToolResultProjection = Readonly<{
  bytes: number
  lines: number
  project(budget: HistoryOutputBudget): Promise<ResponseItemEnvelope>
}>

export function toolTextSize(item: ResponseItemEnvelope): {
  bytes: number
  lines: number
} {
  if (item.item.role !== "tool")
    throw new Error("Expected a completed tool result.")
  const text = toolContentText(item.item.content)
  return {
    bytes: Buffer.byteLength(text),
    lines: text ? text.split("\n").length : 0,
  }
}

// Effects have already been recorded in call order. Freeze the model-visible
// batch just before it can enter any subsequent sampling request, including a
// retry after streamed output. Previously sampled batches are never revisited.
export async function compactToolResultBatch(
  pending: ToolResultProjection[],
  budget: HistoryOutputBudget,
): Promise<ResponseItemEnvelope[]> {
  const candidates = pending.splice(0)
  let bytes = candidates.reduce((sum, item) => sum + item.bytes, 0)
  let lines = candidates.reduce((sum, item) => sum + item.lines, 0)
  if (
    candidates.length < 2 ||
    (bytes <= budget.maxBytes && lines <= budget.maxLines)
  )
    return []
  const weight = (item: ToolResultProjection) =>
    Math.max(
      bytes > budget.maxBytes ? item.bytes / Math.max(1, budget.maxBytes) : 0,
      lines > budget.maxLines ? item.lines / Math.max(1, budget.maxLines) : 0,
    )
  candidates.sort((a, b) => weight(b) - weight(a))
  const replacements: ResponseItemEnvelope[] = []
  for (const candidate of candidates) {
    if (bytes <= budget.maxBytes && lines <= budget.maxLines) break
    const target = {
      maxBytes: Math.min(
        budget.maxBytes,
        Math.max(
          Math.floor(budget.maxBytes / candidates.length),
          budget.maxBytes - bytes + candidate.bytes,
        ),
      ),
      maxLines: Math.min(
        budget.maxLines,
        Math.max(
          1,
          Math.floor(budget.maxLines / candidates.length),
          budget.maxLines - lines + candidate.lines,
        ),
      ),
    }
    if (
      target.maxBytes >= candidate.bytes &&
      target.maxLines >= candidate.lines
    )
      continue
    const item = await candidate.project(target)
    const size = toolTextSize(item)
    bytes += size.bytes - candidate.bytes
    lines += size.lines - candidate.lines
    replacements.push(item)
  }
  return replacements
}
