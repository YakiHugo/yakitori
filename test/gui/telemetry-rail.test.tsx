// @vitest-environment happy-dom
import { act, cleanup, render, screen, within } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, expect, it } from "vitest"
import { TelemetryRail } from "../../src/gui/components/telemetry-rail.tsx"
import { reduceExecutionView } from "../../src/gui/execution-view.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import { createEventEnvelope } from "../../src/kernel/events.ts"

afterEach(() => {
  cleanup()
  useSessionStore.setState(createInitialSessionState())
})

it("restores completed-turn usage and timing metrics", async () => {
  const user = userEvent.setup()
  useSessionStore.setState(createInitialSessionState())
  useSessionStore.setState((state) => ({
    execution: reduceExecutionView(state.execution, {
      type: "durable",
      event: createEventEnvelope({
        sessionId: "session-metrics",
        seq: 1,
        event: {
          type: "turn.completed",
          data: {
            turnId: "turn-1",
            outcome: { status: "completed" },
            usage: {
              inputTokens: 1_000,
              outputTokens: 200,
              cacheReadInputTokens: 750,
              cacheWriteInputTokens: 100,
            },
            metrics: {
              modelCalls: 2,
              toolCalls: 1,
              modelDurationMs: 4_000,
              toolDurationMs: 500,
              averageTimeToFirstTokenMs: 250,
            },
          },
        },
      }),
    }),
  }))
  render(<TelemetryRail />)
  const summary = screen.getByText("Avg TTFT").closest("summary")
  expect(summary?.textContent).toContain("Avg TTFT 250ms")
  expect(summary?.textContent).toContain("Tokens 1.2K")
  expect(summary?.textContent).toContain("Cache hit 75.0%")
  expect(summary?.textContent).toContain("TPS 50.0")
  await user.click(screen.getByText("Tokens"))
  const details = screen.getByRole("region", { name: "Session metrics" })
  expect(within(details).getByText("1,000")).toBeDefined()
  expect(within(details).getByText("200")).toBeDefined()
  expect(within(details).getByText("750")).toBeDefined()
  expect(within(details).getByText("100")).toBeDefined()
})

it("shows unavailable timing without reusing measurements from a previous turn", () => {
  useSessionStore.setState(createInitialSessionState())
  render(<TelemetryRail />)
  const summary = screen.getByText("Avg TTFT").closest("summary")
  expect(summary?.textContent).toContain("Avg TTFT —")
  expect(summary?.textContent).toContain("Cache hit —")
  expect(summary?.textContent).toContain("TPS —")
  act(() =>
    useSessionStore.setState((state) => ({
      execution: reduceExecutionView(
        {
          ...state.execution,
          lastTurnUsage: { inputTokens: 10, outputTokens: 20 },
          lastTurnMetrics: {
            modelCalls: 1,
            toolCalls: 0,
            modelDurationMs: 1_000,
            toolDurationMs: 0,
          },
        },
        {
          type: "durable",
          event: createEventEnvelope({
            sessionId: "session-metrics",
            seq: 1,
            event: {
              type: "turn.completed",
              data: {
                turnId: "turn-2",
                outcome: { status: "completed" },
                usage: { inputTokens: 100, outputTokens: 100 },
              },
            },
          }),
        },
      ),
    })),
  )
  expect(summary?.textContent).toContain("TPS —")
})
