import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import { readNativeUsageSessions } from "../../../src/server/usage/adapters/native-sessions.ts"
import { openTestSqliteThreadStore } from "../../support/sqlite-thread-store.ts"

it("keeps title, X search and goal review usage separate from authored messages and turns across a journal rebuild", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-native-usage-"))
  try {
    const store = await openTestSqliteThreadStore(root)
    const id = "session_native"
    await store.createThread({
      id,
      conversationId: id,
      createdAt: "1970-01-02T00:00:00Z",
      updatedAt: "1970-01-02T00:00:00Z",
      title: "Native",
      workingDirectory: "/project",
      projectId: "project_1",
    })
    await store.persistThread(id, "turn_start")
    await store.appendItems(id, [
      {
        type: "response_item",
        item: {
          id: "input_first",
          turnId: "request",
          createdAt: "1970-01-02T02:00:00+01:00",
          item: { role: "user", content: [{ type: "text", text: "input" }] },
        },
      },
      {
        type: "auxiliary_usage",
        requestId: "request",
        source: "session_title",
        occurredAt: "1970-01-02T02:02:00+01:00",
        provider: "title-account",
        model: "title-model",
        usage: { inputTokens: 20, outputTokens: 5, cacheReadInputTokens: 8 },
      },
      {
        type: "auxiliary_usage",
        requestId: "request",
        source: "x_search",
        occurredAt: "1970-01-02T02:03:00+01:00",
        provider: "search-account",
        model: "grok-4.7",
        usage: { inputTokens: 73, outputTokens: 12, cacheReadInputTokens: 30 },
      },
      {
        type: "auxiliary_usage",
        requestId: "request",
        source: "goal_review",
        occurredAt: "1970-01-02T02:04:00+01:00",
        provider: "review-account",
        model: "review-model",
        usage: { inputTokens: 32, outputTokens: 6, cacheReadInputTokens: 10 },
      },
      {
        type: "turn_completed",
        turnId: "request",
        outcome: "completed",
        usage: { inputTokens: 100, outputTokens: 10 },
      },
    ])
    const incremental = await readNativeUsageSessions(store)
    const { sessions, recentAccountIds } = incremental
    expect(recentAccountIds).toEqual([])
    expect(sessions).toMatchObject([
      {
        source: "yakitori",
        sessionId: id,
        title: "Native",
        cwd: "/project",
        projectId: "project_1",
        startedAt: 86_400_000,
        events: [
          {
            at: 90_000_000,
            turns: 0,
            messages: 1,
            inputTokens: 0,
            outputTokens: 0,
          },
          {
            at: 90_120_000,
            turns: 0,
            messages: 0,
            provider: "title-account",
            model: "title-model",
            inputTokens: 20,
            outputTokens: 5,
            cacheReadInputTokens: 8,
            cacheWriteInputTokens: 0,
          },
          {
            at: 90_180_000,
            turns: 0,
            messages: 0,
            provider: "search-account",
            model: "grok-4.7",
            inputTokens: 73,
            outputTokens: 12,
            cacheReadInputTokens: 30,
          },
          {
            at: 90_240_000,
            turns: 0,
            messages: 0,
            provider: "review-account",
            model: "review-model",
            inputTokens: 32,
            outputTokens: 6,
            cacheReadInputTokens: 10,
          },
          { turns: 1, messages: 0, inputTokens: 100, outputTokens: 10 },
        ],
      },
    ])
    expect(
      new Set(
        sessions.flatMap((session) => session.events.map((event) => event.key)),
      ).size,
    ).toBe(5)
    await store.close()
    {
      using db = new DatabaseSync(join(root, "sessions.sqlite"))
      db.exec("DELETE FROM usage_turns; UPDATE projection_version SET version=0")
    }
    const reopened = await openTestSqliteThreadStore(root)
    expect(await readNativeUsageSessions(reopened)).toEqual(incremental)
    await reopened.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
