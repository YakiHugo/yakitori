import { describe, expect, it } from "vitest"
import type { StoredRolloutItem } from "../../src/core/rollout.ts"
import { sessionCacheExpiry } from "../../src/core/session-cache-expiry.ts"

function context(
  seq: number,
  turnId: string,
  provider: string,
  model: string,
  serviceId = provider === "grok" ? "xai" : provider,
): StoredRolloutItem {
  return {
    threadId: "session_test",
    rolloutId: "rollout_test",
    seq,
    createdAt: "2026-09-20T10:00:00.000Z",
    item: {
      type: "turn_context",
      context: {
        turnId,
        selection: { provider, model },
        configuration: { serviceId } as never,
      },
    },
  }
}

function completion(
  seq: number,
  turnId: string,
  createdAt: string,
  outcome: "completed" | "failed" = "completed",
  lastRequestStartedAt?: string,
): StoredRolloutItem {
  return {
    threadId: "session_test",
    rolloutId: "rollout_test",
    seq,
    createdAt,
    item: {
      type: "turn_completed",
      turnId,
      outcome,
      ...(lastRequestStartedAt === undefined ? {} : { lastRequestStartedAt }),
    },
  }
}

describe("session cache expiry", () => {
  it("uses the last request start even when streaming delays completion and the model changes", () => {
    const lastTurnCompletedAt = "2026-09-20T10:07:30.000Z"
    const lastRequestStartedAt = "2026-09-20T10:00:00.000Z"
    expect(
      sessionCacheExpiry([
        context(
          1,
          "turn_one",
          "account_personal",
          "claude-sonnet-4-6",
          "anthropic",
        ),
        completion(
          2,
          "turn_one",
          lastTurnCompletedAt,
          "completed",
          lastRequestStartedAt,
        ),
        context(3, "turn_two", "grok", "grok-4.7"),
      ]),
    ).toEqual({
      provider: "account_personal",
      lastTurnCompletedAt,
      lastRequestStartedAt,
      ttlDescription: expect.any(String),
      expiresAt: "2026-09-20T10:05:00.000Z",
      status: "estimated",
    })
  })

  it.each([
    ["openai", "gpt-5.5", "estimated", "2026-09-20T10:05:00.000Z"],
    ["openai", "gpt-6-sol", "minimum", "2026-09-20T10:30:00.000Z"],
    ["codex", "gpt-6.2-sol", "minimum", "2026-09-20T10:30:00.000Z"],
    ["openrouter", "openai/gpt-6-sol", "minimum", "2026-09-20T10:30:00.000Z"],
    ["ollama", "qwen3:32b", "unknown", undefined],
  ] as const)("uses the retention policy of %s/%s for a custom connection", (service, model, status, expiry) => {
    const result = sessionCacheExpiry([
      context(1, "turn_one", "personal", model, service),
      completion(
        2,
        "turn_one",
        "2026-09-20T10:00:30.000Z",
        "completed",
        "2026-09-20T10:00:00.000Z",
      ),
    ])
    expect(result?.status).toBe(status)
    expect(result?.expiresAt).toBe(expiry)
  })

  it("does not infer an expiry from a failed or unfinished turn", () => {
    expect(
      sessionCacheExpiry([context(1, "turn_one", "anthropic", "claude")]),
    ).toBeUndefined()
    expect(
      sessionCacheExpiry([
        context(1, "turn_one", "anthropic", "claude"),
        completion(2, "turn_one", "2026-09-20T10:00:30.000Z", "failed"),
      ]),
    ).toBeUndefined()
  })

  it("does not use the completion time as a missing request start", () => {
    const result = sessionCacheExpiry([
      context(1, "turn_one", "openai", "gpt-6-sol"),
      completion(2, "turn_one", "2026-09-20T10:07:30.000Z"),
    ])
    expect(result?.status).toBe("unknown")
    expect(result?.expiresAt).toBeUndefined()
  })
})
