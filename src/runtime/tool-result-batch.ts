import type {
  HistoryOutputBudget,
  ResponseItemEnvelope,
} from "../core/rollout.ts"
import type { ModelToolResultMessage } from "../kernel/index.ts"
import { toolContentText } from "./models/model-tool-content.ts"

type ToolEnvelope = ResponseItemEnvelope &
  Readonly<{ item: ModelToolResultMessage }>
type Candidate = {
  bytes: number
  lines: number
  project(budget: HistoryOutputBudget): Promise<ToolEnvelope>
}

function textSize(item: ToolEnvelope) {
  const text = toolContentText(item.item.content)
  return {
    bytes: Buffer.byteLength(text),
    lines: text ? text.split("\n").length : 0,
  }
}

// A streamed response may deliver calls in separate chunks. Each completed
// prefix must already be safe to replay if the process exits before the next
// chunk. Discard the candidates when another sample first sees this prefix.
export class ToolResultBatch {
  #candidates: Candidate[] = []
  #bytes = 0
  #lines = 0

  async record(
    original: ToolEnvelope,
    project: Candidate["project"],
    budget: HistoryOutputBudget,
    persist: (
      current: ToolEnvelope,
      previous: readonly ResponseItemEnvelope[],
    ) => Promise<void>,
  ): Promise<ToolEnvelope> {
    const incoming = { ...textSize(original), project }
    let bytes = this.#bytes + incoming.bytes
    let lines = this.#lines + incoming.lines
    let current = original
    const count = this.#candidates.length + 1
    // Every returned status or recovery address needs one line.
    const maxLines = Math.max(budget.maxLines, count)
    const previous: ResponseItemEnvelope[] = []
    const changes = new Map<Candidate, ReturnType<typeof textSize>>()
    if (bytes > budget.maxBytes || lines > maxLines) {
      const weight = (item: Candidate) =>
        Math.max(
          bytes > budget.maxBytes
            ? item.bytes / Math.max(1, budget.maxBytes)
            : 0,
          lines > maxLines ? item.lines / maxLines : 0,
        )
      const candidates = [...this.#candidates, incoming].sort(
        (a, b) => weight(b) - weight(a),
      )
      for (const candidate of candidates) {
        if (bytes <= budget.maxBytes && lines <= maxLines) break
        // Cut to a fair share so each newly arriving small result doesn't
        // rewrite the same large artifact for just a few more bytes.
        const target = {
          maxBytes:
            bytes > budget.maxBytes
              ? Math.floor(budget.maxBytes / count)
              : Math.min(
                  budget.maxBytes,
                  budget.maxBytes - bytes + candidate.bytes,
                ),
          maxLines:
            lines > maxLines
              ? Math.floor(maxLines / count)
              : Math.min(budget.maxLines, maxLines - lines + candidate.lines),
        }
        if (
          target.maxBytes >= candidate.bytes &&
          target.maxLines >= candidate.lines
        )
          continue
        const item = await candidate.project(target)
        const next = textSize(item)
        bytes += next.bytes - candidate.bytes
        lines += next.lines - candidate.lines
        changes.set(candidate, next)
        if (candidate === incoming) current = item
        else previous.push(item)
      }
    }
    await persist(current, previous)
    for (const [candidate, size] of changes) Object.assign(candidate, size)
    this.#candidates.push(incoming)
    this.#bytes = bytes
    this.#lines = lines
    return current
  }
}
