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
      ttlDescription: "5 minutes after last use",
      expiresAt: "2026-09-20T10:05:00.000Z",
      status: "estimated",
    })
  })

  it.each([
    ["openai", "gpt-6-sol", "openai"],
    ["account_codex", "gpt-6.2-sol", "codex"],
    ["openrouter", "openai/gpt-6-sol", "openrouter"],
  ])("exposes %s (%s) minimum 30-minute lifetime without asserting a hard expiry", (provider, model, serviceId) => {
    expect(
      sessionCacheExpiry([
        context(1, "turn_one", provider, model, serviceId),
        completion(
          2,
          "turn_one",
          "2026-09-20T10:00:30.000Z",
          "completed",
          "2026-09-20T10:00:00.000Z",
        ),
      ]),
    ).toEqual({
      provider,
      lastTurnCompletedAt: "2026-09-20T10:00:30.000Z",
      lastRequestStartedAt: "2026-09-20T10:00:00.000Z",
      ttlDescription: "At least 30 minutes after last use",
      expiresAt: "2026-09-20T10:30:00.000Z",
      status: "minimum",
    })
  })

  it.each([
    [
      "openai",
      "gpt-5.5",
      "openai",
      "Estimated 5–10 minutes of inactivity",
    ],
    [
      "gemini",
      "gemini-3-pro",
      "gemini",
      "Estimated ~5 minutes (implicit cache)",
    ],
    ["qwen", "qwen3-coder", "qwen", "5 minutes after last use"],
    [
      "kimi-code",
      "kimi-k3",
      "kimi-code",
      "Estimated ~5 minutes after last use",
    ],
    [
      "grok",
      "grok-4.7",
      "xai",
      "Estimated ~5 minutes (may be evicted earlier)",
    ],
    [
      "openrouter",
      "anthropic/claude-sonnet-4.6",
      "openrouter",
      "5 minutes after last use",
    ],
  ])("estimates a 5-minute window for %s %s when request start is known", (provider, model, serviceId, ttlDescription) => {
    expect(
      sessionCacheExpiry([
        context(1, "turn_one", provider, model, serviceId),
        completion(
          2,
          "turn_one",
          "2026-09-20T10:00:30.000Z",
          "completed",
          "2026-09-20T10:00:00.000Z",
        ),
      ]),
    ).toEqual({
      provider,
      lastTurnCompletedAt: "2026-09-20T10:00:30.000Z",
      lastRequestStartedAt: "2026-09-20T10:00:00.000Z",
      ttlDescription,
      expiresAt: "2026-09-20T10:05:00.000Z",
      status: "estimated",
    })
  })

  it.each([
    ["deepseek", "deepseek-chat", "deepseek", "Typically retained for hours"],
    [
      "openrouter",
      "deepseek/deepseek-chat",
      "openrouter",
      "Typically retained for hours",
    ],
    ["ollama", "qwen3:32b", "ollama", "Cache lifetime unknown"],
    ["glm", "glm-5", "glm", "Cache lifetime unknown"],
  ])("reports %s %s without inventing an expiry timestamp", (provider, model, serviceId, ttlDescription) => {
    expect(
      sessionCacheExpiry([
        context(1, "turn_one", provider, model, serviceId),
        completion(
          2,
          "turn_one",
          "2026-09-20T10:00:30.000Z",
          "completed",
          "2026-09-20T10:00:00.000Z",
        ),
      ]),
    ).toEqual({
      provider,
      lastTurnCompletedAt: "2026-09-20T10:00:30.000Z",
      lastRequestStartedAt: "2026-09-20T10:00:00.000Z",
      ttlDescription,
      status: "unknown",
    })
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

  it.each([
    [
      "anthropic",
      "claude-sonnet-4-6",
      "anthropic",
      "5-minute cache; last provider request time unavailable",
    ],
    [
      "openai",
      "gpt-6-sol",
      "openai",
      "At least 30-minute retention; last provider request time unavailable",
    ],
    [
      "codex",
      "gpt-6.2-sol",
      "codex",
      "At least 30-minute retention; last provider request time unavailable",
    ],
  ])("leaves %s completion-only rollout expiry unknown", (provider, model, serviceId, ttlDescription) => {
    expect(
      sessionCacheExpiry([
        context(1, "turn_one", provider, model, serviceId),
        completion(2, "turn_one", "2026-09-20T10:07:30.000Z"),
      ]),
    ).toEqual({
      provider,
      lastTurnCompletedAt: "2026-09-20T10:07:30.000Z",
      ttlDescription,
      status: "unknown",
    })
  })
})
