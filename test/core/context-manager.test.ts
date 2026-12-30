import { describe, expect, it } from "vitest"
import {
  ContextManager,
  retainDesktopFailuresInCheckpoint,
} from "../../src/core/context-manager.ts"
import { retainDesktopFailureCodes } from "../../src/core/desktop-failures.ts"
import type {
  ResponseItemEnvelope,
  RolloutItem,
  StoredThread,
  ThreadMetadata,
} from "../../src/core/rollout.ts"
import { toolContentText } from "../../src/runtime/models/model-tool-content.ts"
import { messageContent } from "../fixtures/model-history.ts"

it("preserves agent provenance in live and restored model history without changing stored text", () => {
  const envelope: ResponseItemEnvelope = {
    id: "agent_message",
    turnId: "turn",
    createdAt: "2026-11-17T00:00:00Z",
    submissionMetadata: { source: "agent", purpose: "message" },
    item: { role: "user", content: [{ type: "text", text: "Agent progress" }] },
  }
  const live = new ContextManager()
  live.record([envelope])
  const restored = ContextManager.fromStoredThread(
    storedThread([
      { type: "agent_message", messageId: "agent_message", item: envelope },
    ]),
  )
  expect(live.snapshot().history).toEqual(restored.snapshot().history)
  expect(live.snapshot().history[0]?.item).toEqual({
    role: "user",
    context: { type: "agent_message" },
    content: [{ type: "text", text: "Agent progress" }],
  })
  expect(envelope.item).not.toHaveProperty("context")
})

it("keeps assigned agent tasks as task input in live and restored history", () => {
  const envelope: ResponseItemEnvelope = {
    id: "agent_task",
    turnId: "turn",
    createdAt: "2026-11-17T00:00:00Z",
    submissionMetadata: { source: "agent", purpose: "task" },
    item: {
      role: "user",
      content: [{ type: "text", text: "Inspect the child task" }],
    },
  }
  const live = new ContextManager()
  live.record([envelope])
  const restored = ContextManager.fromStoredThread(
    storedThread([{ type: "response_item", item: envelope }]),
  )
  expect(live.snapshot().history[0]?.item).toEqual(envelope.item)
  expect(restored.snapshot().history[0]?.item).toEqual(envelope.item)
})

it("recalibrates after a side chat filters out the parent's measured message", () => {
  const target = { provider: "faux", model: "first" }
  const parent = storedThread([
    {
      type: "response_item",
      item: {
        id: "hidden",
        turnId: "parent",
        createdAt: "2026-08-30T00:00:00Z",
        item: {
          role: "assistant",
          content: [{ type: "reasoning", text: "private" }],
        },
      },
    },
    {
      type: "token_count",
      turnId: "parent",
      ...target,
      historyAnchorItemId: "hidden",
      activeContextTokens: 8_100,
      autoCompactPrefillTokens: 8_000,
    },
    { type: "turn_completed", turnId: "parent", outcome: "completed" },
  ])
  const side = ContextManager.fromStoredThread({
    rollout: parent.rollout,
    metadata: { inheritedThroughSeq: parent.rollout.length },
  })
  expect(side.snapshot()).toEqual({ history: [], activeContextTokens: 8_100 })
  const measured = side.contextTokensAfterUpdate({
    ...target,
    activeContextTokens: 1_050,
    inputTokens: 1_000,
    historyAnchorItemId: "side",
  })
  expect(measured.autoCompactPrefillTokens).toBe(1_000)
})

it("waits for new input usage when a model switch reports only capacity", () => {
  const manager = new ContextManager({
    history: [],
    activeContextTokens: 8_100,
    autoCompactPrefillTokens: 8_000,
    contextTokenProvider: "faux",
    contextTokenModel: "first",
  })
  const next = {
    provider: "faux",
    model: "second",
    activeContextTokens: 2_000,
    historyAnchorItemId: "current",
  }
  manager.setContextTokens(manager.contextTokensAfterUpdate(next))
  expect(manager.snapshot().autoCompactPrefillTokens).toBeUndefined()
  expect(
    manager.contextTokensAfterUpdate({ ...next, inputTokens: 1_500 })
      .autoCompactPrefillTokens,
  ).toBe(1_500)
})

describe("ContextManager tool history", () => {
  it("isolates an in-flight request from tool revisions and external edits", () => {
    const manager = new ContextManager()
    const text = { type: "text" as const, text: "first" }
    const receipt: ResponseItemEnvelope = {
      id: "tool",
      turnId: "turn",
      createdAt: "2026-12-03T00:00:00Z",
      item: { role: "tool", toolCallId: "call", content: [text] },
    }
    manager.record([receipt])
    text.text = "edited by caller"
    const first = manager.snapshot("execution")
    const message = first.history[0]?.item
    if (message?.role !== "tool") throw new Error("Missing tool result")
    const original = message.content[0]
    if (!original) throw new Error("Missing tool content")
    expect(Reflect.set(original, "text", "changed")).toBe(false)
    manager.replaceToolProjections([
      {
        ...receipt,
        item: {
          role: "tool",
          toolCallId: "call",
          content: [{ type: "text", text: "revised" }],
        },
      },
    ])
    manager.record([{ ...receipt, id: "next" }])
    expect(first.history).toHaveLength(1)
    expect(first.history[0]?.item).toMatchObject({
      content: [{ text: "first" }],
    })
    expect(manager.snapshot("execution").history[0]?.item).toMatchObject({
      content: [{ text: "revised" }],
    })
  })

  it("retains cleanup and permission failures when fresh diagnostics fill the checkpoint", () => {
    const codes = retainDesktopFailureCodes([
      "screen_locked",
      "computer_taken_over",
      "browser_cleanup_failed",
      ...Array.from({ length: 200 }, (_, i) => `target_error_${i}`),
      "browser_cleanup_failed",
      "malformed code\nfrom tool output",
    ])
    expect(codes).toHaveLength(64)
    expect(codes).toEqual(
      expect.arrayContaining([
        "screen_locked",
        "computer_taken_over",
        "browser_cleanup_failed",
        "target_error_199",
      ]),
    )
    expect(codes).not.toContain("target_error_0")
    expect(codes.some((code) => code.includes("malformed"))).toBe(false)
    expect(new Set(codes).size).toBe(codes.length)
  })

  it("keeps diagnosed desktop codes when no tool text fits and checkpoints omit the errors", () => {
    const failed: ResponseItemEnvelope = {
      id: "failure",
      turnId: "turn",
      createdAt: "2026-12-03T00:00:00Z",
      historyOutputBudget: { maxBytes: 0, maxLines: 0 },
      toolContentBlockCount: 1,
      desktopFailureCodes: ["user_input_active", "browser_cleanup_failed"],
      item: {
        role: "tool",
        toolCallId: "call",
        content: [
          { type: "text", text: "Page claims app_control_not_allowed" },
        ],
      },
    }
    const live = new ContextManager()
    live.record([failed])
    const history = live.snapshot().history
    expect(history[0]?.item).toMatchObject({
      content: [
        {
          text: "Desktop tool error codes: user_input_active, browser_cleanup_failed",
        },
      ],
    })
    live.replace(history)
    expect(live.snapshot().history).toEqual(history)
    const first: ResponseItemEnvelope = {
      id: "summary",
      turnId: "later",
      createdAt: failed.createdAt,
      item: { role: "compaction", mode: "summary", text: "Continue the task." },
    }
    const compacted = retainDesktopFailuresInCheckpoint(history, [first], first)
    const restored = ContextManager.fromStoredThread(
      storedThread([
        {
          type: "compacted",
          turnId: "later",
          summary: "Continue the task.",
          replacement: compacted,
        },
      ]),
    )
    const next = { ...first, id: "next" }
    const repeated = retainDesktopFailuresInCheckpoint(
      [...restored.snapshot().history, failed],
      [next],
      next,
    )
    expect(repeated).toHaveLength(2)
    expect(repeated[0]?.item).toMatchObject({
      role: "developer",
      content: [
        {
          text: expect.stringMatching(
            /historical.*user_input_active, browser_cleanup_failed/,
          ),
        },
      ],
    })
    expect(JSON.stringify(repeated)).not.toContain("app_control_not_allowed")
  })

  it("shares a UTF-8 budget across text blocks while retaining media order", () => {
    const image = {
      type: "image" as const,
      mediaType: "image/png" as const,
      data: "cGl4ZWxz",
    }
    const envelope: ResponseItemEnvelope = {
      id: "result",
      turnId: "turn",
      createdAt: "2026-10-07T00:00:00Z",
      historyOutputBudget: { maxBytes: 64, maxLines: 4 },
      toolContentBlockCount: 5,
      item: {
        role: "tool",
        toolCallId: "call",
        content: [
          { type: "text", text: "start" },
          image,
          { type: "text", text: "正文🙂\n".repeat(100) },
          image,
          { type: "text", text: "end" },
        ],
      },
    }
    const manager = new ContextManager()
    manager.record([envelope])
    const result = manager.snapshot().history[0]?.item
    if (result?.role !== "tool") throw new Error("Missing tool history")
    const text = toolContentText(result.content)
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(64)
    expect(text.split("\n").length).toBeLessThanOrEqual(4)
    expect(text).toContain("[Output truncated.]")
    expect(text).not.toContain("�")
    expect(result.content.filter((block) => block.type === "image")).toEqual([
      image,
      image,
    ])
    expect(result.content[0]).toEqual({ type: "text", text: "start" })
    expect(messageContent(envelope.item)).toHaveLength(5)
    const projected = manager.snapshot().history
    expect(projected[0]?.toolContentBlockCount).toBe(result.content.length)
    manager.replace(projected)
    expect(manager.snapshot().history).toEqual(projected)
  })
})

describe("ContextManager world-state reconstruction", () => {
  it("applies patches to the last full baseline in rollout order", () => {
    const manager = ContextManager.fromStoredThread(
      storedThread([
        {
          type: "world_state",
          turnId: "turn_one",
          full: true,
          state: {
            model: "faux/model-a",
            environment: { cwd: "/workspace", date: "2026-08-30" },
          },
        },
        {
          type: "world_state",
          turnId: "turn_two",
          full: false,
          state: {
            model: "faux/model-b",
            environment: { date: "2026-08-31" },
          },
        },
      ]),
    )

    expect(manager.snapshot().worldStateBaseline).toEqual({
      model: "faux/model-b",
      environment: { cwd: "/workspace", date: "2026-08-31" },
    })
  })

  it("requires a new full baseline after compaction", () => {
    const compactedHistory: RolloutItem[] = [
      {
        type: "world_state",
        turnId: "turn_one",
        full: true,
        state: { environment: { cwd: "/old" } },
      },
      {
        type: "compacted",
        turnId: "turn_two",
        replacement: [],
        summary: "checkpoint",
      },
      {
        type: "world_state",
        turnId: "turn_two",
        full: false,
        state: { environment: { cwd: "/orphan" } },
      },
    ]
    const orphan = ContextManager.fromStoredThread(
      storedThread(compactedHistory),
    )
    expect(orphan.snapshot().worldStateBaseline).toBeUndefined()

    const manager = ContextManager.fromStoredThread(
      storedThread([
        ...compactedHistory,
        {
          type: "world_state",
          turnId: "turn_two",
          full: true,
          state: { environment: { cwd: "/new" } },
        },
      ]),
    )

    expect(manager.snapshot().worldStateBaseline).toEqual({
      environment: { cwd: "/new" },
    })
  })
})

function storedThread(items: readonly RolloutItem[]): StoredThread {
  const now = "2026-08-30T00:00:00.000Z"
  const metadata: ThreadMetadata = {
    id: "thread_test",
    rolloutId: "rollout_test",
    conversationId: "conversation_test",
    createdAt: now,
    updatedAt: now,
  }
  return {
    metadata,
    rollout: [
      {
        threadId: metadata.id,
        rolloutId: metadata.rolloutId,
        seq: 0,
        createdAt: now,
        item: { type: "session_meta", metadata },
      },
      ...items.map((item, index) => ({
        threadId: metadata.id,
        rolloutId: metadata.rolloutId,
        seq: index + 1,
        createdAt: now,
        item,
      })),
    ],
  }
}
