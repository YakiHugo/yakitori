import { strict as assert } from "node:assert"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it, onTestFinished } from "vitest"
import { isStoredRolloutItem } from "../../src/core/rollout-schema.ts"
import { SqliteThreadStore } from "../../src/core/sqlite-thread-store.ts"
import { ThreadManager } from "../../src/core/thread-manager.ts"
import { createUserInput } from "../../src/core/user-input.ts"
import { isTurnCompletion } from "../../src/protocol/event-validation.ts"
import {
  ModelStopReason,
  type StreamFn,
} from "../../src/runtime/models/model.ts"
import { createToolRegistry } from "../../src/runtime/tools/registry.ts"
import { createVisualizationTool } from "../../src/runtime/tools/visualization.ts"
import { createTurnProcessor } from "../../src/runtime/turn-processor.ts"
import { createFauxProvider } from "../support/faux-provider.ts"

const turnId = "turn_visualization"
const title = "Cost [estimate] (USD) *today*"
const html = "<button>source-only-marker</button>"
const call = {
  type: "tool_call",
  name: "create_visualization",
  id: "first",
  input: { title, html },
} as const

async function runTurn(stream: StreamFn, prepare?: (db: DatabaseSync) => void) {
  const root = await mkdtemp(join(tmpdir(), "yakitori-visualization-"))
  const open = (store: SqliteThreadStore) =>
    new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream,
          toolRegistry: createToolRegistry([createVisualizationTool()]),
          loadProjectInstructions: async () => undefined,
        }),
    })
  let store = await SqliteThreadStore.open(root)
  let manager = open(store)
  onTestFinished(async () => {
    await manager.shutdown()
    await store.close()
    await rm(root, { recursive: true, force: true })
  })
  const thread = await manager.createThread({
    workingDirectory: root,
    mateId: "mate_test",
    mateRevisionId: "revision_test",
  })
  if (prepare) {
    using db = new DatabaseSync(join(root, "sessions.sqlite"))
    prepare(db)
  }
  await thread.startIfIdle({
    submissionId: turnId,
    content: createUserInput("Compare"),
  })
  return {
    thread,
    store,
    databasePath: join(root, "sessions.sqlite"),
    async rebuild() {
      await manager.shutdown()
      await store.close()
      const db = new DatabaseSync(join(root, "sessions.sqlite"))
      db.exec("UPDATE projection_version SET version=0")
      db.close()
      store = await SqliteThreadStore.open(root)
      manager = open(store)
      assert(await manager.resumeThread(thread.id))
      await manager.closeThread(thread.id)
      return store
    },
  }
}

it("indexes successful titles across answer fragments and restores only visible journal receipts after a rebuild, fork and revert", async () => {
  const provider = createFauxProvider([
    {
      stopReason: ModelStopReason.ToolUse,
      content: [
        call,
        {
          ...call,
          id: "omitted",
          input: { title: "漏引标题", html: "<p>2</p>" },
        },
        {
          ...call,
          id: "bad",
          input: { title: "Failed title", html: "<iframe></iframe>" },
        },
      ],
    },
    {
      stopReason: ModelStopReason.Length,
      content: [{ type: "text", text: "Answer\n\n[old label](yakitori-" }],
    },
  ])
  const fixture = await runTurn(async function* (request) {
    if (provider.callCount < 2) return yield* provider.stream(request)
    const result = request.messages.find(
      (message) => message.role === "tool" && message.toolCallId === "first",
    )
    const id = JSON.stringify(result)?.match(/viz_[0-9a-f-]+/)?.[0]
    yield {
      type: "response",
      response: {
        stopReason: ModelStopReason.EndTurn,
        content: [{ type: "text", text: `viz:${id})` }],
      },
    }
  })
  const { thread } = fixture
  const threadId = thread.id
  const scope = { sessionId: threadId, rolloutId: threadId, turnId }
  await expect.poll(() => thread.agentStatus).toHaveProperty("completed")
  async function verify(store: SqliteThreadStore) {
    const page = await store.readCompletedTurns(threadId, {
      view: "summary",
      limit: 10,
    })
    const end = page?.turns[0]?.records?.find(
      ({ item }) => item.type === "turn_completed",
    )?.item
    assert(end?.type === "turn_completed" && end.outcome === "completed")
    const refs = end.completion?.visualizations
    expect(refs?.map((ref) => ref.title).sort()).toEqual([title, "漏引标题"])
    const ref = refs?.find((ref) => ref.title === title)
    const missing = refs?.find((ref) => ref.title === "漏引标题")
    assert(ref && missing)
    expect(
      await store.readVisualization({ ...scope, id: ref.id }),
    ).toMatchObject({ html })
    expect(
      await store.readVisualization({ ...scope, turnId: "other", id: ref.id }),
    ).toBeUndefined()
    expect(
      await store.readVisualization({ ...scope, id: missing.id }),
    ).toMatchObject({ html: "<p>2</p>", state: { revision: 0 } })
    const activity = await store.readDisplayActivity(
      threadId,
      threadId,
      turnId,
      Number.MAX_SAFE_INTEGER,
    )
    expect(JSON.stringify([activity, page])).not.toContain("source-only-marker")
    expect(JSON.stringify(activity)).not.toContain("yakitori-viz:")
    const displayed = activity?.records.find(
      ({ item }) =>
        item.type === "item_completed" && item.item.itemId === ref.itemId,
    )
    assert(displayed?.item.type === "item_completed")
    expect(displayed.item).toMatchObject({
      item: { input: { title }, content: { kind: "text", text: title } },
    })
    // A truncated display row must not be accepted as a successful receipt.
    expect(isStoredRolloutItem(displayed)).toBe(false)
    for (const searchTerm of [title, "漏引标题"]) {
      const hits = await store.searchThreadOccurrences({
        threadId,
        searchTerm,
        limit: 5,
      })
      expect(hits?.occurrences).toMatchObject([
        { turnId, snippet: expect.stringContaining(searchTerm) },
      ])
    }
    for (const searchTerm of [
      "source-only-marker",
      ref.id,
      "old label",
      "Failed title",
      "private-only-marker",
    ]) {
      for (const toolActivity of [true, false]) {
        const results = await store.searchThreads({
          searchTerm,
          toolActivity,
          limit: 5,
        })
        expect(results.matches).toEqual([])
      }
    }
    return ref.id
  }
  const id = await verify(fixture.store)
  const address = { ...scope, id }
  const content = {
    privateContent: { expanded: "private-only-marker" },
    modelContent: "方案 A",
  }
  await fixture.store.updateVisualization({ ...address, revision: 0, content })
  const store = await fixture.rebuild()
  expect(await verify(store)).toBe(id)
  expect(await store.readVisualization(address)).toEqual({
    html,
    state: { revision: 1, content },
  })
  const prepared = await store.prepareFork({
    sourceThreadId: threadId,
    boundary: { type: "through_turn", turnId },
  })
  const now = new Date().toISOString()
  await store.createFork({
    prepared,
    target: {
      id: "fork",
      conversationId: "fork",
      createdAt: now,
      updatedAt: now,
    },
  })
  const reverted = await store.revertThread({
    threadId,
    beforeTurnId: turnId,
    expectedRolloutId: threadId,
  })
  for (const rolloutId of [threadId, reverted.thread.metadata.rolloutId]) {
    const removed = { ...address, rolloutId }
    expect(await store.readVisualization(removed)).toBeUndefined()
    expect(
      await store.updateVisualization({ ...removed, revision: 1, content }),
    ).toBeUndefined()
  }
  const fork = { ...address, sessionId: "fork", rolloutId: "fork" }
  expect(await store.readVisualization(fork)).toEqual({
    html,
    state: { revision: 0, content: { privateContent: {}, modelContent: "" } },
  })
  expect(
    await store.readVisualization({ ...fork, rolloutId: threadId }),
  ).toBeUndefined()
  await store.updateVisualization({ ...fork, revision: 0, content })
  await store.shutdownThread(threadId)
  await store.deleteThread(threadId)
  using db = new DatabaseSync(fixture.databasePath, { readOnly: true })
  expect(
    db.prepare("SELECT thread_id FROM visualization_states").all(),
  ).toEqual([{ thread_id: "fork" }])
  expect(await store.readVisualization(fork)).toEqual({
    html,
    state: { revision: 1, content },
  })
})

async function publishedDocument() {
  const provider = createFauxProvider([
    { stopReason: ModelStopReason.ToolUse, content: [call] },
    { content: [{ type: "text", text: "Choose a version" }] },
    { content: [{ type: "text", text: "Second answer" }] },
  ])
  const fixture = await runTurn(provider.stream)
  const { thread, store } = fixture
  await expect.poll(() => thread.agentStatus).toHaveProperty("completed")
  const sessionId = thread.id
  const original = await store.readThread(sessionId)
  const terminal = original?.rollout.find(
    ({ item }) => item.type === "turn_completed",
  )?.item
  assert(
    terminal?.type === "turn_completed" && terminal.outcome === "completed",
  )
  const ref = terminal.completion?.visualizations?.[0]
  assert(ref)
  const address = { sessionId, rolloutId: sessionId, turnId, id: ref.id }
  return { ...fixture, address, provider, original }
}

it("rejects competing writes from an obsolete instance without changing session history", async () => {
  const { store, address, provider, original } = await publishedDocument()
  const content = { privateContent: { layout: "B" }, modelContent: "方案 B" }
  const stale = { privateContent: { layout: "A" }, modelContent: "方案 A" }
  const writes = await Promise.all(
    [content, stale].map((choice) =>
      store.updateVisualization({ ...address, revision: 0, content: choice }),
    ),
  )
  const winner = writes.findIndex((result) => result?.updated)
  expect(winner).not.toBe(-1)
  const state = { revision: 1, content: [content, stale][winner] }
  expect(writes[winner]).toEqual({ updated: true, state })
  expect(writes[1 - winner]).toEqual({ updated: false, state })
  expect(
    await store.updateVisualization({
      ...address,
      rolloutId: "other",
      revision: 1,
      content,
    }),
  ).toBeUndefined()
  expect(
    await store.updateVisualization({ ...address, revision: 1, content }),
  ).toEqual({ updated: true, state: { revision: 2, content } })
  expect(
    await store.updateVisualization({
      ...address,
      revision: 1,
      content: stale,
    }),
  ).toEqual({ updated: false, state: { revision: 2, content } })
  expect(await store.readVisualization(address)).toEqual({
    html,
    state: { revision: 2, content },
  })
  expect(await store.readThread(address.sessionId)).toEqual(original)
  expect(provider.callCount).toBe(2)
})

it("keeps local choices on surviving turns after a revert but rejects writes from the old rollout", async () => {
  const { thread, store, rebuild, address, provider } =
    await publishedDocument()
  const content = {
    privateContent: { layout: "private-layout-marker" },
    modelContent: "detached-selection-marker",
  }
  await store.updateVisualization({ ...address, revision: 0, content })
  await thread.startIfIdle({
    submissionId: "second_turn",
    content: createUserInput("Next"),
  })
  await expect
    .poll(() => thread.agentStatus)
    .toEqual({ completed: "Second answer" })
  const messages = JSON.stringify(provider.requests.at(-1)?.messages)
  expect(messages).not.toContain("private-layout-marker")
  expect(messages).not.toContain("detached-selection-marker")
  const reopened = await rebuild()
  const { thread: reverted } = await reopened.revertThread({
    threadId: address.sessionId,
    beforeTurnId: "second_turn",
    expectedRolloutId: address.rolloutId,
  })
  expect(
    await reopened.updateVisualization({ ...address, revision: 1, content }),
  ).toBeUndefined()
  const current = { ...address, rolloutId: reverted.metadata.rolloutId }
  expect(await reopened.readVisualization(current)).toEqual({
    html,
    state: { revision: 1, content },
  })
})

it("refuses an unreadable snapshot without preventing a later valid update", async () => {
  const { store, address } = await publishedDocument()
  const content = { privateContent: { layout: "B" }, modelContent: "方案 B" }
  await expect(
    store.updateVisualization({
      ...address,
      revision: 0,
      content: { ...content, modelContent: "one\ntwo" },
    }),
  ).rejects.toThrow("Invalid visualization content")
  expect(
    await store.updateVisualization({ ...address, revision: 0, content }),
  ).toEqual({ updated: true, state: { revision: 1, content } })
})

it.each([
  "refused",
  "truncated",
  "interrupted",
  "empty",
] as const)("does not publish a successful tool receipt when the answer is %s", async (reason) => {
  const provider = createFauxProvider([
    { stopReason: ModelStopReason.ToolUse, content: [call] },
    ...Array.from({ length: 3 }, () => ({
      stopReason:
        reason === "refused"
          ? ModelStopReason.ContentFilter
          : reason === "empty"
            ? ModelStopReason.EndTurn
            : ModelStopReason.Length,
      content: [
        { type: "text" as const, text: reason === "empty" ? "  " : "partial" },
      ],
      waitForAbort: reason === "interrupted",
    })),
  ])
  const { thread, store } = await runTurn(provider.stream)
  if (reason === "interrupted") {
    await expect.poll(() => provider.callCount).toBe(2)
    await thread.interrupt()
    await expect.poll(() => thread.agentStatus).toBe("interrupted")
  } else if (reason === "empty") {
    await expect.poll(() => thread.agentStatus).toHaveProperty("completed")
  } else {
    await expect.poll(() => thread.agentStatus).toMatchObject({ reason })
  }
  const activity = await store.readDisplayActivity(
    thread.id,
    thread.id,
    turnId,
    Number.MAX_SAFE_INTEGER,
  )
  const receipt = activity?.records.find(
    ({ item }) =>
      item.type === "item_completed" && item.item.type === "visualization",
  )?.item
  assert(
    receipt?.type === "item_completed" &&
      receipt.item.type === "visualization" &&
      receipt.item.visualizationId,
  )
  const page = await store.readCompletedTurns(thread.id, {
    view: "summary",
    limit: 10,
  })
  const end = page?.turns[0]?.records?.find(
    ({ item }) => item.type === "turn_completed",
  )?.item
  assert(end?.type === "turn_completed")
  expect(end).not.toHaveProperty("completion.visualizations")
  expect(
    await store.readVisualization({
      sessionId: thread.id,
      rolloutId: thread.id,
      turnId,
      id: receipt.item.visualizationId,
    }),
  ).toBeUndefined()
})

it("rejects forged or ambiguous visualization indexes in completed turns", () => {
  const ref = {
    id: `viz_${crypto.randomUUID()}`,
    itemId: "tool",
    title,
    version: 1,
  }
  const answer = { answerItemIds: ["answer"] }
  for (const visualizations of [
    [],
    [ref, ref],
    [ref, { ...ref, id: `viz_${crypto.randomUUID()}` }],
    [{ ...ref, html }],
    [{ ...ref, version: 2 }],
    [{ ...ref, id: "other" }],
  ]) {
    expect(isTurnCompletion({ ...answer, visualizations })).toBe(false)
  }
  expect(isTurnCompletion({ visualizations: [ref] })).toBe(false)
  expect(
    isTurnCompletion({ ...answer, reason: "truncated", visualizations: [ref] }),
  ).toBe(false)
})

it("does not register a tool success that failed to reach the journal", async () => {
  const provider = createFauxProvider([
    { stopReason: ModelStopReason.ToolUse, content: [call] },
    { content: [{ type: "text", text: "Finished" }] },
  ])
  const { thread, store } = await runTurn(provider.stream, (db) => {
    db.exec(`CREATE TRIGGER fail_receipt BEFORE INSERT ON session_events
      WHEN NEW.event_type = 'item_completed' AND json_extract(NEW.payload, '$.item.type') = 'visualization'
      BEGIN SELECT RAISE(ABORT, 'receipt write failed'); END`)
  })
  await expect.poll(() => thread.agentStatus).toMatchObject({
    errored: expect.stringContaining("Could not save the tool result"),
  })
  expect(provider.callCount).toBe(1)
  const page = await store.readCompletedTurns(thread.id, {
    view: "summary",
    limit: 10,
  })
  const end = page?.turns[0]?.records?.find(
    ({ item }) => item.type === "turn_completed",
  )?.item
  expect(end).toMatchObject({ outcome: "failed" })
  expect(end).not.toHaveProperty("completion.visualizations")
})
