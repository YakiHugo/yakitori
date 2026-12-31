import { openTestSqliteThreadStore } from "../support/sqlite-thread-store.ts"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import type { RolloutItem } from "../../src/core/rollout.ts"
import { ThreadManager } from "../../src/core/thread-manager.ts"
import { PersistContext } from "../../src/core/thread-store.ts"
import { createUserInput } from "../../src/core/user-input.ts"
import { SessionConfiguration } from "../../src/runtime/session-configuration.ts"
import { testTurnContext } from "../support/session-execution.ts"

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
  it("keeps an interrupted search hit and its last activity readable after the next turn", async () => {
    const { root, store, id } = await createStore()
    const { throughSeq } = await store.appendItems(id, [
      ...turn("unfinished").slice(0, 3),
      {
        type: "item_started",
        turnId: "turn_unfinished",
        item: {
          type: "command_execution",
          itemId: "command",
          toolCallId: "call",
          name: "exec_command",
          input: { cmd: "pwd" },
          command: "pwd",
          requiresPermission: false,
        },
      },
    ])
    // The writer stopped after a tool started, without a terminal record.
    const reopened = await openTestSqliteThreadStore(root)
    const manager = new ThreadManager({
      store: reopened,
      createTurnProcessor: () => ({
        createTask: (snapshot, input) => ({
          async run(session, execution) {
            await session.beginExecution(
              execution,
              testTurnContext(snapshot, input),
            )
            await session.recordInitialInput(execution)
          },
        }),
      }),
    })
    try {
      const thread = await manager.resumeThread(id)
      if (!thread) throw new Error("Missing thread.")
      await thread.startIfIdle({ content: createUserInput("next") })
      await expect.poll(() => thread.agentStatus).toEqual({ completed: null })
    } finally {
      await manager.shutdown()
    }

    async function checkHistory(reader: typeof store) {
      const hits = await reader.searchThreadOccurrences({
        threadId: id,
        searchTerm: "unfinished",
        limit: 1,
      })
      const hit = hits?.occurrences[0]
      if (!hit) throw new Error("Missing interrupted input.")
      const page = await reader.readCompletedTurns(id, {
        view: "summary",
        aroundTurnId: hit.turnId,
        limit: 1,
      })
      expect(page).toMatchObject({
        nextAfter: throughSeq,
        turns: [
          {
            turnId: "turn_unfinished",
            inputId: "input_unfinished",
            outcome: "interrupted",
            activityCount: 1,
            records: [
              { item: { type: "turn_started" } },
              { item: input("unfinished") },
            ],
          },
        ],
      })
      const activity = await reader.readDisplayActivity(
        id,
        id,
        hit.turnId,
        throughSeq,
      )
      expect(activity?.records).toMatchObject([
        { item: { type: "item_started" } },
      ])
      // A client hydrating the earlier live snapshot already has this Turn.
      const earlier = await reader.readCompletedTurns(id, {
        view: "outline",
        through: throughSeq,
        activeTurnId: hit.turnId,
        limit: 2,
      })
      expect(earlier?.turns).toEqual([])
    }
    await checkHistory(reopened)
    await reopened.close()
    {
      using db = new DatabaseSync(join(root, "sessions.sqlite"))
      // Simulate the old index, where only actual terminals had a row.
      db.exec(`DELETE FROM thread_turns WHERE turn_id='turn_unfinished';
        UPDATE projection_version SET version=4`)
    }
    await checkHistory(await openTestSqliteThreadStore(root))
  })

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
    const summary = await restarted.readCompletedTurns(id, {
      view: "summary",
      limit: 10,
    })
    const completedTurn = summary?.turns[0]
    expect(completedTurn?.records?.map(({ seq }) => seq)).toEqual([1, 2, 4])
    expect(completedTurn?.records?.at(-1)?.item).toMatchObject({
      completion: { answerItemIds: [] },
    })
    expect(completedTurn?.activityCount).toBe(1)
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
