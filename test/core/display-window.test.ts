import { describe, expect, it } from "vitest"
import { selectDisplayWindow } from "../../src/core/display-window.ts"
import type {
  ResponseItemEnvelope,
  StoredRolloutItem,
} from "../../src/core/rollout.ts"
import { turnInputSubmissionMetadata } from "../../src/core/turn-input-metadata.ts"
import {
  createUserInput,
  inputContentToModelMessage,
} from "../../src/core/user-input.ts"
import { SessionConfiguration } from "../../src/runtime/session-configuration.ts"

function record(
  seq: number,
  item: StoredRolloutItem["item"],
): StoredRolloutItem {
  return {
    threadId: "thread_1",
    rolloutId: "rollout_1",
    seq,
    createdAt: "2026-11-11T00:00:00.000Z",
    item,
  }
}

function userInput(seq: number, id: string, text: string): StoredRolloutItem {
  return record(seq, {
    type: "response_item",
    item: {
      id,
      turnId: id,
      createdAt: "2026-11-11T00:00:00.000Z",
      item: { role: "user", content: [{ type: "text", text }] },
    },
  })
}

function turnStart(seq: number, turnId: string): StoredRolloutItem {
  return record(seq, { type: "turn_started", turnId })
}

function threadInput(seq: number, id: string, turnId = id): StoredRolloutItem {
  const content = createUserInput("A task from another thread.")
  const provenance = {
    sourceThreadId: "thread_sender",
    sourceRequestId: `request_${id}`,
  }
  return record(seq, {
    type: "response_item",
    item: {
      id,
      turnId,
      createdAt: "2026-11-11T00:00:00.000Z",
      item: inputContentToModelMessage(content, undefined, provenance),
      ...turnInputSubmissionMetadata({
        submissionId: `submission_${id}`,
        source: "agent",
        content,
        provenance,
      }),
    },
  })
}

function turnContext(seq: number, turnId: string): StoredRolloutItem {
  const selection = { provider: "faux", model: "scripted" }
  return record(seq, {
    type: "turn_context",
    context: {
      turnId,
      selection,
      configuration: SessionConfiguration.create({
        selection,
        workspaceRoot: "/workspace",
        enabledTools: [],
        approvalPolicy: "always_approve",
        promptCacheKey: turnId,
      }).snapshot,
    },
  })
}

describe("selectDisplayWindow", () => {
  it("keeps the latest user prompt and the replies after it", () => {
    const early = userInput(1, "input_early", "earlier")
    const latest = userInput(4, "input_latest", "current")
    const reply = record(5, {
      type: "turn_completed",
      turnId: "turn_latest",
      outcome: "completed",
    })
    const window = selectDisplayWindow([
      record(0, {
        type: "session_meta",
        metadata: {
          id: "thread_1",
          rolloutId: "rollout_1",
          conversationId: "thread_1",
          createdAt: "2026-11-11T00:00:00.000Z",
          updatedAt: "2026-11-11T00:00:00.000Z",
        },
      }),
      early,
      record(2, {
        type: "token_count",
        turnId: "turn_early",
        activeContextTokens: 12,
      }),
      record(3, {
        type: "turn_completed",
        turnId: "turn_early",
        outcome: "completed",
      }),
      latest,
      reply,
    ])
    expect(window.records.map((entry) => entry.seq)).toEqual([4, 5])
    expect(window.lookbehind.map((entry) => entry.item.type)).toEqual([
      "token_count",
    ])
    expect(window.hasEarlier).toBe(true)
  })

  it("reports no earlier conversation when the latest prompt is the first one", () => {
    const window = selectDisplayWindow([
      userInput(1, "input_only", "only"),
      record(2, {
        type: "token_count",
        turnId: "turn_only",
        activeContextTokens: 4,
      }),
    ])
    expect(window.hasEarlier).toBe(false)
    expect(window.records.map((entry) => entry.seq)).toEqual([1, 2])
  })

  it("partitions complete Turn records without moving coverage to supplemental state", () => {
    const records = [
      turnStart(1, "input_early"),
      turnContext(2, "input_early"),
      userInput(3, "input_early", "earlier"),
      record(4, {
        type: "token_count",
        turnId: "input_early",
        activeContextTokens: 12,
      }),
      record(5, {
        type: "turn_completed",
        turnId: "input_early",
        outcome: "completed",
      }),
      turnStart(6, "input_latest"),
      turnContext(7, "input_latest"),
      userInput(8, "input_latest", "current"),
    ]
    const latest = selectDisplayWindow(records)
    expect(latest.records.map((entry) => entry.seq)).toEqual([6, 7, 8])
    expect(latest.lookbehind.map((entry) => entry.seq)).toEqual([2, 4, 5])
    const earlier = selectDisplayWindow(records, latest.records[0]?.seq)
    expect(earlier.records.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5])
    expect(earlier.hasEarlier).toBe(false)
    expect([...earlier.records, ...latest.records]).toEqual(records)
  })

  it("pages consecutive thread tasks from the latest owning Turn", () => {
    const records = [
      turnStart(1, "input_early"),
      turnContext(2, "input_early"),
      threadInput(3, "input_early"),
      record(4, {
        type: "token_count",
        turnId: "input_early",
        activeContextTokens: 12,
      }),
      record(5, {
        type: "turn_completed",
        turnId: "input_early",
        outcome: "completed",
      }),
      turnStart(6, "input_latest"),
      turnContext(7, "input_latest"),
      threadInput(8, "input_latest"),
      threadInput(9, "message_steered", "input_latest"),
    ]

    const latest = selectDisplayWindow(records)
    expect(latest.records.map((entry) => entry.seq)).toEqual([6, 7, 8, 9])
    expect(latest.lookbehind.map((entry) => entry.seq)).toEqual([2, 4, 5])
    expect(latest.hasEarlier).toBe(true)
    const earlier = selectDisplayWindow(records, 6)
    expect(earlier.records.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5])
    expect(earlier.hasEarlier).toBe(false)
    expect([...earlier.records, ...latest.records]).toEqual(records)
  })

  it("keeps steered thread messages with their initial task without Turn state", () => {
    const records = [
      threadInput(1, "input_initial"),
      threadInput(2, "message_steered", "input_initial"),
      threadInput(3, "message_followup", "input_initial"),
    ]

    const window = selectDisplayWindow(records)
    expect(window.records).toEqual(records)
    expect(window.hasEarlier).toBe(false)
  })

  const hostContent = createUserInput("Host authored input.")
  const provenance = {
    sourceThreadId: "thread_sender",
    sourceRequestId: "request_sender",
  }
  const hostSubmission = {
    source: "agent" as const,
    content: hostContent,
    provenance,
  }
  const hiddenInputs: ReadonlyArray<
    Pick<ResponseItemEnvelope, "item" | "submissionMetadata">
  > = [
    {
      item: {
        role: "developer",
        content: [{ type: "text", text: "Instructions" }],
      },
      submissionMetadata: hostSubmission,
    },
    {
      item: {
        role: "developer",
        content: [{ type: "text", text: "Continue the goal." }],
        context: { type: "goal", goalId: "goal_current" },
      },
      submissionMetadata: hostSubmission,
    },
    {
      item: {
        role: "developer",
        content: [{ type: "text", text: "Runtime state." }],
        context: { type: "world_state", sectionId: "runtime", revision: "1" },
      },
      submissionMetadata: hostSubmission,
    },
    {
      item: inputContentToModelMessage(hostContent, undefined, provenance),
      submissionMetadata: { source: "agent", provenance },
    },
    {
      item: inputContentToModelMessage(hostContent, undefined, provenance),
      submissionMetadata: { source: "agent", content: hostContent },
    },
  ]

  it.each(
    hiddenInputs,
  )("keeps hidden or incomplete developer inputs from splitting a window: %j", ({
    item,
    submissionMetadata,
  }) => {
    const records = [
      userInput(1, "input_owner", "Owner task."),
      record(2, {
        type: "response_item",
        item: {
          id: "input_hidden",
          turnId: "turn_hidden",
          createdAt: "2026-11-11T00:00:00.000Z",
          item,
          ...(submissionMetadata === undefined ? {} : { submissionMetadata }),
        },
      }),
    ]

    const window = selectDisplayWindow(records)
    expect(window.records).toEqual(records)
    expect(window.hasEarlier).toBe(false)
  })

  it("keeps successful cache context across a later failed Turn", () => {
    const records = [
      turnContext(1, "input_cached"),
      userInput(2, "input_cached", "cached"),
      record(3, {
        type: "token_count",
        turnId: "input_cached",
        activeContextTokens: 12,
      }),
      record(4, {
        type: "turn_completed",
        turnId: "input_cached",
        outcome: "completed",
      }),
      turnContext(5, "input_failed"),
      userInput(6, "input_failed", "failed"),
      record(7, {
        type: "turn_completed",
        turnId: "input_failed",
        outcome: "failed",
      }),
      turnStart(8, "input_latest"),
      userInput(9, "input_latest", "current"),
    ]
    const latest = selectDisplayWindow(records)
    expect(latest.lookbehind.map((entry) => entry.seq)).toEqual([1, 3, 4, 5])
    expect(latest.records.map((entry) => entry.seq)).toEqual([8, 9])
  })
})
