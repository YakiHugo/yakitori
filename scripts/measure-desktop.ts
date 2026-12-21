// Read one native session:export JSONL stream. No database, asset or provider access.
import { createReadStream } from "node:fs"
import { createInterface } from "node:readline"
import { isStoredRolloutItem } from "../src/core/rollout-schema.ts"
import type { ResponseItemEnvelope } from "../src/core/rollout.ts"
import type {
  CompletedExecutionItem,
  TokenUsage,
  ToolExecutionItem,
  ToolResultContent,
  TurnMetrics,
} from "../src/protocol/events.ts"
import { isJsonObject, type JsonValue } from "../src/protocol/json.ts"
import { PricingStore } from "../src/server/usage/pricing-store.ts"

const usage =
  "node scripts/measure-desktop.ts [--context|--scripts] <session.jsonl|->"

// Target equality here means the same tab or addressed app/window. It cannot
// establish that a reread was unnecessary or that the requested effect occurred.
function describe(
  call:
    | ToolExecutionItem
    | Extract<CompletedExecutionItem, { toolCallId: string }>,
  snapshots: Map<string, string>,
) {
  const { name, modelCallId, parentToolCallId, toolCallId } = call
  const browser = ["browser_act", "browser_inspect", "browser_wait"].includes(
    name,
  )
  const computer = [
    "computer__observe",
    "computer__input",
    "computer__app",
  ].includes(name)
  const input = isJsonObject(call.input) ? call.input : {}
  const output =
    "output" in call && isJsonObject(call.output) ? call.output : {}
  const data = isJsonObject(output.structuredContent)
    ? output.structuredContent
    : {}
  const observation = isJsonObject(data.observation) ? data.observation : data
  const tab = output.tabId ?? input.tabId
  const pid = observation.pid ?? input.pid
  const window = observation.window_id ?? input.window_id
  let target: string | undefined
  if (browser && typeof tab === "string") target = tab
  if (computer) {
    if (typeof pid === "number" && typeof window === "number")
      target = `${pid}/${window}`
    else if (
      typeof pid === "number" &&
      (observation.scope ?? input.scope) === "app"
    )
      target = `${pid}/app`
    else if (typeof input.snapshot_id === "string")
      target = snapshots.get(input.snapshot_id)
    if (target && typeof observation.snapshot_id === "string")
      snapshots.set(observation.snapshot_id, target)
  }
  const acts = (step: JsonValue) =>
    isJsonObject(step) &&
    !["wait", "text", "snapshot"].includes(String(step.action))
  const action =
    name === "computer__input" ||
    (name === "browser_act" &&
      output.dispatched !== false &&
      !["status", "inspect", "wait"].includes(String(input.operation)) &&
      (input.action !== "batch" ||
        (Array.isArray(input.steps) && input.steps.some(acts))))
  const read =
    (name === "computer__observe" && input.action === "observe") ||
    (name === "browser_inspect" &&
      ["snapshot", "text", "screenshot", "read"].includes(
        String(input.action),
      ) &&
      !input.url &&
      !input.urls)
  return {
    browser,
    computer,
    script: name === "run_script" && !parentToolCallId,
    nestedBytes:
      scripts &&
      parentToolCallId &&
      "content" in call &&
      call.content.kind === "tool_result"
        ? payloadBytes(call.content.parts)
        : undefined,
    modelCallId,
    parentToolCallId,
    toolCallId,
    target,
    action,
    read,
    resultId:
      "resultItemId" in call && typeof call.resultItemId === "string"
        ? call.resultItemId
        : undefined,
    failed: "error" in call && call.error !== undefined,
  }
}

type Call = ReturnType<typeof describe>
type Turn = {
  turnId: string
  inherited: boolean
  start?: number
  end?: number
  outcome?: string
  metrics?: TurnMetrics
  usage?: TokenUsage
  target?: { provider: string; model: string }
  mixedTargets?: boolean
  checkpoints: number
  forkStart?: boolean
  attempts: number
  snapshots: Map<string, string>
  calls: Map<string, Call>
  bytes: Map<string, number>
  initialBytes: Map<string, number>
}

// Measure the final projected content once. Count UTF-8 text and media payload
// sizes, excluding JSON framing, raw receipts and later provider replays.
function payloadBytes(parts: ToolResultContent["parts"]) {
  return parts.reduce(
    (sum, part) =>
      sum +
      (part.type === "text"
        ? Buffer.byteLength(part.text)
        : (part.sizeBytes ?? Buffer.byteLength(part.data, "base64"))),
    0,
  )
}

function recordProjection(turn: Turn, { id, item }: ResponseItemEnvelope) {
  if (item.role !== "tool") return
  const prior = turn.bytes.get(id)
  if (scripts && prior !== undefined && !turn.initialBytes.has(id))
    turn.initialBytes.set(id, prior)
  turn.bytes.set(id, payloadBytes(item.content))
}

function totalBytes(sizes: readonly (number | undefined)[]) {
  let total = 0
  for (const bytes of sizes) {
    if (bytes === undefined) return null
    total += bytes
  }
  return total
}

const prices = PricingStore.bundled()

function contextUsage(usage: TokenUsage | undefined, turn: Turn) {
  if (!usage) return null
  const {
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheWriteInputTokens,
  } = usage
  const estimate =
    !turn.target || turn.mixedTargets
      ? undefined
      : prices.estimate(
          {
            ...turn.target,
            key: "",
            at: turn.start ?? 0,
            messages: 0,
            turns: 1,
            inputTokens,
            outputTokens,
            cacheReadInputTokens: cacheReadInputTokens ?? 0,
            cacheWriteInputTokens: cacheWriteInputTokens ?? 0,
          },
          "yakitori",
        )
  return {
    inputTokens,
    outputTokens,
    cacheReadInputTokens: cacheReadInputTokens ?? null,
    cacheWriteInputTokens: cacheWriteInputTokens ?? null,
    cacheReadFraction:
      inputTokens > 0 && cacheReadInputTokens !== undefined
        ? cacheReadInputTokens / inputTokens
        : null,
    estimatedCostUsd: estimate?.cost ?? null,
    estimatedCacheSavingsUsd: estimate?.savings ?? null,
  }
}

function report(turn: Turn) {
  const elapsed = (turn.end ?? NaN) - (turn.start ?? NaN)
  const timing = {
    turnId: turn.turnId,
    inherited: turn.inherited,
    turnOutcome: turn.outcome ?? null,
    taskSuccess: null,
    turnElapsedMs: elapsed >= 0 ? elapsed : null,
    turnModelCalls: turn.metrics?.modelCalls ?? null,
    turnModelAttempts: turn.attempts || null,
    turnModelDurationMs: turn.metrics?.modelDurationMs ?? null,
    turnToolDurationMs: turn.metrics?.toolDurationMs ?? null,
  }
  if (context) {
    if (turn.start === undefined && turn.end === undefined && !turn.usage)
      return []
    const { metrics } = turn
    const latency = metrics?.latency
    return [
      {
        ...timing,
        model: turn.mixedTargets ? null : (turn.target?.model ?? null),
        checkpoints: turn.checkpoints,
        firstRequestAfterLoad: metrics?.firstRequestAfterLoad ?? null,
        firstRequestOnFork: turn.forkStart ?? false,
        total: contextUsage(turn.usage, turn),
        firstRequest: contextUsage(metrics?.firstRequestUsage, turn),
        background: contextUsage(metrics?.backgroundCompactionUsage, turn),
        discarded: contextUsage(metrics?.discardedCompactionUsage, turn),
        compactionWaitMs: latency?.compactionWaitMs ?? null,
        backgroundMs: latency?.backgroundCompactionMs ?? null,
        backgroundOverlapMs: latency?.backgroundCompactionOverlapMs ?? null,
        applied: latency?.backgroundCompactionsApplied ?? null,
        discardedCount: latency?.backgroundCompactionsDiscarded ?? null,
      },
    ]
  }
  const calls = [...turn.calls.values()]
  if (scripts) {
    if (!calls.length) return []
    const roots = calls.filter((call) => !call.parentToolCallId)
    const batches = roots.filter((call) => call.script)
    const nested = calls.filter((call) => call.parentToolCallId)
    const resultBytes = (call: Call) =>
      call.resultId ? turn.bytes.get(call.resultId) : undefined
    // The journal shows reductions to earlier siblings, but a result can
    // already be clipped at first publication. Count only observed shrinkage.
    const reductions = roots.flatMap(({ resultId }) => {
      if (!resultId) return []
      const first = turn.initialBytes.get(resultId)
      const last = turn.bytes.get(resultId)
      return first !== undefined && last !== undefined && first > last
        ? [first - last]
        : []
    })
    // Include direct-only turns for comparison. The model sees the parent's
    // projection once, even when that script invokes many child tools.
    return [
      {
        ...timing,
        scriptCalls: batches.length,
        directCalls: roots.length - batches.length,
        nestedCalls: nested.length,
        failedCalls: calls.filter((call) => call.failed).length,
        unfinishedCalls: calls.filter((call) => !call.resultId).length,
        nestedResultBytes: totalBytes(nested.map((call) => call.nestedBytes)),
        scriptResultBytes: totalBytes(batches.map(resultBytes)),
        modelVisibleResultBytes: totalBytes(roots.map(resultBytes)),
        reducedPriorResults: reductions.length,
        removedPriorResultBytes: totalBytes(reductions),
      },
    ]
  }
  const desktop = calls.filter((call) => call.browser || call.computer)
  if (!desktop.length) return []
  // Nested tools contribute real calls and failures. Only the parent result
  // enters model history, even when the script issues several desktop calls.
  const parentKey = (call: Call) =>
    JSON.stringify([call.modelCallId, call.parentToolCallId ?? call.toolCallId])
  const parents = new Map(
    calls
      .filter((call) => !call.parentToolCallId)
      .map((call) => [parentKey(call), call]),
  )
  const results = new Set(
    desktop.map((call) =>
      call.parentToolCallId
        ? parents.get(parentKey(call))?.resultId
        : call.resultId,
    ),
  )
  const visibleBytes = totalBytes(
    [...results].map((id) => (id ? turn.bytes.get(id) : undefined)),
  )
  let immediateSameTargetReads = 0,
    unknownTargetReads = 0
  for (const [index, current] of calls.entries()) {
    const previous = calls[index - 1]
    if (
      !previous?.action ||
      !current.read ||
      current.browser !== previous.browser ||
      previous.failed ||
      current.failed ||
      !previous.resultId ||
      !current.resultId
    )
      continue
    if (!current.target || !previous.target) unknownTargetReads++
    else if (current.target === previous.target) immediateSameTargetReads++
  }
  return [
    {
      ...timing,
      desktopModelCalls: desktop.every((call) => call.modelCallId)
        ? new Set(desktop.map((call) => call.modelCallId)).size
        : null,
      browserCalls: desktop.filter((call) => call.browser).length,
      computerCalls: desktop.filter((call) => call.computer).length,
      failedCalls: desktop.filter((call) => call.failed).length,
      unfinishedCalls: desktop.filter((call) => !call.resultId).length,
      immediateSameTargetReads,
      unknownTargetReads,
      modelVisibleResultBytes: visibleBytes,
      cdpCalls: null,
      waitMs: null,
    },
  ]
}

async function measure(path: string) {
  const turns = new Map<string, Turn>()
  let sessionId: string | undefined
  let pendingForkId: string | undefined
  const lines = createInterface({
    input: path === "-" ? process.stdin : createReadStream(path),
  })
  let seq = 0
  for await (const line of lines) {
    let record: unknown
    try {
      record = JSON.parse(line)
    } catch {
      // SyntaxError messages can contain sensitive excerpts from the export.
      throw new Error(`Invalid JSON at line ${seq + 1}.`)
    }
    if (
      !isStoredRolloutItem(record) ||
      record.seq !== seq ||
      (record.seq === 0) !== (record.item.type === "session_meta")
    )
      throw new Error(`Expected session:export JSONL at line ${seq + 1}.`)
    seq++
    const { item, createdAt } = record
    if (item.type === "session_meta") {
      sessionId = item.metadata.id
      if (item.metadata.forkedFromTurnId !== undefined)
        pendingForkId = item.metadata.id
      continue
    }
    const id =
      item.type === "response_item"
        ? item.item.turnId
        : "turnId" in item
          ? item.turnId
          : undefined
    if (!id) continue
    // Side chats have independent submission IDs even when their exported
    // transcript includes a frozen parent prefix.
    const key = JSON.stringify([record.threadId, id])
    const turn: Turn = turns.get(key) ?? {
      turnId: id,
      inherited: record.threadId !== sessionId,
      attempts: 0,
      checkpoints: 0,
      calls: new Map(),
      bytes: new Map(),
      initialBytes: new Map(),
      snapshots: new Map(),
    }
    turns.set(key, turn)
    if (item.type === "turn_started") turn.start = Date.parse(createdAt)
    if (item.type === "turn_completed") {
      turn.end = Date.parse(createdAt)
      turn.outcome = item.outcome
      if (item.metrics) turn.metrics = item.metrics
      if (item.usage) turn.usage = item.usage
      // A revert can move the writer segment. Use the original actor and
      // the foreground sampling marker, excluding manual or local-only work.
      if (
        record.threadId === pendingForkId &&
        item.metrics?.firstRequestAfterLoad !== undefined
      ) {
        turn.forkStart = true
        pendingForkId = undefined
      }
    }
    if (item.type === "turn_usage") turn.usage = item.usage
    if (item.type === "compacted") turn.checkpoints++
    if (item.type === "model_attempt") {
      turn.attempts++
      const { provider, model } = item.attempt.origin
      if (
        turn.target &&
        (turn.target.model !== model || turn.target.provider !== provider)
      )
        turn.mixedTargets = true
      turn.target = { provider, model }
    }
    if (context) continue
    if (item.type === "response_item") recordProjection(turn, item.item)
    if (item.type === "tool_result_projections")
      for (const response of item.items) recordProjection(turn, response)
    if (
      (item.type === "item_started" || item.type === "item_completed") &&
      "toolCallId" in item.item
    )
      turn.calls.set(item.item.itemId, describe(item.item, turn.snapshots))
  }
  if (!seq) throw new Error("Empty session export.")
  return [...turns.values()].flatMap<ReturnType<typeof report>[number]>(report)
}

const context = process.argv[2] === "--context"
const scripts = process.argv[2] === "--scripts"
const fileIndex = context || scripts ? 3 : 2
const file = process.argv[fileIndex]
if (!file || process.argv.length !== fileIndex + 1) throw new Error(usage)
if (file === "--help")
  console.log(`${usage}
Reads session:export JSONL. Reports turns with computer or browser calls.
Exclude inherited turns when totaling only the exported session's own work.
Repeated reads are adjacent successful action/read calls on one tab or app/window.
Result bytes count final tool projections including any outer script result once.
--scripts reports all tool turns, separating direct calls, scripts and child
projections. Payload sizes describe the recorded data and exclude billing estimates.
reducedPriorResults and removedPriorResultBytes measure the net shrinkage of
previously recorded results in a batch. Initial truncation is not observable.
--context reports cache reads as a fraction of all input tokens, compaction
waits and estimates using bundled USD rates. First request, background and
discarded usage are subsets of total. Discarded is also included in background.
First request after load identifies an actor starting with prior history.
Null means unknown. Task success needs separate verification.`)
else
  console.log(
    JSON.stringify(
      {
        ...(context ? { pricing: prices.status } : {}),
        turns: await measure(file),
      },
      null,
      2,
    ),
  )
