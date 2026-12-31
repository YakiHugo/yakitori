import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import { openTestSqliteThreadStore } from "../support/sqlite-thread-store.ts"
import type { RolloutItem } from "../../src/core/rollout.ts"
import {
  type CreateThreadMetadata,
  PersistContext,
  type ThreadStore,
} from "../../src/core/thread-store.ts"
import { SessionConfiguration } from "../../src/runtime/session-configuration.ts"
import { MemoryThreadStore } from "./memory-thread-store.ts"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  )
})

describe.each(["memory", "sqlite"] as const)("%s actual spent", (kind) => {
  it("keeps truncated turn and title usage through repeated reverts without counting inherited copies twice", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-spent-"))
    roots.push(root)
    const store: ThreadStore =
      kind === "sqlite"
        ? await openTestSqliteThreadStore(root)
        : new MemoryThreadStore()
    const id = "session_spent"
    await store.createThread(metadata(id))
    await store.persistThread(id, PersistContext.TurnStart)
    await store.appendItems(id, [
      ...turn("retained", 10, 2),
      ...turn("discarded", 20, 4),
      titleUsage("original", 7),
    ])
    await store.shutdownThread(id)
    const before = await store.readRawUsageRecords()
    expect(before.turns).toHaveLength(3)
    expect(before.turns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceKind: "turn",
          accountingId: "turn_retained",
          inputTokens: 10,
          outputTokens: 2,
        }),
        expect.objectContaining({
          sourceKind: "turn",
          accountingId: "turn_discarded",
          inputTokens: 20,
          outputTokens: 4,
        }),
        expect.objectContaining({
          sourceKind: "session_title",
          accountingId: "original",
          inputTokens: 7,
          outputTokens: 1,
        }),
      ]),
    )
    const first = await store.revertThread({
      threadId: id,
      beforeTurnId: "turn_discarded",
      expectedRolloutId: id,
    })
    expect((await store.readRawUsageRecords()).turns).toEqual(before.turns)
    expect(
      (await store.searchThreads({ searchTerm: "discarded", limit: 10 }))
        .matches,
    ).toEqual([])
    await store.appendItems(id, [
      ...turn("replacement", 30, 6),
      titleUsage("replacement", 5),
    ])
    const prepared = await store.prepareFork({
      sourceThreadId: id,
      boundary: { type: "latest" },
    })
    await store.createFork({
      prepared,
      target: { ...metadata("session_fork"), parentThreadId: id },
    })
    await store.shutdownThread("session_fork")
    await store.shutdownThread(id)
    const second = await store.revertThread({
      threadId: id,
      beforeTurnId: "turn_retained",
      expectedRolloutId: first.thread.metadata.rolloutId,
    })
    expect(second.thread.rollout).toHaveLength(1)
    const retained = await store.readRawUsageRecords()
    expect(retained.turns).toHaveLength(5)
    expect(retained.turns).toEqual(
      expect.arrayContaining([
        ...before.turns,
        expect.objectContaining({
          sourceKind: "turn",
          accountingId: "turn_replacement",
          inputTokens: 30,
          outputTokens: 6,
        }),
        expect.objectContaining({
          sourceKind: "session_title",
          accountingId: "replacement",
          inputTokens: 5,
          outputTokens: 1,
        }),
      ]),
    )
    expect(retained.messages.map((row) => row.messageId).sort()).toEqual([
      "input_discarded",
      "input_replacement",
      "input_retained",
    ])
    await store.shutdownThread(id)

    {
      if (kind === "sqlite") {
        await store.close()
        // Rebuild from the journal with an empty current version. All spend
        // must come from the retained versions, even after deleting the fork.
        using db = new DatabaseSync(join(root, "sessions.sqlite"))
        db.exec("UPDATE projection_version SET version=0")
      }
      const reader =
        kind === "sqlite" ? await openTestSqliteThreadStore(root) : store
      expect((await reader.readRawUsageRecords()).turns).toEqual(retained.turns)
      await reader.deleteThread("session_fork")
      const remaining = await reader.readRawUsageRecords()
      expect(remaining.turns).toEqual(retained.turns)
      expect(remaining.messages).toEqual(retained.messages)
      await reader.close()
    }
  })
})

function metadata(id: string): CreateThreadMetadata {
  return {
    id,
    conversationId: id,
    createdAt: "2026-11-12T00:00:00.000Z",
    updatedAt: "2026-11-12T00:00:00.000Z",
  }
}

function turn(
  name: string,
  inputTokens: number,
  outputTokens: number,
): readonly RolloutItem[] {
  const turnId = `turn_${name}`
  const selection = { provider: "faux", model: name }
  return [
    { type: "turn_started", turnId, inputItemId: `input_${name}` },
    {
      type: "turn_context",
      context: {
        turnId,
        selection,
        configuration: SessionConfiguration.create({
          selection,
          workspaceRoot: "/workspace",
          enabledTools: [],
          approvalPolicy: "always_approve",
          promptCacheKey: turnId,
        }).snapshot,
      },
    },
    {
      type: "response_item",
      item: {
        id: `input_${name}`,
        turnId,
        createdAt: "2026-11-12T00:00:00.000Z",
        item: {
          role: "user",
          content: [{ type: "text", text: name }],
        },
      },
    },
    {
      type: "turn_usage",
      turnId,
      usage: { inputTokens: 1, outputTokens: 1 },
    },
    {
      type: "turn_completed",
      turnId,
      outcome: "completed",
      usage: { inputTokens, outputTokens },
    },
  ]
}

function titleUsage(requestId: string, inputTokens: number): RolloutItem {
  return {
    type: "auxiliary_usage",
    source: "session_title",
    requestId,
    occurredAt: "2026-11-12T00:00:00.000Z",
    provider: "faux",
    model: "title",
    usage: { inputTokens, outputTokens: 1 },
  }
}
