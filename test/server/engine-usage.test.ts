import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { ApiReadSubscriptionResponse } from "../../src/protocol/application.ts"
import { AcpRpcError } from "../../src/server/engines/acp/stdio.ts"
import type { EngineAdapter } from "../../src/server/engines/engine.ts"
import {
  parseAntigravityUsage,
  parseCodexAppServerRateLimits,
  readEngineUsage,
} from "../../src/server/engines/usage.ts"
import { UsageSnapshotCache } from "../../src/server/usage-cache.ts"

const tempDirs: string[] = []

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), "yakitori-engine-usage-"))
  tempDirs.push(dir)
  return dir
}

async function writeExecutable(dir: string, name: string, source: string) {
  const path = join(dir, name)
  await writeFile(path, `#!/usr/bin/env node\n${source}\n`, "utf8")
  await chmod(path, 0o755)
  return path
}

function isolatedEnv(
  dir: string,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: dir,
    USERPROFILE: dir,
    CODEX_HOME: undefined,
    GROK_CREDENTIALS: undefined,
    ...extra,
  }
}

const forbidNetworkFetch: typeof fetch = () => {
  throw new Error("Unexpected network fetch during isolated test")
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  )
})

describe("parseAntigravityUsage", () => {
  it("maps grouped buckets, clamps remaining fractions, skips non-fraction buckets, and ignores empty resets", () => {
    const stdout = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.953,
                  reset_time: "2026-12-18T04:58:37Z",
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.964,
                  reset_time: "2026-12-13T18:40:42Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.938,
                  reset_time: "2026-12-20T08:39:54Z",
                },
                {
                  id: "3p-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 1,
                },
                {
                  id: "count-only",
                  name: "Requests",
                  remaining_amount: 50,
                  reset_time: "1970-01-01T00:00:00Z",
                },
              ],
            },
          ],
        },
      },
    })

    const buckets = parseAntigravityUsage(stdout)
    expect(buckets).toEqual([
      {
        name: "Gemini Models · Weekly",
        usedPercent: 4.7,
        window: "Weekly",
        group: "Gemini Models",
        resetsAt: Date.parse("2026-12-18T04:58:37Z"),
      },
      {
        name: "Gemini Models · 5-hour",
        usedPercent: 3.6,
        window: "5-hour",
        group: "Gemini Models",
        resetsAt: Date.parse("2026-12-13T18:40:42Z"),
      },
      {
        name: "Claude and GPT models · Weekly",
        usedPercent: 6.2,
        window: "Weekly",
        group: "Claude and GPT models",
        resetsAt: Date.parse("2026-12-20T08:39:54Z"),
      },
      {
        name: "Claude and GPT models · 5-hour",
        usedPercent: 0,
        window: "5-hour",
        group: "Claude and GPT models",
      },
    ])
  })

  it("avoids IEEE-754 double-subtraction rounding bias at .xx5 remaining fractions", () => {
    const stdout = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { window: "5h", remaining_fraction: 0.285 },
                { window: "weekly", remaining_fraction: 0.565 },
                { name: "Extra", remaining_fraction: 0.575 },
              ],
            },
          ],
        },
      },
    })
    const buckets = parseAntigravityUsage(stdout) ?? []
    expect(
      buckets.map((bucket) =>
        Math.round(Math.min(100, Math.max(0, 100 - bucket.usedPercent))),
      ),
    ).toEqual([29, 57, 58])
  })
})

describe("parseCodexAppServerRateLimits", () => {
  it("extracts primary, secondary, individual, and grouped additional limits", () => {
    const parsed = parseCodexAppServerRateLimits({
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          planType: "prolite",
          primary: {
            usedPercent: 8,
            windowDurationMins: 10_080,
            resetsAt: 1_797_735_819,
          },
          secondary: {
            usedPercent: 15,
            windowDurationMins: 300,
            resetsAt: 1_797_135_819,
          },
          individualLimit: {
            remainingPercent: 60,
            resetsAt: 1_799_000_000,
          },
        },
        review: {
          limitId: "review",
          limitName: "Review",
          primary: {
            usedPercent: 95,
            windowDurationMins: 60,
          },
        },
      },
    })

    expect(parsed).toEqual({
      plan: "prolite",
      buckets: [
        {
          name: "Codex · Weekly limit",
          usedPercent: 8,
          window: "Weekly",
          resetsAt: 1_797_735_819_000,
        },
        {
          name: "Codex · 5-hour limit",
          usedPercent: 15,
          window: "5-hour",
          resetsAt: 1_797_135_819_000,
        },
        {
          name: "Codex · Monthly credit limit",
          usedPercent: 40,
          window: "Monthly",
          resetsAt: 1_799_000_000_000,
        },
        {
          name: "Review · 1-hour limit",
          usedPercent: 95,
          window: "1-hour",
          group: "Review",
        },
      ],
    })
  })
})

describe("readEngineUsage", () => {
  it("invokes agy with strictly ['usage', '--json'] and maps success, login, and unsupported outputs", async () => {
    const dir = await makeTempDir()
    const agy = await writeExecutable(
      dir,
      "agy",
      `
      if (process.argv.slice(2).join(" ") !== "usage --json") {
        console.error("unexpected args: " + process.argv.slice(2).join(" "));
        process.exit(2);
      }
      if (process.env.TEST_MODE === "login") {
        console.error("Please sign in to check usage.");
        process.exit(1);
      }
      if (process.env.TEST_MODE === "old") {
        console.error('unexpected argument "usage"');
        process.exit(1);
      }
      console.log(JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.95 }]
              }
            ]
          }
        }
      }));
      `,
    )

    const ok = await readEngineUsage({
      engineId: "antigravity",
      settings: {
        label: "Antigravity",
        command: agy,
        args: ["acp", "--sandbox"],
      },
      cwd: dir,
      resolveEnvironment: async () => isolatedEnv(dir),
      fetchFn: forbidNetworkFetch,
    })
    expect(ok.subscription).toMatchObject({
      provider: "antigravity",
      engineId: "antigravity",
      source: "engine",
      displayName: "Antigravity",
      availability: "available",
      usage: {
        status: "available",
        buckets: [
          {
            name: "Gemini Models · Weekly",
            window: "Weekly",
            group: "Gemini Models",
            usedPercent: expect.closeTo(5, 5),
          },
        ],
      },
    })

    const login = await readEngineUsage({
      engineId: "antigravity",
      settings: { label: "Antigravity", command: agy, args: ["acp"] },
      cwd: dir,
      resolveEnvironment: async () => isolatedEnv(dir, { TEST_MODE: "login" }),
      fetchFn: forbidNetworkFetch,
    })
    expect(login.subscription.availability).toBe("requires_login")

    const old = await readEngineUsage({
      engineId: "antigravity",
      settings: { label: "Antigravity", command: agy, args: ["acp"] },
      cwd: dir,
      resolveEnvironment: async () => isolatedEnv(dir, { TEST_MODE: "old" }),
      fetchFn: forbidNetworkFetch,
    })
    expect(old.subscription.usage).toEqual({
      status: "unavailable",
      reason: "not_supported",
    })
  })

  it("prefers live x.ai/billing extension for Grok ACP without resolving shell env, and uses isolated HOME on HTTP fallback", async () => {
    const dir = await makeTempDir()
    const requestExtension = vi.fn().mockResolvedValue({
      subscription_tier: "SuperGrok Heavy",
      config: {
        creditUsagePercent: 18,
        currentPeriod: {
          type: "USAGE_PERIOD_TYPE_WEEKLY",
          end: "2026-12-20T00:00:00Z",
        },
      },
    })
    const adapter = {
      id: "grok",
      requestExtension,
    } as unknown as EngineAdapter
    const resolveEnvSpy = vi.fn(async () => isolatedEnv(dir))

    const live = await readEngineUsage({
      engineId: "grok",
      settings: { label: "Grok", command: "grok", args: ["agent", "stdio"] },
      adapter,
      cwd: dir,
      resolveEnvironment: resolveEnvSpy,
      fetchFn: forbidNetworkFetch,
    })
    expect(requestExtension).toHaveBeenCalledWith("x.ai/billing", {})
    expect(resolveEnvSpy).not.toHaveBeenCalled()
    expect(live.subscription).toMatchObject({
      source: "engine",
      plan: "SuperGrok Heavy",
      availability: "available",
      usage: {
        status: "available",
        buckets: [
          {
            name: "Grok · Weekly limit",
            window: "Weekly",
            usedPercent: 18,
            resetsAt: Date.parse("2026-12-20T00:00:00Z"),
          },
        ],
      },
    })

    const authErrAdapter = {
      id: "grok",
      requestExtension: vi
        .fn()
        .mockRejectedValue(new AcpRpcError(-32000, "Authentication required")),
    } as unknown as EngineAdapter
    const needsLogin = await readEngineUsage({
      engineId: "grok",
      settings: { label: "Grok", command: "grok", args: ["agent", "stdio"] },
      adapter: authErrAdapter,
      cwd: dir,
      resolveEnvironment: async () => isolatedEnv(dir),
      fetchFn: forbidNetworkFetch,
    })
    expect(needsLogin.subscription.availability).toBe("requires_login")

    // With isolated HOME and no credentials file, fallback must NOT read host ~/.grok/auth.json.
    const missingInHome = await readEngineUsage({
      engineId: "grok",
      settings: { label: "Grok", command: "grok", args: ["agent", "stdio"] },
      cwd: dir,
      resolveEnvironment: async () => isolatedEnv(dir),
      fetchFn: forbidNetworkFetch,
    })
    expect(missingInHome.subscription.availability).toBe("requires_login")

    // With credentials inside the engine's isolated HOME/.grok/auth.json, fallback reads them.
    await mkdir(join(dir, ".grok"), { recursive: true })
    await writeFile(
      join(dir, ".grok", "auth.json"),
      JSON.stringify({
        "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828": {
          key: "test-token",
          user_id: "user-1",
          expires_at: "2099-01-01T00:00:00Z",
        },
      }),
    )
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          subscriptionTier: "SuperGrok",
          config: {
            creditUsagePercent: 31,
            currentPeriod: { type: "USAGE_PERIOD_TYPE_MONTHLY" },
          },
        }),
        { status: 200 },
      ),
    )
    const fallback = await readEngineUsage({
      engineId: "grok",
      settings: { label: "Grok", command: "grok", args: ["agent", "stdio"] },
      cwd: dir,
      resolveEnvironment: async () => isolatedEnv(dir),
      fetchFn,
    })
    expect(fallback.subscription).toMatchObject({
      plan: "SuperGrok",
      usage: {
        status: "available",
        buckets: [
          { name: "Grok · Monthly limit", window: "Monthly", usedPercent: 31 },
        ],
      },
    })

    // HTTP 401 maps to requires_login rather than temporarily_unavailable.
    const unauthorized = await readEngineUsage({
      engineId: "grok",
      settings: { label: "Grok", command: "grok", args: ["agent", "stdio"] },
      cwd: dir,
      resolveEnvironment: async () => isolatedEnv(dir),
      fetchFn: vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response("unauthorized", { status: 401 })),
    })
    expect(unauthorized.subscription.availability).toBe("requires_login")
  })

  it("reads Codex app-server rateLimits and falls back to isolated HOME/CODEX_HOME wham/usage when unavailable", async () => {
    const dir = await makeTempDir()
    const codex = await writeExecutable(
      dir,
      "codex",
      `
      if (process.argv[2] !== "app-server") process.exit(2);
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.id === 1) {
          console.log(JSON.stringify({ id: 1, result: { userAgent: "codex-test" } }));
        } else if (msg.id === 2 && msg.method === "account/rateLimits/read") {
          console.log(JSON.stringify({
            id: 2,
            result: {
              rateLimits: {
                limitId: "codex",
                planType: "prolite",
                primary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: 1797735819 },
                secondary: null
              }
            }
          }));
        }
      });
      `,
    )
    const viaAppServer = await readEngineUsage({
      engineId: "codex",
      settings: { label: "Codex", command: codex, args: [] },
      cwd: dir,
      resolveEnvironment: async () => isolatedEnv(dir),
      fetchFn: forbidNetworkFetch,
    })
    expect(viaAppServer.subscription).toMatchObject({
      source: "engine",
      plan: "prolite",
      usage: {
        status: "available",
        buckets: [
          {
            name: "Codex · Weekly limit",
            window: "Weekly",
            usedPercent: 7,
            resetsAt: 1_797_735_819_000,
          },
        ],
      },
    })

    // Isolated HOME with no .codex/auth.json and empty PATH (no codex binary) -> requires_login, never reads host ~/.codex.
    const emptyBin = join(dir, "empty-bin")
    await mkdir(emptyBin, { recursive: true })
    const missingAuth = await readEngineUsage({
      engineId: "codex",
      settings: {
        label: "Codex",
        command: join(emptyBin, "codex-acp"),
        args: [],
      },
      cwd: dir,
      resolveEnvironment: async () => isolatedEnv(dir, { PATH: emptyBin }),
      fetchFn: forbidNetworkFetch,
    })
    expect(missingAuth.subscription.availability).toBe("requires_login")

    // With isolated HOME/.codex/auth.json -> HTTP fallback succeeds.
    await mkdir(join(dir, ".codex"), { recursive: true })
    await writeFile(
      join(dir, ".codex", "auth.json"),
      JSON.stringify({
        tokens: {
          access_token: "test-access",
          refresh_token: "test-refresh",
          account_id: "acct-1",
        },
        last_refresh: new Date().toISOString(),
      }),
    )
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          plan_type: "plus",
          rate_limit: {
            primary_window: {
              used_percent: 22,
              limit_window_seconds: 18_000,
              reset_at: 1_797_735_819,
            },
          },
        }),
        { status: 200 },
      ),
    )
    const fallback = await readEngineUsage({
      engineId: "codex",
      settings: {
        label: "Codex",
        command: join(emptyBin, "codex-acp"),
        args: [],
      },
      cwd: dir,
      resolveEnvironment: async () => isolatedEnv(dir, { PATH: emptyBin }),
      fetchFn,
    })
    expect(fallback.subscription).toMatchObject({
      plan: "plus",
      usage: {
        status: "available",
        buckets: [
          {
            name: "Codex · 5-hour limit",
            window: "5-hour",
            usedPercent: 22,
            resetsAt: 1_797_735_819_000,
          },
        ],
      },
    })
  })
})

describe("UsageSnapshotCache", () => {
  it("deduplicates concurrent reads, honors 30s TTL, and bypasses cache on refresh", async () => {
    let now = 1_000
    const cache = new UsageSnapshotCache({
      ttlMs: 30_000,
      errorTtlMs: 10_000,
      now: () => now,
    })
    const makeResponse = (percent: number): ApiReadSubscriptionResponse => ({
      fetchedAt: now,
      subscription: {
        provider: "antigravity",
        displayName: "Antigravity",
        availability: "available",
        usage: {
          status: "available",
          buckets: [{ name: "Weekly", usedPercent: percent, window: "Weekly" }],
        },
      },
    })

    let calls = 0
    const loader = vi.fn(async () => {
      calls += 1
      await Promise.resolve()
      return makeResponse(calls * 10)
    })

    const [a, b] = await Promise.all([
      cache.get("antigravity", loader),
      cache.get("antigravity", loader),
    ])
    expect(loader).toHaveBeenCalledTimes(1)
    expect(a).toBe(b)

    now += 20_000
    const cached = await cache.get("antigravity", loader)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(cached).toBe(a)

    const refreshed = await cache.get("antigravity", loader, true)
    expect(loader).toHaveBeenCalledTimes(2)
    expect(refreshed.subscription.usage).toEqual({
      status: "available",
      buckets: [{ name: "Weekly", usedPercent: 20, window: "Weekly" }],
    })

    now += 31_000
    await cache.get("antigravity", loader)
    expect(loader).toHaveBeenCalledTimes(3)
  })

  it("cleans up on loader rejection without emitting unhandledRejection and allows retry", async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on("unhandledRejection", onUnhandled)
    try {
      const cache = new UsageSnapshotCache()
      await expect(
        cache.get("work", async () => {
          throw new Error("boom")
        }),
      ).rejects.toThrow("boom")
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(unhandled).toEqual([])

      const recovered = await cache.get("work", async () => ({
        fetchedAt: Date.now(),
        subscription: {
          provider: "work",
          displayName: "Work",
          availability: "available",
          usage: { status: "available", buckets: [] },
        },
      }))
      expect(recovered.subscription.provider).toBe("work")
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })

  it("isolates in-flight reads on single-key and global invalidate so stale snapshots never overwrite cache", async () => {
    const cache = new UsageSnapshotCache({ ttlMs: 30_000 })
    const makeResponse = (percent: number): ApiReadSubscriptionResponse => ({
      fetchedAt: Date.now(),
      subscription: {
        provider: "grok",
        displayName: "Grok",
        availability: "available",
        usage: {
          status: "available",
          buckets: [{ name: "Weekly", usedPercent: percent, window: "Weekly" }],
        },
      },
    })

    const first = Promise.withResolvers<ApiReadSubscriptionResponse>()
    const firstRead = cache.get("grok", () => first.promise)
    cache.invalidate("grok")

    const second = Promise.withResolvers<ApiReadSubscriptionResponse>()
    const secondRead = cache.get("grok", () => second.promise)
    expect(secondRead).not.toBe(firstRead)

    second.resolve(makeResponse(12))
    await secondRead
    // Stale first read completes after second read and must not clobber cache.
    first.resolve(makeResponse(99))
    await firstRead

    const afterSingle = await cache.get("grok", async () => makeResponse(50))
    expect(afterSingle.subscription.usage).toEqual({
      status: "available",
      buckets: [{ name: "Weekly", usedPercent: 12, window: "Weekly" }],
    })

    // Global invalidate also isolates an in-flight read.
    const third = Promise.withResolvers<ApiReadSubscriptionResponse>()
    const thirdRead = cache.get("grok", () => third.promise, true)
    cache.invalidate()
    third.resolve(makeResponse(88))
    await thirdRead

    const afterGlobal = await cache.get("grok", async () => makeResponse(5))
    expect(afterGlobal.subscription.usage).toEqual({
      status: "available",
      buckets: [{ name: "Weekly", usedPercent: 5, window: "Weekly" }],
    })
  })

  it("starts a fresh load when refresh supersedes an in-flight non-refresh read and prevents stale cache overwrite", async () => {
    const cache = new UsageSnapshotCache({ ttlMs: 30_000 })
    const makeResponse = (percent: number): ApiReadSubscriptionResponse => ({
      fetchedAt: Date.now(),
      subscription: {
        provider: "antigravity",
        displayName: "Antigravity",
        availability: "available",
        usage: {
          status: "available",
          buckets: [{ name: "5-hour", usedPercent: percent, window: "5-hour" }],
        },
      },
    })

    const initial = Promise.withResolvers<ApiReadSubscriptionResponse>()
    const refreshed = Promise.withResolvers<ApiReadSubscriptionResponse>()
    const initialLoader = vi.fn(() => initial.promise)
    const refreshLoader = vi.fn(() => refreshed.promise)

    const passiveRead = cache.get("antigravity", initialLoader, false)
    const forcedRead = cache.get("antigravity", refreshLoader, true)
    const concurrentForced = cache.get("antigravity", refreshLoader, true)
    expect(initialLoader).toHaveBeenCalledTimes(1)
    expect(refreshLoader).toHaveBeenCalledTimes(1)
    expect(concurrentForced).toBe(forcedRead)
    expect(forcedRead).not.toBe(passiveRead)

    refreshed.resolve(makeResponse(29))
    await forcedRead
    // The earlier non-refresh probe finishes later with pre-turn data (28% used)
    // and must not replace the fresher forced-refresh snapshot in cache.
    initial.resolve(makeResponse(28))
    await passiveRead

    const cached = await cache.get("antigravity", async () => makeResponse(99))
    expect(cached.subscription.usage).toEqual({
      status: "available",
      buckets: [{ name: "5-hour", usedPercent: 29, window: "5-hour" }],
    })
  })
})
