import { mkdir, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import { ExternalUsageCache } from "../../../src/server/usage/external-usage-cache.ts"
import { fixtureHome, jsonl, writeFixture } from "./scanner-fixture.ts"

it("deduplicates conversation steps across roots and refreshes independently indexed workspace metadata", async () => {
  const homeDir = await fixtureHome()
  const summaryPath = join(
    homeDir,
    ".gemini/antigravity-cli/conversation_summaries.db",
  )
  await mkdir(dirname(summaryPath), { recursive: true })
  using summary = new DatabaseSync(summaryPath)
  summary.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE conversation_summaries(conversation_id, title, workspace_uris, last_modified_time);
    INSERT INTO conversation_summaries VALUES ('other', 'Only in index', '[]', 1000);
  `)
  const insert = summary.prepare(
    "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)",
  )
  insert.run(
    "conversation",
    "From index",
    '["file:///work/my%20project"]',
    3000,
  )
  const transcript = jsonl(
    {
      type: "USER_INPUT",
      step_index: 0,
      created_at: "1970-01-01T00:00:01Z",
      content: "Title from transcript",
    },
    {
      type: "PLANNER_RESPONSE",
      step_index: 1,
      created_at: "1970-01-01T00:00:02Z",
      model: "gemini",
      input_tokens: 3,
      output_tokens: 10,
      cache_read_tokens: 19,
    },
  )
  for (const root of ["antigravity", "antigravity-cli"]) {
    await writeFixture(
      homeDir,
      `.gemini/${root}/brain/conversation/.system_generated/logs/transcript.jsonl`,
      transcript,
    )
  }
  using db = new DatabaseSync(":memory:")
  const cache = new ExternalUsageCache(db, { homeDir })
  const first = await cache.scan()
  expect(first.sessions).toMatchObject([
    {
      source: "antigravity",
      sessionId: "conversation",
      title: "From index",
      cwd: "/work/my project",
      startedAt: 1000,
      updatedAt: 3000,
      events: [
        { at: 1000, messages: 1 },
        {
          at: 2000,
          inputTokens: 22,
          cacheReadInputTokens: 19,
          outputTokens: 10,
          turns: 1,
        },
      ],
    },
  ])
  summary.exec(
    `UPDATE conversation_summaries SET title='New title', workspace_uris='file:///work/new'`,
  )
  expect((await cache.scan()).sessions[0]).toMatchObject({
    title: "New title",
    cwd: "/work/new",
  })
  summary.close()
  await rm(summaryPath)
  const restored = (await cache.scan()).sessions[0]
  expect(restored).toMatchObject({
    title: "Title from transcript",
    updatedAt: 2000,
  })
  expect(restored).not.toHaveProperty("cwd")
})
