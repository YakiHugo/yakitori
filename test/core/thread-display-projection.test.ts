import { openTestSqliteThreadStore } from "../support/sqlite-thread-store.ts"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import { displayPageBytes } from "../../src/core/display-window.ts"
import type { RolloutItem, StoredRolloutItem } from "../../src/core/rollout.ts"
import { PersistContext } from "../../src/core/thread-store.ts"
import { SessionConfiguration } from "../../src/runtime/session-configuration.ts"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  )
})

const createdAt = "2026-11-10T00:00:00.000Z"
const metadata = (id: string) => ({
  id,
  conversationId: id,
  createdAt,
  updatedAt: createdAt,
})
const input = (name: string, text = name): RolloutItem => ({
  type: "response_item",
  item: {
    id: `input_${name}`,
    turnId: `turn_${name}`,
    createdAt,
    item: { role: "user", content: [{ type: "text", text }] },
  },
})
const context = (name: string): RolloutItem => {
  const selection = { provider: "faux", model: `model_${name}` }
  return {
    type: "turn_context",
    context: {
      turnId: `turn_${name}`,
      selection,
      configuration: SessionConfiguration.create({
        selection,
        workspaceRoot: "/workspace",
        enabledTools: [],
        approvalPolicy: "always_approve",
        promptCacheKey: name,
      }).snapshot,
    },
  }
}
const turn = (name: string): RolloutItem[] => [
  {
    type: "turn_started",
    turnId: `turn_${name}`,
    inputItemId: `input_${name}`,
  },
  context(name),
  input(name),
  { type: "token_count", turnId: `turn_${name}`, activeContextTokens: 10 },
  { type: "turn_completed", turnId: `turn_${name}`, outcome: "completed" },
]

async function createStore(id = "thread_display") {
  const root = await mkdtemp(join(tmpdir(), "yakitori-display-projection-"))
  roots.push(root)
  const store = await openTestSqliteThreadStore(root)
  await store.initialize()
  await store.createThread(metadata(id))
  await store.persistThread(id, PersistContext.TurnStart)
  return { root, store, id }
}

describe("persisted display projection", () => {
  it("keeps legacy commentary out of the final answer while its trailing activity is deferred", async () => {
    const { root, store, id } = await createStore()
    const turnId = "turn_parts"
    const commentary: RolloutItem = {
      type: "item_completed",
      turnId,
      item: {
        type: "agent_message",
        itemId: "commentary",
        content: [{ type: "text", text: "I will examine this." }],
      },
    }
    const reasoning: RolloutItem = {
      type: "item_completed",
      turnId,
      item: {
        type: "reasoning",
        itemId: "reasoning",
        text: "Checking the context.",
      },
    }
    await store.appendItems(id, [input("parts"), commentary, reasoning])
    await store.appendItems(id, [
      { type: "turn_completed", turnId, outcome: "completed" },
    ])
    await store.shutdownThread(id)

    const restarted = await openTestSqliteThreadStore(root)
    const summary = await restarted.readDisplayWindow(id, undefined, true)
    expect(summary?.records.map(({ seq }) => seq)).toEqual([1, 2, 4])
    expect(summary?.records.at(-1)?.item).toMatchObject({
      completion: { answerItemIds: [] },
    })
    expect(summary?.activityTurnIds).toEqual([turnId])
    const activity = await restarted.readDisplayActivity(
      id,
      id,
      turnId,
      Number.MAX_SAFE_INTEGER,
    )
    expect(activity?.records).toEqual([
      expect.objectContaining({ seq: 3, item: reasoning }),
    ])
  })

  it("finds admitted inputs in an unpublished staged session without execution replay", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-display-staged-"))
    roots.push(root)
    const store = await openTestSqliteThreadStore(root)
    await store.initialize()
    const id = "thread_staged"
    await store.createThread(metadata(id))
    await store.appendItems(id, [
      {
        type: "turn_started",
        turnId: "turn_staged",
        inputItemId: "input_staged",
      },
      context("staged"),
      input("staged"),
    ])
    const lookup = await store.readInputAdmissions(id, [
      "turn_staged",
      "turn_missing",
    ])
    expect(lookup?.records.map(({ seq }) => seq)).toEqual([3])
    expect(lookup?.endSeq).toBe(3)
    expect(
      await store.readCompletedTurns(id, { view: "summary", limit: 10 }),
    ).toEqual({ rolloutId: id, seq: 1, turns: [] })
    await store.shutdownThread(id)
  })

  it("splits one large Turn into bounded pages with owning Turn/model and cache state", async () => {
    const { store, id } = await createStore()
    const rows: RolloutItem[] = [
      ...turn("cached"),
      {
        type: "turn_started",
        turnId: "turn_large",
        inputItemId: "input_large",
      },
      context("large"),
      input("large"),
      ...Array.from(
        { length: 650 },
        (_, index): RolloutItem => ({
          type: "token_count",
          turnId: "turn_large",
          activeContextTokens: index + 20,
        }),
      ),
      {
        type: "model_context",
        settings: { provider: "faux", model: "hidden" },
      },
      { type: "turn_completed", turnId: "turn_large", outcome: "failed" },
    ]
    const appended = await store.appendItems(id, rows)
    await store.shutdownThread(id)
    const page = await store.readDisplayWindow(id)
    expect(page?.records).toHaveLength(200)
    expect(page?.lookbehind.map(({ item }) => item.type)).toEqual([
      "turn_context",
      "turn_completed",
      "turn_started",
      "turn_context",
    ])
    const pages: StoredRolloutItem[][] = []
    let before: number | undefined
    for (;;) {
      const window = await store.readDisplayWindow(id, before)
      if (window === undefined) throw new Error("Missing window")
      expect(window.records.length).toBeLessThanOrEqual(200)
      expect(
        Buffer.byteLength(
          window.records.map((record) => JSON.stringify(record)).join(""),
        ),
      ).toBeLessThanOrEqual(displayPageBytes)
      pages.unshift([...window.records])
      if (!window.hasEarlier) break
      before = window.records[0]?.seq
    }
    expect(pages.flat().map(({ seq }) => seq)).toEqual(
      appended.records
        .filter(({ item }) => item.type !== "model_context")
        .map(({ seq }) => seq),
    )
  })

  it("bounds pages by serialized bytes and lets one oversized record make progress", async () => {
    const { store, id } = await createStore()
    const large = "text".repeat(30_000)
    await store.appendItems(id, [
      {
        type: "turn_started",
        turnId: "turn_bytes",
        inputItemId: "input_bytes",
      },
      input("bytes", large),
      input("oversized", "x".repeat(displayPageBytes + 1)),
      {
        type: "turn_completed",
        turnId: "turn_oversized",
        outcome: "completed",
      },
    ])
    await store.shutdownThread(id)
    const latest = await store.readDisplayWindow(id)
    expect(latest?.records.map(({ seq }) => seq)).toEqual([4])
    const oversized = await store.readDisplayWindow(id, 4)
    expect(oversized?.records.map(({ seq }) => seq)).toEqual([3])
    expect(oversized?.hasEarlier).toBe(true)
    const previous = await store.readDisplayWindow(id, 3)
    expect(previous?.records.map(({ seq }) => seq)).toEqual([1, 2])
  })

  it("omits provider records durably from display projections", async () => {
    const { root, store, id } = await createStore()
    await store.appendItems(id, [
      ...turn("one"),
      {
        type: "model_attempt",
        turnId: "turn_one",
        attempt: {
          origin: {
            callId: "call_one",
            attemptId: "attempt_one",
            attempt: 1,
            provider: "faux",
            model: "scripted",
          },
          wireApi: "test",
          outcome: "completed",
          responseMetadata: {
            provider: "faux",
            model: "scripted",
            wireApi: "openai_responses",
            value: { secret: "provider-only metadata" },
          },
        },
      },
      {
        type: "model_context",
        settings: { provider: "faux", model: "hidden" },
      },
    ])
    await store.shutdownThread(id)
    const turns = await store.readCompletedTurns(id, {
      view: "summary",
      limit: 10,
    })
    expect(turns).toMatchObject({
      rolloutId: id,
      seq: 8,
      turns: [{ turnId: "turn_one" }],
    })
    const database = new DatabaseSync(join(root, "sessions.sqlite"))
    try {
      expect(
        database
          .prepare(
            "SELECT 1 FROM thread_items WHERE record_json LIKE '%provider-only%'",
          )
          .get(),
      ).toBeUndefined()
      expect(
        database
          .prepare(
            "SELECT kind FROM thread_items WHERE thread_id = ? AND kind IN ('model_attempt', 'model_context')",
          )
          .all(id),
      ).toEqual([])
    } finally {
      database.close()
    }
  })

  it("retains fork cutoffs and physical event identities after revert and restart", async () => {
    const { root, store, id } = await createStore()
    await store.appendItems(id, [...turn("one"), ...turn("two")])
    const prepared = await store.prepareFork({
      sourceThreadId: id,
      boundary: { type: "latest" },
    })
    await store.createFork({ prepared, target: metadata("thread_child") })
    await store.appendItems(id, turn("outside"))
    await store.shutdownThread(id)
    await store.shutdownThread("thread_child")
    const reverted = await store.revertThread({
      threadId: "thread_child",
      beforeTurnId: "turn_two",
      expectedRolloutId: "thread_child",
    })
    await store.appendItems("thread_child", turn("replacement"))
    await store.shutdownThread("thread_child")
    const reopened = await openTestSqliteThreadStore(root)
    await reopened.initialize()
    const thread = await reopened.readThread("thread_child")
    expect(thread?.rollout.map(({ seq }) => seq)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ])
    expect(thread?.rollout[1]?.rolloutId).toBe(id)
    expect(thread?.rollout[6]?.rolloutId).toBe(
      reverted.thread.metadata.rolloutId,
    )
    expect(
      thread?.rollout.some(
        ({ item }) =>
          item.type === "response_item" && item.item.turnId === "turn_outside",
      ),
    ).toBe(false)
    const turns = await reopened.readCompletedTurns("thread_child", {
      view: "summary",
      limit: 10,
    })
    expect(turns?.turns.map((entry) => entry.turnId)).toEqual([
      "turn_replacement",
      "turn_one",
    ])
    const lookup = await reopened.readInputAdmissions("thread_child", [
      "turn_two",
      "turn_replacement",
    ])
    expect(lookup?.records.map(({ seq }) => seq)).toEqual([8])
  })
})
