import { clippedFileObservations } from "../core/context-manager.ts"
import { retainDesktopFailureCodes } from "../core/desktop-failures.ts"
import type { RolloutAssets } from "../core/rollout-assets.ts"
import type {
  HistoryOutputBudget,
  ResponseItemEnvelope,
} from "../core/rollout.ts"
import type { ModelToolResultMessage } from "../kernel/index.ts"
import type { ModelToolDefinition } from "./models/model.ts"
import { envelope } from "./models/model-history.ts"
import { toolContentText } from "./models/model-tool-content.ts"
import {
  completeToolItem,
  type ExecutedToolCall,
  toolFileObservations,
} from "./tool-execution.ts"
import { createToolOutputProjector } from "./tools/result-output.ts"
import type { StepContext } from "./tools/spec-plan.ts"

type ResultScope = Readonly<{
  workspaceRoot: string
  rolloutId: string
  rolloutAssets: RolloutAssets | undefined
  turnId: string
  toolPlan: StepContext["toolRouter"]
  historyOutputBudget: HistoryOutputBudget
}>

type ToolEnvelope = ResponseItemEnvelope &
  Readonly<{ item: ModelToolResultMessage }>
type ToolProjection = Readonly<{ envelope: ToolEnvelope; indivisible: boolean }>
type Candidate = {
  indivisible: boolean
  bytes: number
  lines: number
  project(budget: HistoryOutputBudget): Promise<ToolProjection>
}

function createProjection(
  scope: ResultScope,
  { call, item, result }: ExecutedToolCall,
): Candidate["project"] {
  const projectionContext = {
    workspaceRoot: scope.workspaceRoot,
    rolloutId: scope.rolloutId,
    toolCallId: call.id,
    ...(scope.rolloutAssets ? { rolloutAssets: scope.rolloutAssets } : {}),
  }
  const original = envelope(scope.turnId, {
    role: "tool",
    toolCallId: call.id,
    content: [],
    ...(!result.ok ? { isError: true } : {}),
    ...(call.toolKind === "tool_search"
      ? {
          toolSearch: {
            tools: result.ok
              ? (
                  result.output as {
                    tools: readonly ModelToolDefinition[]
                  }
                ).tools
              : [],
          },
        }
      : {}),
  })
  const desktopFailureCodes = retainDesktopFailureCodes(
    result.desktopFailureCodes ?? [],
  )
  const projectContent = createToolOutputProjector(
    result,
    projectionContext,
    "result.txt",
    item.name,
  )
  const grants = toolFileObservations(result)
  return async (budget) => {
    const {
      toolContentTruncated,
      retainedReadText,
      recoveryControls,
      recoveryFiles,
      toolContentBlockCount,
      content,
    } = await projectContent(budget)
    const fileObservations = toolContentTruncated
      ? clippedFileObservations(grants, retainedReadText === true)
      : grants
    return {
      // A complete recovery address has no smaller representation.
      // Keep later arrivals from rewriting the same disk artifact.
      indivisible:
        Boolean(recoveryControls?.length) &&
        content.every(
          (part) =>
            part.type !== "text" || recoveryControls?.includes(part.text),
        ),
      envelope: {
        ...original,
        ...(recoveryFiles?.length
          ? { checkpointResources: recoveryFiles }
          : {}),
        ...(desktopFailureCodes.length ? { desktopFailureCodes } : {}),
        item: {
          ...original.item,
          role: "tool" as const,
          toolCallId: call.id,
          content,
          ...(fileObservations.length ? { fileObservations } : {}),
        },
        ...(toolContentBlockCount === undefined
          ? {}
          : { toolContentBlockCount }),
      },
    }
  }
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
    scope: ResultScope,
    completed: ExecutedToolCall,
    modelCallId: string,
    persist: (
      current: ToolEnvelope,
      completion: Awaited<ReturnType<typeof completeToolItem>>,
      previous: readonly ResponseItemEnvelope[],
    ) => Promise<void>,
  ): Promise<ToolEnvelope> {
    const budget = scope.historyOutputBudget
    const project = createProjection(scope, completed)
    const original = await project(budget)
    const incoming = {
      ...textSize(original.envelope),
      indivisible: original.indivisible,
      project,
    }
    let bytes = this.#bytes + incoming.bytes
    let lines = this.#lines + incoming.lines
    let current = original.envelope
    const count = this.#candidates.length + 1
    // Every returned status or recovery address needs one line.
    const maxLines = Math.max(budget.maxLines, count)
    const previous = new Map<Candidate, ToolEnvelope>()
    const changes = new Map<
      Candidate,
      Pick<Candidate, "bytes" | "lines" | "indivisible">
    >()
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
      const reduce = async (
        candidate: Candidate,
        target: HistoryOutputBudget,
      ) => {
        const size = changes.get(candidate) ?? candidate
        if (
          size.indivisible ||
          (target.maxBytes >= size.bytes && target.maxLines >= size.lines)
        )
          return
        const { envelope: item, indivisible } = await candidate.project(target)
        const next = textSize(item)
        // A full recovery path can cost more than a small original. Keep the
        // shortest usable projection when either would exceed the allocation.
        if (
          (next.bytes >= size.bytes && next.lines >= size.lines) ||
          (next.bytes > size.bytes &&
            bytes + next.bytes - size.bytes > budget.maxBytes) ||
          (next.lines > size.lines &&
            lines + next.lines - size.lines > maxLines)
        )
          return
        bytes += next.bytes - size.bytes
        lines += next.lines - size.lines
        changes.set(candidate, { ...next, indivisible })
        if (candidate === incoming) current = item
        else previous.set(candidate, item)
      }
      for (const candidate of candidates) {
        if (bytes <= budget.maxBytes && lines <= maxLines) break
        // Leave room for new results instead of rewriting a large artifact
        // for only a few bytes on each subsequent completion.
        await reduce(candidate, {
          maxBytes:
            bytes > budget.maxBytes
              ? Math.floor(budget.maxBytes / count)
              : candidate.bytes,
          maxLines:
            lines > maxLines ? Math.floor(maxLines / count) : candidate.lines,
        })
      }
      // When a recovery path exceeded its share, other previews may still
      // cover the deficit. A batch of indivisible addresses has its own floor.
      for (const candidate of candidates) {
        if (bytes <= budget.maxBytes && lines <= maxLines) break
        const size = changes.get(candidate) ?? candidate
        await reduce(candidate, {
          maxBytes: Math.max(
            0,
            size.bytes - Math.max(0, bytes - budget.maxBytes),
          ),
          maxLines: Math.max(1, size.lines - Math.max(0, lines - maxLines)),
        })
      }
    }
    const completion = await completeToolItem(
      scope.toolPlan,
      { ...completed.item, modelCallId },
      current.id,
      completed.result,
      { content: current.item.content },
      scope,
      completed.timing,
    )
    await persist(current, completion, [...previous.values()])
    for (const [candidate, size] of changes) Object.assign(candidate, size)
    this.#candidates.push(incoming)
    this.#bytes = bytes
    this.#lines = lines
    return current
  }
}
