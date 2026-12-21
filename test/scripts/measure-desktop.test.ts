import { execFileSync } from "node:child_process"
import { expect, it } from "vitest"
import type {
  RolloutItem,
  ResponseItemEnvelope,
} from "../../src/core/rollout.ts"
import type {
  JsonObject,
  ToolExecutionItem,
} from "../../src/protocol/events.ts"

const createdAt = "2026-12-12T00:00:00.000Z"
const turnId = "turn_fixture"
const metadata = {
  id: "s",
  rolloutId: "r",
  conversationId: "c",
  createdAt,
  updatedAt: createdAt,
}
const header = { type: "session_meta", metadata }
const observe = { action: "observe", pid: 7, window_id: 9 }
const input = { action: "type", snapshot_id: "win" }
const click = { action: "click", tabId: "a" }

function tool(
  name: string,
  id: string,
  input: JsonObject,
  parentToolCallId?: string,
): ToolExecutionItem {
  return {
    type: "dynamic_tool_call",
    itemId: id,
    toolCallId: id,
    name,
    input,
    modelCallId: "model_round",
    requiresPermission: false,
    ...(parentToolCallId ? { parentToolCallId } : {}),
  }
}
function completed(
  call: ToolExecutionItem,
  output: JsonObject = {},
  failed = false,
): RolloutItem {
  return {
    type: "item_completed",
    turnId,
    item: {
      ...call,
      resultItemId: call.toolCallId,
      output,
      content: {
        kind: "tool_result",
        parts: [{ type: "text", text: "private trace" }],
      },
      ...(failed ? { error: { message: "failed" } } : {}),
    },
  }
}
function projection(
  id: string,
  text: string,
  image = false,
): ResponseItemEnvelope {
  const file = { rolloutId: "r", path: "private.jpg" }
  const screenshot = {
    type: "image",
    mediaType: "image/jpeg",
    file,
    sizeBytes: 80,
  } as const
  const content = [
    { type: "text" as const, text },
    ...(image ? [screenshot] : []),
  ]
  return {
    id,
    turnId,
    createdAt,
    item: { role: "tool", toolCallId: id, content },
  }
}

function measure(items: RolloutItem[], ...options: string[]): unknown {
  const input = [header, ...items]
    .map((item, seq) => {
      const time =
        item.type === "turn_completed" ? "2026-12-12T00:00:02.000Z" : createdAt
      return JSON.stringify({
        threadId: "s",
        rolloutId: "r",
        seq,
        item,
        createdAt: time,
      })
    })
    .join("\n")
  const stdout = execFileSync(
    process.execPath,
    ["scripts/measure-desktop.ts", ...options, "-"],
    { input, encoding: "utf8" },
  )
  expect(stdout).not.toContain("private")
  return JSON.parse(stdout)
}

it("reports cache reads and discarded work as subsets of cumulative turn usage even without tools", () => {
  const usage = {
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadInputTokens: 700,
  }
  const draft = {
    inputTokens: 200,
    outputTokens: 20,
    cacheReadInputTokens: 100,
  }
  const data = measure(
    [
      { type: "turn_started", turnId, inputItemId: "start" },
      {
        type: "model_attempt",
        turnId,
        attempt: {
          origin: {
            callId: "call",
            attemptId: "try",
            attempt: 1,
            provider: "openai",
            model: "gpt-6.3-astra",
          },
          wireApi: "openai_responses",
          outcome: "completed",
        },
      },
      { type: "turn_usage", turnId, usage: draft },
      {
        type: "turn_completed",
        turnId,
        outcome: "completed",
        usage,
        metrics: {
          modelCalls: 2,
          toolCalls: 0,
          modelDurationMs: 500,
          toolDurationMs: 0,
          firstRequestAfterLoad: true,
          firstRequestUsage: {
            inputTokens: 800,
            outputTokens: 180,
            cacheReadInputTokens: 600,
          },
          backgroundCompactionUsage: draft,
          discardedCompactionUsage: draft,
          latency: {
            setupMs: 0,
            backgroundCompactionMs: 200,
            backgroundCompactionOverlapMs: 175,
            backgroundCompactionsApplied: 0,
            backgroundCompactionsDiscarded: 1,
            compactionWaitMs: 25,
          },
        },
      },
    ],
    "--context",
  )
  expect(data).toMatchObject({
    turns: [
      {
        firstRequestAfterLoad: true,
        firstRequest: { cacheReadFraction: 0.75 },
        total: {
          inputTokens: 1000,
          cacheReadFraction: 0.7,
          estimatedCostUsd: expect.any(Number),
        },
        background: { inputTokens: 200 },
        discarded: { inputTokens: 200 },
        compactionWaitMs: 25,
      },
    ],
  })
})

it("counts child payloads separately from a script's final model-visible projection", () => {
  const items: RolloutItem[] = [
    completed(tool("read_file", "file", {})),
    { type: "response_item", item: projection("file", "direct") },
  ]
  expect(measure(items, "--scripts")).toMatchObject({
    turns: [{ directCalls: 1, scriptCalls: 0, modelVisibleResultBytes: 6 }],
  })
  items.push(
    completed(tool("run_script", "batch", { code: "private" })),
    completed(tool("tool_search", "search", {}, "batch")),
    completed(tool("lookup", "read", {}, "batch"), {}, true),
    { type: "response_item", item: projection("batch", "long version", true) },
    {
      type: "tool_result_projections",
      turnId,
      items: [projection("batch", "shorter", true)],
    },
    {
      type: "tool_result_projections",
      turnId,
      items: [projection("batch", "图", true)],
    },
  )
  expect(measure(items, "--scripts")).toMatchObject({
    turns: [
      {
        directCalls: 1,
        scriptCalls: 1,
        nestedCalls: 2,
        failedCalls: 1,
        nestedResultBytes: 26,
        scriptResultBytes: 83,
        modelVisibleResultBytes: 89,
        reducedPriorResults: 1,
        removedPriorResultBytes: 9,
      },
    ],
  })
  items.push({
    type: "item_started",
    turnId,
    item: tool("run_script", "unfinished", {}),
  })
  expect(measure(items, "--scripts")).toMatchObject({
    turns: [
      {
        unfinishedCalls: 1,
        scriptResultBytes: null,
        modelVisibleResultBytes: null,
      },
    ],
  })
})

it("counts the latest projections, with one parent result for nested desktop calls", () => {
  const act = tool("browser_act", "click", click)
  const script = tool("run_script", "script", { code: "private" })
  const origin = {
    callId: "model_round",
    attemptId: "try1",
    attempt: 1,
    provider: "p",
    model: "m",
  }
  const metrics = {
    modelCalls: 2,
    toolCalls: 3,
    modelDurationMs: 750,
    toolDurationMs: 800,
  }
  const report = measure([
    { type: "turn_started", turnId, inputItemId: "start" },
    {
      type: "model_attempt",
      turnId,
      attempt: { origin, wireApi: "test", outcome: "completed" },
    },
    { type: "item_started", turnId, item: act },
    { type: "response_item", item: projection("click", "private long result") },
    completed(act),
    { type: "response_item", item: projection("inspect", "abc") },
    completed(tool("browser_inspect", "inspect", { action: "snapshot" }), {
      tabId: "a",
    }),
    { type: "item_started", turnId, item: script },
    completed(tool("computer__observe", "first", observe, "script"), {
      structuredContent: { snapshot_id: "win" },
    }),
    completed(tool("computer__input", "type", input, "script")),
    completed(tool("computer__observe", "last", observe, "script")),
    completed(tool("browser_wait", "wait", {}, "script"), {}, true),
    {
      type: "tool_result_projections",
      turnId,
      items: [projection("click", "图")],
    },
    { type: "response_item", item: projection("script", "ok", true) },
    completed(script),
    { type: "turn_completed", turnId, outcome: "completed", metrics },
  ])
  expect(report).toEqual({
    turns: [
      {
        turnId,
        inherited: false,
        turnOutcome: "completed",
        taskSuccess: null,
        turnElapsedMs: 2000,
        turnModelCalls: 2,
        turnModelAttempts: 1,
        turnModelDurationMs: 750,
        turnToolDurationMs: 800,
        desktopModelCalls: 1,
        browserCalls: 3,
        computerCalls: 3,
        failedCalls: 1,
        unfinishedCalls: 0,
        immediateSameTargetReads: 2,
        unknownTargetReads: 0,
        modelVisibleResultBytes: 88,
        cdpCalls: null,
        waitMs: null,
      },
    ],
  })
})

it("keeps unfinished work unknown and excludes different targets and non-adjacent reads", () => {
  const snapshot = (tabId: string) =>
    tool("browser_inspect", tabId, { action: "snapshot", tabId })
  const report = measure([
    completed(tool("browser_act", "one", click)),
    completed(snapshot("b")),
    completed(tool("browser_act", "two", click)),
    completed(tool("read_file", "other", {})),
    completed(snapshot("a")),
    completed(tool("computer__input", "missing", input)),
    completed(tool("computer__observe", "check", observe)),
    { type: "item_started", turnId, item: tool("browser_wait", "waiting", {}) },
  ])
  expect(report).toMatchObject({
    turns: [
      {
        turnOutcome: null,
        turnElapsedMs: null,
        turnModelCalls: null,
        modelVisibleResultBytes: null,
        browserCalls: 5,
        computerCalls: 2,
        failedCalls: 0,
        unfinishedCalls: 1,
        immediateSameTargetReads: 0,
        unknownTargetReads: 1,
      },
    ],
  })
})
