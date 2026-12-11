import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { readNativeUsageSessions } from "../../../src/server/usage/adapters/native-sessions.ts"
import { openTestSqliteThreadStore } from "../../support/sqlite-thread-store.ts"

it("maps native session metadata and separates authored messages, turn spend and title spend", async () => {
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
        type: "turn_completed",
        turnId: "request",
        outcome: "completed",
        usage: { inputTokens: 100, outputTokens: 10 },
      },
    ])
    const { sessions, recentAccountIds } = await readNativeUsageSessions(store)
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
          { turns: 1, messages: 0, inputTokens: 100, outputTokens: 10 },
        ],
      },
    ])
    expect(
      new Set(
        sessions.flatMap((session) => session.events.map((event) => event.key)),
      ).size,
    ).toBe(3)
    await store.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
