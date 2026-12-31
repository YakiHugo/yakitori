import { describe, expect, it } from "vitest"
import {
  createExecutionViewState,
  type ExecutionViewAction,
  projectExecutionView,
  reduceExecutionView,
} from "../../src/shared/execution-view.ts"
import {
  createEventEnvelope,
  type KernelEvent,
  type TurnOutcome,
} from "../../src/kernel/events.ts"
import type { LiveRuntimeWarning } from "../../src/runtime/live-events.ts"
import type { ApiSessionDetail } from "../../src/server/protocol.ts"

const session: ApiSessionDetail = {
  id: "session_retry",
  rolloutId: "rollout_retry",
  conversationId: "session_retry",
  seq: 1,
  createdAt: "2026-09-17T00:00:00.000Z",
  updatedAt: "2026-09-17T00:00:00.000Z",
  pendingInputs: [],
  pendingPermissions: [],
  counts: {
    inputs: 1,
    pendingInputs: 0,
    turns: 1,
    items: 0,
    permissions: 0,
    tools: 0,
  },
}
const live = {
  sessionId: session.id,
  turnId: "turn_1",
  createdAt: session.createdAt,
}
const warning: LiveRuntimeWarning = {
  ...live,
  type: "runtime.warning",
  code: "model.retry",
  message:
    "Model request failed (rate_limited); retrying attempt 2 of 4 in 1200 ms.",
  details: {
    attempt: 1,
    nextAttempt: 2,
    maxAttempts: 4,
    delayMs: 1200,
    kind: "rate_limited",
    stage: "response_headers",
    provider: "openai",
    wireApi: "responses",
    status: 429,
  },
}

function durable(event: KernelEvent, seq = 2): ExecutionViewAction {
  return {
    type: "durable",
    event: createEventEnvelope({
      sessionId: session.id,
      createdAt: session.createdAt,
      seq,
      event,
    }),
  }
}

function runningState() {
  return reduceExecutionView(
    createExecutionViewState(),
    durable(
      {
        type: "turn.started",
        data: { turnId: live.turnId, inputId: "input_1" },
      },
      1,
    ),
  )
}

function retryingState() {
  return reduceExecutionView(runningState(), {
    type: "transient",
    event: warning,
  })
}

describe("model retry execution state", () => {
  it("ignores warnings for an old turn and warnings arriving while idle", () => {
    const state = retryingState()
    expect(
      reduceExecutionView(state, {
        type: "transient",
        event: { ...warning, turnId: "turn_old" },
      }),
    ).toBe(state)
    const idle = createExecutionViewState()
    expect(
      reduceExecutionView(idle, { type: "transient", event: warning }),
    ).toBe(idle)
  })

  it.each([
    "agent_message",
    "reasoning",
  ] as const)("clears retry on resumed %s output and retains the output", (type) => {
    let state = reduceExecutionView(runningState(), {
      type: "transient",
      event: {
        ...live,
        type: "item.started",
        item: { type, itemId: "output_1" },
      },
    })
    state = reduceExecutionView(state, {
      type: "transient",
      event: warning,
    })
    state = reduceExecutionView(state, {
      type: "transient",
      event: {
        ...live,
        type: type === "agent_message" ? "assistant.delta" : "reasoning.delta",
        streamId: "stream_1",
        offset: 0,
        itemId: "output_1",
        delta: "Resumed output",
      },
    })
    expect(projectExecutionView(state).activeRetry).toBeUndefined()
    expect(projectExecutionView(state).activeActivity).toEqual({
      kind: type === "agent_message" ? "responding" : "reasoning",
    })
    expect(state.entries).toEqual([
      expect.objectContaining({ text: "Resumed output", status: "streaming" }),
    ])
  })

  it.each<TurnOutcome>([
    { status: "completed" },
    { status: "failed", error: { message: "Provider unavailable" } },
    { status: "cancelled" },
    { status: "interrupted" },
  ])("clears retry on live and durable $status completion", (outcome) => {
    for (const action of [
      {
        type: "transient",
        event: { ...live, type: "turn.finished", outcome },
      } satisfies ExecutionViewAction,
      durable({
        type: "turn.completed",
        data: { turnId: live.turnId, outcome },
      }),
    ]) {
      const state = reduceExecutionView(retryingState(), action)
      expect(state.activeRetry).toBeUndefined()
      expect(projectExecutionView(state).activeRetry).toBeUndefined()
      expect(state.activeTurnId).toBeUndefined()
      expect(
        reduceExecutionView(state, { type: "transient", event: warning }),
      ).toBe(state)
    }
  })

  it.each([
    "snapshot",
    "replay_completed",
  ] as const)("reconciles retry with the active turn at %s", (type) => {
    const before = retryingState()
    const unchanged = reduceExecutionView(before, {
      type,
      session: { ...session, activeTurnId: "turn_1" },
    })
    expect(projectExecutionView(unchanged).activeRetry).toEqual(
      before.activeRetry,
    )
    for (const recovered of [session, { ...session, activeTurnId: "turn_2" }]) {
      const state = reduceExecutionView(before, { type, session: recovered })
      expect(state.activeRetry).toBeUndefined()
      expect(projectExecutionView(state).activeRetry).toBeUndefined()
    }
  })

  it("preserves newer live retry when an older idle replay completes", () => {
    const state = retryingState()
    const next = reduceExecutionView(state, {
      type: "replay_completed",
      session: { ...session, seq: 0 },
    })
    expect(next.activeTurnId).toBe("turn_1")
    expect(projectExecutionView(next).activeRetry).toEqual(state.activeRetry)
  })
})
