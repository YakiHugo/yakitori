// Read one native session:export JSONL stream. No database, asset or provider access.
import { createReadStream } from "node:fs"
import { createInterface } from "node:readline"
import { isStoredRolloutItem } from "../src/core/rollout-schema.ts"
import type { ResponseItemEnvelope } from "../src/core/rollout.ts"
import type { ToolExecutionItem, TurnMetrics } from "../src/protocol/events.ts"
import { isJsonObject, type JsonValue } from "../src/protocol/json.ts"

const usage = "node scripts/measure-desktop.ts <session.jsonl|->"

// Target equality here means the same tab or addressed app/window. It cannot
// establish that a reread was unnecessary or that the requested effect occurred.
function describe(call: ToolExecutionItem, snapshots: Map<string, string>) {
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
  start?: number
  end?: number
  outcome?: string
  metrics?: TurnMetrics
  attempts: number
  snapshots: Map<string, string>
  calls: Map<string, Call>
  bytes: Map<string, number>
}

// Measure the final projected content once. Count UTF-8 text and media payload
// sizes, excluding JSON framing, raw receipts and later provider replays.
function recordProjection(turn: Turn, { id, item }: ResponseItemEnvelope) {
  if (item.role !== "tool") return
  turn.bytes.set(
    id,
    item.content.reduce(
      (sum, part) =>
        sum +
        (part.type === "text"
          ? Buffer.byteLength(part.text)
          : (part.sizeBytes ?? Buffer.byteLength(part.data, "base64"))),
      0,
    ),
  )
}

function report(turnId: string, turn: Turn) {
  const calls = [...turn.calls.values()]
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
  let visibleBytes: number | null = 0
  for (const id of results) {
    const bytes = id ? turn.bytes.get(id) : undefined
    if (bytes === undefined) {
      visibleBytes = null
      break
    }
    visibleBytes += bytes
  }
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
  const elapsed = (turn.end ?? NaN) - (turn.start ?? NaN)
  return [
    {
      turnId,
      turnOutcome: turn.outcome ?? null,
      taskSuccess: null,
      turnElapsedMs: elapsed >= 0 ? elapsed : null,
      turnModelCalls: turn.metrics?.modelCalls ?? null,
      turnModelAttempts: turn.attempts || null,
      turnModelDurationMs: turn.metrics?.modelDurationMs ?? null,
      turnToolDurationMs: turn.metrics?.toolDurationMs ?? null,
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
    const id =
      item.type === "response_item"
        ? item.item.turnId
        : "turnId" in item
          ? item.turnId
          : undefined
    if (!id) continue
    const turn: Turn = turns.get(id) ?? {
      attempts: 0,
      calls: new Map(),
      bytes: new Map(),
      snapshots: new Map(),
    }
    turns.set(id, turn)
    if (item.type === "turn_started") turn.start = Date.parse(createdAt)
    if (item.type === "turn_completed") {
      turn.end = Date.parse(createdAt)
      turn.outcome = item.outcome
      if (item.metrics) turn.metrics = item.metrics
    }
    if (item.type === "model_attempt") turn.attempts++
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
  return [...turns].flatMap(([id, turn]) => report(id, turn))
}

const file = process.argv[2]
if (!file || process.argv.length !== 3) throw new Error(usage)
if (file === "--help")
  console.log(`${usage}
Reads session:export JSONL. Reports turns with computer or browser calls.
Repeated reads are adjacent successful action/read calls on one tab or app/window.
Result bytes count final tool projections including any outer script result once.
Null means unknown. Task success needs separate verification.`)
else console.log(JSON.stringify({ turns: await measure(file) }, null, 2))
