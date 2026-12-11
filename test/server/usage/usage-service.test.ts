import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import type { RawThreadUsageRecords } from "../../../src/core/thread-usage.ts"
import { initializeExternalSessionTables } from "../../../src/server/external-session-schema.ts"
import { createSqliteProjectStore } from "../../../src/server/sqlite-project-store.ts"
import { createUserConfigStore } from "../../../src/server/user-config.ts"
import { createUsageService } from "../../../src/server/usage/usage-service.ts"
import { fixtureHome, jsonl, writeFixture } from "./scanner-fixture.ts"

it("combines local and native activity across calendar boundaries, retaining distinct sessions and matched project roots", async () => {
  const home = await mkdtemp(join(tmpdir(), "usage-service-"))
  const db = new DatabaseSync(":memory:")
  const projectStore = createSqliteProjectStore(":memory:")
  const nested = join(home, "projects", "yakitori")
  const cwd = join(nested, "src")
  const config = createUserConfigStore({
    configPath: join(home, "config.toml"),
  })
  const today = "2026-03-02T04:00:00Z" // Monday noon in Shanghai.
  const model = "metered"
  const turn = {
    threadId: "native",
    originRolloutId: "original",
    sourceKind: "turn" as const,
    provider: "work",
    model,
    inputTokens: 1_000_000,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
  }
  const rows: RawThreadUsageRecords = {
    recentAccountIds: ["work"],
    unavailableThreads: 1,
    threads: [
      {
        threadId: "native",
        title: "Native",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: today,
        workingDirectory: cwd,
        projectId: "",
      },
    ],
    turns: [
      {
        ...turn,
        occurredAt: "2026-02-02T05:00:00Z",
        accountingId: "previous-month",
      },
      {
        ...turn,
        occurredAt: "2026-02-23T05:00:00Z",
        accountingId: "previous-week",
      },
      {
        ...turn,
        occurredAt: "2026-02-25T05:00:00Z",
        accountingId: "previous-week-after-elapsed-span",
      },
      { ...turn, occurredAt: "2026-03-01T15:45:00Z", accountingId: "sunday" },
      { ...turn, occurredAt: "2026-03-01T16:15:00Z", accountingId: "monday" },
    ],
    messages: [
      {
        threadId: "native",
        originRolloutId: "original",
        messageId: "message",
        occurredAt: "2026-03-01T15:40:00Z",
      },
    ],
  }
  try {
    initializeExternalSessionTables(db)
    await projectStore.createProject({
      name: "Projects",
      roots: [join(home, "projects")],
    })
    await projectStore.createProject({
      name: "Yakitori repository",
      roots: [join(home, "another-worktree"), nested],
    })
    const logs = join(home, ".claude", "projects", "work")
    await mkdir(logs, { recursive: true })
    await writeFile(
      join(logs, "session.jsonl"),
      JSON.stringify({
        sessionId: "shared",
        type: "assistant",
        timestamp: "2026-03-01T16:20:00Z",
        cwd,
        message: {
          id: "response",
          model: "private-model",
          usage: { input_tokens: 100, output_tokens: 10 },
        },
      }),
    )
    db.prepare(
      "INSERT INTO external_sessions(id,engine_id,data) VALUES(?,?,?)",
    ).run(
      "local-binding",
      "shell",
      JSON.stringify({
        binding: { engineSessionId: "shared", cwd },
        createdAt: Date.parse(today),
        updatedAt: Date.parse(today),
      }),
    )
    db.prepare(
      "INSERT INTO external_events(session_id,seq,data) VALUES(?,?,?)",
    ).run(
      "local-binding",
      1,
      JSON.stringify({
        createdAt: Date.parse("2026-03-01T16:20:00Z"),
        event: {
          type: "input.submitted",
          requestId: "from-yakitori",
          turnId: "turn",
        },
      }),
    )
    const service = createUsageService({
      database: db,
      store: { readRawUsageRecords: async () => rows },
      sidebar: {
        read: async () => ({
          sections: [],
          entries: { native: { title: "Renamed in Yakitori" } },
        }),
      },
      projects: projectStore,
      config,
      providers: {
        read: async () => ({
          providers: [
            {
              id: "work",
              credential: "optional",
              configuration: {
                name: "Work",
                wireApi: "openai_responses",
                baseURL: "https://example.com",
                models: [
                  {
                    id: model,
                    pricing: { inputPerMillion: 2, outputPerMillion: 0 },
                  },
                ],
              },
            },
          ],
          presets: [],
          subscriptions: [],
        }),
      },
      rootDir: home,
      homeDir: home,
      now: () => Date.parse(today),
    })
    const params = { timeZone: "Asia/Shanghai", range: 7 } as const
    const usage = await service.read(params)
    expect(usage.totalsBySource).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: "yakitori",
          sessions: 1,
          turns: 3,
          messages: 1,
          estimatedCostUsd: 6,
        }),
        expect.objectContaining({
          source: "claude-code",
          sessions: 1,
          inputTokens: 100,
          pricedTokens: 0,
        }),
      ]),
    )
    expect(usage.sources.some((source) => source.id === "acp:shell")).toBe(
      false,
    )
    expect(usage.pricing.unknownModels).toEqual(["private-model"])
    expect(usage.recentAccountIds).toEqual(["work"])
    expect(usage.unavailableThreads).toBe(1)
    expect(usage.projects.map(({ name }) => name)).toEqual([
      "Yakitori repository",
      "Yakitori repository",
    ])
    expect(usage.projects.every((row) => row.path === nested)).toBe(true)
    expect(usage.costWindowsBySource.yakitori).toMatchObject({
      todayUsd: 2,
      thisWeekUsd: 2,
      previousWeekUsd: 2,
      thisMonthUsd: 4,
      previousMonthUsd: 2,
      allTimeUsd: 10,
      projectedMonthUsd: 62,
    })
    expect(usage.costWindowsBySource.all?.unpricedWindows).toEqual(
      expect.arrayContaining(["today", "thisMonth", "allTime"]),
    )
    expect(usage.costWindowsBySource.all?.projectedMonthUsd).toBe(62)
    expect(
      usage.costWindowsBySource["claude-code"]?.projectedMonthUsd,
    ).toBeUndefined()
    const selected = await service.read({ ...params, date: "2026-03-02" })
    expect(
      selected.hourlyBySource.find((row) => row.source === "yakitori"),
    ).toMatchObject({ hour: 0, turns: 1, messages: 0 })
    expect(
      selected.topSessions.find((row) => row.sessionId === "native"),
    ).toMatchObject({
      totalTokens: 1_000_000,
      title: "Renamed in Yakitori",
      updatedAt: "2026-03-01T16:15:00.000Z",
    })
    expect(selected.costWindowsBySource).toEqual(usage.costWindowsBySource)
    expect(selected.dailyBySource).toEqual(usage.dailyBySource)
    const utc = await service.read({
      ...params,
      date: "2026-03-02",
      timeZone: "UTC",
    })
    expect(utc.totalsBySource).toHaveLength(0)

    await config.writeValue({
      keyPath: ["usage", "disabled_sources"],
      value: ["claude-code", "yakitori"],
    })
    const disabled = await service.read(params)
    expect(disabled.totalsBySource).toMatchObject([
      { source: "acp:shell", sessions: 1, messages: 1 },
    ])
    await config.writeValue({
      keyPath: ["usage", "disabled_sources"],
      value: ["yakitori"],
    })
    const restored = await service.read(params)
    expect(restored.totalsBySource).toMatchObject([
      { source: "claude-code", sessions: 1 },
    ])
    expect(
      (await service.read({ ...params, nativeOnly: true })).totalsBySource,
    ).toMatchObject([{ source: "yakitori", sessions: 1 }])
  } finally {
    db.close()
    projectStore.close()
    await rm(home, { recursive: true, force: true })
  }
})

function externalOnlyService(
  homeDir: string,
  database: DatabaseSync,
  projects: ReturnType<typeof createSqliteProjectStore>,
  options: Pick<
    Parameters<typeof createUsageService>[0],
    "now" | "fetchFn"
  > = {},
) {
  return createUsageService({
    database,
    projects,
    config: createUserConfigStore({ configPath: join(homeDir, "config.toml") }),
    store: {
      readRawUsageRecords: async () => ({
        threads: [],
        turns: [],
        messages: [],
        recentAccountIds: [],
      }),
    },
    providers: {
      read: async () => ({ providers: [], presets: [], subscriptions: [] }),
    },
    sidebar: { read: async () => ({ sections: [], entries: {} }) },
    rootDir: homeDir,
    homeDir,
    ...options,
  })
}

it("reprices cached external activity and splits a UTC hour at local midnight", async () => {
  const home = await fixtureHome()
  const db = new DatabaseSync(":memory:")
  const projects = createSqliteProjectStore(":memory:")
  try {
    const rows = [
      { time: "18:25", input: 1_000_000, cached: 0 },
      { time: "18:35", input: 250_000, cached: 0 },
      { time: "18:38", input: 250_000, cached: 0 },
      { time: "18:41", input: 0, cached: 100 },
    ]
    await writeFixture(
      home,
      ".claude/projects/work/session.jsonl",
      jsonl(
        ...rows.map(({ time, input, cached }) => ({
          sessionId: "shared",
          type: "assistant",
          timestamp: `2026-12-09T${time}:00Z`,
          message: {
            id: time,
            model: "fixture-model",
            usage: { input_tokens: input, cache_read_input_tokens: cached },
          },
        })),
      ),
    )
    const service = externalOnlyService(home, db, projects, {
      now: () => Date.parse("2026-12-11T12:00:00Z"),
      fetchFn: async () =>
        Response.json({
          "fixture-model": {
            input_cost_per_token: 0.000002,
            output_cost_per_token: 0,
          },
        }),
    })
    const utc = { timeZone: "UTC", date: "2026-12-09" }
    expect((await service.read(utc)).totalsBySource).toMatchObject([
      { pricedTokens: 0, turns: 4 },
    ])
    await service.refreshPricing()
    const refreshed = await service.read(utc)
    expect(refreshed.totalsBySource).toMatchObject([
      { sessions: 1, estimatedCostUsd: 3, pricedTokens: 1_500_000, turns: 4 },
    ])
    expect(refreshed.pricing.unknownModels).toEqual(["fixture-model"])
    const local = await service.read({
      timeZone: "Asia/Kolkata",
      date: "2026-12-10",
    })
    expect(local.hourlyBySource).toMatchObject([
      { hour: 0, estimatedCostUsd: 1, inputTokens: 500_100, turns: 3 },
    ])
    expect(local.topSessions).toMatchObject([
      { sessionId: "shared", updatedAt: "2026-12-09T18:41:00.000Z" },
    ])
  } finally {
    db.close()
    projects.close()
  }
})

it("retries an ordinary read immediately after a shared scan rejects", async () => {
  const home = await fixtureHome()
  using db = new DatabaseSync(":memory:")
  const projects = createSqliteProjectStore(":memory:")
  try {
    await writeFixture(
      home,
      ".claude/projects/work/session.jsonl",
      jsonl({
        sessionId: "retry",
        type: "assistant",
        timestamp: "2026-04-01T00:00:00Z",
        message: {
          id: "response",
          model: "fixture",
          usage: { output_tokens: 17 },
        },
      }),
    )
    const service = externalOnlyService(home, db, projects)
    db.exec(`CREATE TRIGGER reject_import BEFORE INSERT ON external_usage_turns
      BEGIN SELECT RAISE(ABORT,'temporary write failure'); END;`)
    const params = { range: "all", timeZone: "UTC" } as const
    await Promise.all(
      [1, 2].map(() =>
        expect(service.read(params)).rejects.toThrow("temporary write failure"),
      ),
    )
    db.exec("DROP TRIGGER reject_import")
    const recovered = await service.read(params)
    expect(recovered.topSessions).toMatchObject([
      { sessionId: "retry", outputTokens: 17, turns: 1 },
    ])
  } finally {
    projects.close()
  }
})
