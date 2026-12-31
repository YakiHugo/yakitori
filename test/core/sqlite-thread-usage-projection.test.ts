import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "vitest"
import type {
  RolloutItem,
  StoredRolloutItem,
  StoredThread,
} from "../../src/core/rollout.ts"
import { SqliteThreadUsageProjection } from "../../src/core/sqlite-thread-usage-projection.ts"
import { openTestSqliteThreadStore } from "../support/sqlite-thread-store.ts"

const started = "2026-09-20T00:00:00.000Z"
const inputAt = "2026-10-02T00:30:00+08:00"
const completedAt = "2026-10-02T03:00:00Z"

function thread(id: string, items: readonly RolloutItem[]): StoredThread {
  return {
    metadata: {
      id,
      rolloutId: id,
      conversationId: `conversation_${id}`,
      title: id,
      createdAt: started,
      updatedAt: completedAt,
    },
    rollout: items.map((item, seq) => ({
      threadId: id,
      rolloutId: id,
      seq,
      createdAt: completedAt,
      item,
    })),
  }
}

function message(
  id: string,
  source: "human" | "runtime" | "agent" = "human",
): RolloutItem {
  return {
    type: "response_item",
    item: {
      id,
      turnId: "turn",
      createdAt: inputAt,
      submissionMetadata: { source },
      item: { role: "user", content: [{ type: "text", text: "hello" }] },
    },
  }
}
function context(
  provider: string,
  model: string,
  turnId = "turn",
): RolloutItem {
  return {
    type: "turn_context",
    context: {
      turnId,
      selection: { provider, model },
      configuration: {} as never,
    },
  }
}
function completed(
  inputTokens: number,
  outputTokens: number,
  turnId = "turn",
): RolloutItem {
  return {
    type: "turn_completed",
    turnId,
    outcome: "completed",
    usage: { inputTokens, outputTokens },
  }
}

describe("thread usage projection", () => {
  it("projects authored message times, thread metadata, and accounting snapshots independently", () => {
    using db = new DatabaseSync(":memory:")
    const projection = new SqliteThreadUsageProjection(db)
    const stored = thread("one", [
      context("codex", "same"),
      message("input_human"),
      message("message_steering"),
      message("input_agent", "agent"),
      message("input_runtime", "runtime"),
      {
        type: "response_item",
        item: {
          id: "input_context",
          turnId: "turn",
          createdAt: inputAt,
          item: {
            role: "user",
            context: { type: "agent_message" },
            content: [],
          },
        },
      },
      {
        type: "turn_usage",
        turnId: "turn",
        usage: { inputTokens: 1, outputTokens: 1 },
      },
      {
        type: "turn_completed",
        turnId: "turn",
        outcome: "completed",
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          cacheReadInputTokens: 70,
          cacheWriteInputTokens: 10,
        },
      },
      { type: "turn_completed", turnId: "without_usage", outcome: "completed" },
      context("other", "same", "older"),
      completed(40, 10, "older"),
      completed(5, 5, "unknown"),
      {
        type: "auxiliary_usage",
        source: "session_title",
        requestId: "turn",
        provider: "title-account",
        model: "title-model",
        occurredAt: inputAt,
        usage: { inputTokens: 8, outputTokens: 2 },
      },
    ])
    const entries = stored.rollout.map(
      (row): StoredRolloutItem =>
        row.item.type === "turn_completed" && row.item.turnId === "older"
          ? { ...row, createdAt: inputAt }
          : row,
    )
    projection.append(
      { ...stored.metadata, workingDirectory: "/repo", projectId: "project" },
      entries,
    )
    const usage = projection.readRawUsageRecords()
    expect(usage.threads).toEqual([
      {
        threadId: "one",
        title: "one",
        workingDirectory: "/repo",
        projectId: "project",
        createdAt: started,
        updatedAt: completedAt,
      },
    ])
    expect(usage.messages).toEqual([
      {
        threadId: "one",
        originRolloutId: "one",
        messageId: "input_human",
        occurredAt: inputAt,
      },
      {
        threadId: "one",
        originRolloutId: "one",
        messageId: "message_steering",
        occurredAt: inputAt,
      },
    ])
    expect(usage.recentAccountIds).toEqual(["codex", "other"])
    expect(usage.turns).toHaveLength(4)
    expect(usage.turns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceKind: "turn",
          accountingId: "turn",
          provider: "codex",
          model: "same",
          occurredAt: completedAt,
          inputTokens: 100,
          outputTokens: 20,
          cacheReadInputTokens: 70,
          cacheWriteInputTokens: 10,
        }),
        expect.objectContaining({
          accountingId: "older",
          provider: "other",
          model: "same",
          occurredAt: inputAt,
          inputTokens: 40,
          outputTokens: 10,
        }),
        expect.objectContaining({
          accountingId: "unknown",
          provider: "",
          model: "",
          inputTokens: 5,
          outputTokens: 5,
        }),
        expect.objectContaining({
          accountingId: "turn",
          sourceKind: "session_title",
          occurredAt: inputAt,
          provider: "title-account",
          model: "title-model",
          inputTokens: 8,
          outputTokens: 2,
        }),
      ]),
    )
  })

  it("counts physical inputs and completions once across retained forks, including after origin deletion", () => {
    using db = new DatabaseSync(":memory:")
    const projection = new SqliteThreadUsageProjection(db)
    const parent = thread("parent", [
      context("codex", "gpt"),
      message("input_same"),
      completed(100, 20),
    ])
    const child = thread("child", [
      context("other", "model"),
      message("input_same"),
      completed(40, 10),
    ])
    projection.append(parent.metadata, parent.rollout)
    projection.append(child.metadata, [...parent.rollout, ...child.rollout])
    projection.append(thread("sibling", []).metadata, parent.rollout)
    const before = projection.readRawUsageRecords()
    expect(before.turns).toMatchObject([
      {
        threadId: "parent",
        originRolloutId: "parent",
        inputTokens: 100,
        outputTokens: 20,
        provider: "codex",
      },
      {
        threadId: "child",
        originRolloutId: "child",
        inputTokens: 40,
        outputTokens: 10,
        provider: "other",
      },
    ])
    expect(before.messages.map((row) => row.threadId).sort()).toEqual([
      "child",
      "parent",
    ])
    projection.delete("parent")
    let retained = projection.readRawUsageRecords()
    expect(retained.turns).toEqual(
      before.turns.map((row) => ({ ...row, threadId: "child" })),
    )
    expect(retained.messages).toEqual(
      before.messages.map((row) => ({ ...row, threadId: "child" })),
    )
    projection.delete("child")
    retained = projection.readRawUsageRecords()
    expect(retained.turns).toMatchObject([
      { threadId: "sibling", originRolloutId: "parent", inputTokens: 100 },
    ])
    expect(retained.messages).toMatchObject([
      { threadId: "sibling", originRolloutId: "parent", occurredAt: inputAt },
    ])
    projection.delete("sibling")
    expect(projection.readRawUsageRecords()).toMatchObject({
      threads: [],
      turns: [],
      messages: [],
    })
  })

  it("uses the latest retained completion even when another fork keeps an earlier checkpoint", () => {
    using db = new DatabaseSync(":memory:")
    const projection = new SqliteThreadUsageProjection(db)
    const origin = thread("source", [
      context("codex", "model"),
      {
        type: "turn_usage",
        turnId: "turn",
        usage: { inputTokens: 100, outputTokens: 20 },
      },
      completed(200, 30),
    ])
    projection.append(thread("late", []).metadata, origin.rollout)
    projection.append(
      thread("early", []).metadata,
      origin.rollout.slice(0, 2),
    )
    expect(projection.readRawUsageRecords().turns).toMatchObject([
      {
        threadId: "late",
        originRolloutId: "source",
        provider: "codex",
        model: "model",
        inputTokens: 200,
        outputTokens: 30,
      },
    ])
    projection.delete("late")
    expect(projection.readRawUsageRecords().turns).toMatchObject([
      { threadId: "early", inputTokens: 100, outputTokens: 20 },
    ])
  })

  it("rebuilds version 1 metadata and message timestamps from the journal and reports unavailable threads", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-usage-rebuild-"))
    try {
      const store = await openTestSqliteThreadStore(root)
      for (const id of ["kept", "damaged", "orphan"]) {
        await store.createThread({
          id,
          conversationId: id,
          title: "Title",
          workingDirectory: "/project",
          projectId: "project_1",
          createdAt: started,
          updatedAt: started,
        })
        await store.persistThread(id, "turn_start")
        await store.appendItems(id, [
          message("input_original"),
          completed(90, 20),
        ])
        await store.shutdownThread(id)
      }
      await store.close()
      {
        using old = new DatabaseSync(join(root, "sessions.sqlite"))
        old.exec(`UPDATE projection_version SET version=1;
          DROP TABLE usage_messages;
          ALTER TABLE usage_threads DROP COLUMN working_directory;
          ALTER TABLE usage_threads DROP COLUMN project_id;
          ALTER TABLE usage_threads DROP COLUMN created_at;
          UPDATE segments SET identity='{}' WHERE id='damaged';
          UPDATE session_events SET payload=json_set(payload,'$.completion',json('{"answerItemIds":["missing"]}'))
          WHERE segment_id='orphan' AND event_type='turn_completed'`)
      }
      const reopened = await openTestSqliteThreadStore(root)
      expect(await reopened.readRawUsageRecords()).toMatchObject({
        unavailableThreads: 2,
        threads: [
          {
            threadId: "kept",
            title: "Title",
            workingDirectory: "/project",
            projectId: "project_1",
            createdAt: started,
          },
        ],
        turns: [{ threadId: "kept", inputTokens: 90, outputTokens: 20 }],
        messages: [
          {
            threadId: "kept",
            messageId: "input_original",
            occurredAt: inputAt,
          },
        ],
      })
      await reopened.close()
      // A repaired journal must be retried without another schema change.
      {
        using db = new DatabaseSync(join(root, "sessions.sqlite"))
        db.exec(`UPDATE session_events SET payload=json_remove(payload,'$.completion')
          WHERE segment_id='orphan' AND event_type='turn_completed'`)
      }
      const recovered = await openTestSqliteThreadStore(root)
      expect(await recovered.readRawUsageRecords()).toMatchObject({
        unavailableThreads: 1,
        threads: [{ threadId: "kept" }, { threadId: "orphan" }],
      })
      await recovered.close()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
