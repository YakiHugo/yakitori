import { describe, expect, it, vi } from "vitest"
import { LoginRequiredError } from "../../src/runtime/models/login-required.ts"
import { readCodexUsage } from "../../src/runtime/providers/codex-usage.ts"

describe("Codex subscription usage", () => {
  it("sends the active account identity without exposing credentials", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          plan_type: "plus",
          rate_limit: {
            primary_window: {
              used_percent: 25,
              limit_window_seconds: 18_000,
              reset_at: 2_000_000_000,
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    )

    await expect(
      readCodexUsage({
        fetchFn,
        resolveAccessToken: async () => ({
          accessToken: "secret-token",
          accountId: "account-1",
        }),
      }),
    ).resolves.toMatchObject({ plan: "plus" })

    expect(fetchFn).toHaveBeenCalledOnce()
    expect(fetchFn.mock.calls[0]?.[0]).toBe(
      "https://chatgpt.com/backend-api/wham/usage",
    )
    expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({
      headers: {
        Authorization: "Bearer secret-token",
        "ChatGPT-Account-Id": "account-1",
      },
    })
  })

  it("rejects non-success responses without including their body", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response("private backend detail", { status: 403 }),
      )

    await expect(
      readCodexUsage({
        fetchFn,
        resolveAccessToken: async () => ({
          accessToken: "secret-token",
          accountId: undefined,
        }),
      }),
    ).rejects.toThrow("Codex usage request failed with status 403.")
  })

  it("maps HTTP 401 responses to LoginRequiredError", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("unauthorized", { status: 401 }))

    await expect(
      readCodexUsage({
        fetchFn,
        resolveAccessToken: async () => ({
          accessToken: "expired-token",
          accountId: undefined,
        }),
      }),
    ).rejects.toBeInstanceOf(LoginRequiredError)
  })

  it("clamps overage and drops reset timestamps outside the Date range", async () => {
    await expect(
      readCodexUsage({
        fetchFn: async () =>
          Response.json({
            rate_limit: {
              primary_window: {
                used_percent: 125,
                limit_window_seconds: 18_000,
                reset_at: 9_000_000_000_000,
              },
            },
          }),
        resolveAccessToken: async () => ({
          accessToken: "secret-token",
          accountId: undefined,
        }),
      }),
    ).resolves.toEqual({
      buckets: [
        {
          name: "Codex · 5-hour limit",
          window: "5-hour",
          usedPercent: 100,
        },
      ],
    })
  })
})
