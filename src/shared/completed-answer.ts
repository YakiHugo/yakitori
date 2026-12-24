import { answerTextParts } from "../protocol/model-output.ts"
import type { ExecutionEntry } from "./execution-view.ts"

export type AssistantEntry = Extract<ExecutionEntry, { kind: "assistant" }>

export type FinalAnswer = Readonly<{
  itemIds: readonly string[]
  entry: AssistantEntry
}>

export function completedAnswer(
  entries: readonly ExecutionEntry[],
  itemIds: readonly string[] | undefined,
): FinalAnswer | undefined {
  if (
    entries.some(
      (entry) =>
        entry.kind === "turn_terminal" &&
        ["failed", "cancelled", "interrupted"].includes(entry.state),
    )
  )
    return undefined
  if (itemIds === undefined) {
    const last = entries.findLast(
      (entry) =>
        entry.kind !== "permission" &&
        entry.kind !== "compaction" &&
        entry.kind !== "image_output" &&
        entry.kind !== "turn_terminal",
    )
    if (last?.kind !== "assistant") return undefined
    itemIds = [last.source?.itemId ?? last.itemId]
  }
  const messages = new Map<string, AssistantEntry[]>()
  for (const entry of entries) {
    if (entry.kind !== "assistant") continue
    const id = entry.source?.itemId ?? entry.itemId
    const pieces = messages.get(id)
    if (pieces) pieces.push(entry)
    else messages.set(id, [entry])
  }
  if (itemIds.some((id) => !messages.has(id))) return undefined
  return composeFinalAnswer(
    itemIds
      .flatMap((id) => answerTextParts(messages.get(id) ?? []))
      .filter((entry) => !entry.refusal),
  )
}

export function composeFinalAnswer(
  pieces: readonly AssistantEntry[],
): FinalAnswer | undefined {
  const last = pieces.at(-1)
  if (last === undefined) return undefined
  if (pieces.length === 1) return { itemIds: [last.itemId], entry: last }
  let text = ""
  const incomplete = pieces.some((entry) => entry.incomplete)
  const sources = pieces.flatMap((piece) => {
    const offset = text.length
    text += piece.text
    return (piece.sources ?? []).map((source) => ({
      ...source,
      // Citation IDs are local to each recorded assistant item.
      id: JSON.stringify([piece.itemId, source.id]),
      ...(source.mentions === undefined || offset === 0
        ? {}
        : {
            mentions: source.mentions.map(({ responseSpan, ...mention }) => ({
              ...mention,
              responseSpan: {
                start: responseSpan.start + offset,
                end: responseSpan.end + offset,
              },
            })),
          }),
    }))
  })
  return {
    itemIds: pieces.map((piece) => piece.itemId),
    entry: { ...last, text, incomplete, sources },
  }
}
