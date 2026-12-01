import type {
  EngineInheritedContext,
  EngineSessionSnapshot,
} from "../protocol/engine.ts"
import { projectEngineSession } from "../shared/acp-execution-view.ts"

// Bound the additional plain text sent in a single ACP prompt. The most recent
// observed answers get priority when a parent transcript exceeds this byte budget.
const contextByteBudget = 18 * 1024

export function externalSideContext(
  snapshot: EngineSessionSnapshot,
  throughSeq?: number,
): EngineInheritedContext {
  const end = throughSeq ?? snapshot.events.at(-1)?.seq ?? 0
  const completed = new Map<string, number>()
  for (const { event, seq } of snapshot.events) {
    if (seq > end) break
    if (event.type === "turn.status" && event.status === "completed")
      completed.set(event.turnId, seq)
  }
  const entries = projectEngineSession({
    ...snapshot,
    events: snapshot.events.filter(
      ({ event, seq }) =>
        seq <= end && event.turnId !== undefined && completed.has(event.turnId),
    ),
  }).executionView.entries
  const lines: string[] = []
  const answers = new Map<string, string[]>()
  for (const entry of entries) {
    if (entry.kind !== "assistant" || !entry.text.trim()) continue
    const texts = answers.get(entry.turnId) ?? []
    texts.push(entry.text)
    answers.set(entry.turnId, texts)
  }
  const inputs = new Map(
    snapshot.requests.map((request) => [request.turnId, request.input.text]),
  )
  let remaining = contextByteBudget
  for (const id of [...completed.keys()].reverse()) {
    const pairs = [
      ["user", inputs.get(id)],
      ["assistant", answers.get(id)?.join("\n")],
    ]
    for (const [role, text] of pairs.reverse()) {
      if (!text?.trim() || remaining === 0) continue
      const encoded = Buffer.from(`${role}: ${text.trim()}\n`)
      const chunk = encoded.subarray(0, remaining)
      // A streaming decoder drops an incomplete UTF-8 tail at the cutoff.
      lines.push(new TextDecoder().decode(chunk, { stream: true }))
      remaining -= chunk.length
    }
    if (remaining === 0) break
  }
  return {
    sourceSessionId: snapshot.session.id,
    throughSeq: [...completed.values()].at(-1) ?? 0,
    summary: lines.reverse().join("").trimEnd(),
  }
}
