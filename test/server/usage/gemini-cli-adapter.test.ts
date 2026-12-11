import { writeFile } from "node:fs/promises"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import { ExternalUsageCache } from "../../../src/server/usage/external-usage-cache.ts"
import { fixtureHome, writeFixture } from "./scanner-fixture.ts"

it("includes thoughts and both cached-input conventions and isolates partial files from valid sessions", async () => {
  using db = new DatabaseSync(":memory:")
  const homeDir = await fixtureHome()
  const dir = ".gemini/tmp/project/chats"
  const contents = JSON.stringify({
    sessionId: "gemini",
    startTime: 50,
    lastUpdated: 400,
    messages: [
      {
        id: "q",
        type: "user",
        timestamp: 100,
        content: [{ text: "Gemini question" }],
      },
      {
        id: "a",
        type: "gemini",
        timestamp: 200,
        model: "gemini-pro",
        tokens: { input: 20, cached: 6, output: 8, thoughts: 3 },
      },
      {
        id: "b",
        type: "gemini",
        timestamp: 300,
        model: "gemini-flash",
        tokens: { input: 2, cached: 6, output: 4, thoughts: 5 },
      },
    ],
  })
  const path = await writeFixture(homeDir, `${dir}/session-1.json`, contents)
  await writeFixture(homeDir, `${dir}/session-2.json`, '{"private prompt":')
  await writeFixture(homeDir, `${dir}/config.json`, contents)
  const cache = new ExternalUsageCache(db, { homeDir })
  const { sessions, sources } = await cache.scan()
  expect(sessions).toMatchObject([
    {
      sessionId: "gemini",
      title: "Gemini question",
      startedAt: 50,
      updatedAt: 400,
      events: [
        { at: 100, messages: 1, turns: 0 },
        {
          at: 200,
          model: "gemini-pro",
          inputTokens: 20,
          cacheReadInputTokens: 6,
          outputTokens: 11,
        },
        {
          at: 300,
          model: "gemini-flash",
          inputTokens: 8,
          cacheReadInputTokens: 6,
          outputTokens: 9,
        },
      ],
    },
  ])
  expect(sources.find((s) => s.id === "gemini-cli")).toMatchObject({
    status: "ready",
    warning: expect.stringContaining("session-2.json"),
    sessions: 1,
  })
  expect(sources.find((s) => s.id === "gemini-cli")?.warning).not.toContain(
    "private prompt",
  )
  await writeFile(path, "{")
  expect((await cache.scan()).sessions).toEqual(sessions)
})
