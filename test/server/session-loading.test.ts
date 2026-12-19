import { createTestSessionStorage } from "../support/session-storage.ts"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { RolloutItem } from "../../src/core/rollout.ts"
import { ThreadManager } from "../../src/core/thread-manager.ts"
import { PersistContext } from "../../src/core/thread-store.ts"
import { createEventEnvelope } from "../../src/kernel/events.ts"
import type { OpenSessionSnapshot } from "../../src/protocol/rpc-methods.ts"
import { createThreadServerHandlers } from "../../src/server/handlers.ts"
import {
  createTestProcessor,
  initializeConnection,
  openTestConnection,
} from "./rpc/testkit.ts"

const sessionId = "session_00000000-0000-4000-8000-000000000001"
const createdAt = "2026-11-17T00:00:00.000Z"
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
})

async function setup(
  options: { cold?: boolean; activity?: boolean; steering?: boolean } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "yakitori-session-loading-"))
  let store = await createTestSessionStorage({ root: join(root, "store") })
  await store.createThread({
    id: sessionId,
    conversationId: "conversation_loading",
    workingDirectory: root,
    createdAt,
    updatedAt: createdAt,
  })
  // Public event sequences include the initial session metadata record:
  // old=2..6, middle=7..11, latest=12..16. Each fifth record is hidden.
  const names = options.activity
    ? ["first", "second", "third", "fourth", "old", "middle", "latest"]
    : ["old", "middle", "latest"]
  const items: RolloutItem[] = names.flatMap((name) => [
    {
      type: "response_item" as const,
      item: {
        id: `input_${name}`,
        turnId: `request_${name}`,
        createdAt,
        item: {
          role: "user" as const,
          content: [{ type: "text" as const, text: `Prompt ${name}` }],
        },
      },
    },
    {
      type: "turn_started" as const,
      turnId: `request_${name}`,
      inputItemId: `input_${name}`,
    },
    {
      type: "item_completed" as const,
      turnId: `request_${name}`,
      item: {
        type: "agent_message" as const,
        itemId: `answer_${name}`,
        content: [{ type: "text" as const, text: `Answer ${name}` }],
      },
    },
    {
      type: "turn_completed" as const,
      turnId: `request_${name}`,
      outcome: "completed" as const,
    },
    {
      type: "model_context" as const,
      settings: { provider: "faux", model: "scripted" },
    },
  ])
  if (options.steering) {
    const start = items.findIndex(
      (item) =>
        item.type === "turn_started" && item.turnId === "request_latest",
    )
    items.splice(start + 1, 0, {
      type: "response_item",
      item: {
        id: "message_steered",
        turnId: "request_steered",
        createdAt,
        item: {
          role: "user",
          content: [
            { type: "text", text: "Steering belongs to the running turn" },
          ],
        },
      },
    })
  }
  if (options.activity) {
    const turnId = "request_latest"
    const answerPiece = (id: string, text: string): RolloutItem => ({
      type: "response_item",
      item: {
        id,
        turnId,
        createdAt,
        item: { role: "assistant", content: [{ type: "text", text }] },
      },
    })
    const completed = items.findIndex(
      (record) =>
        record.type === "item_completed" && record.turnId === "request_latest",
    )
    items.splice(
      completed,
      0,
      answerPiece("answer_begin", "First part. "),
      {
        type: "item_completed",
        turnId,
        item: {
          type: "agent_message",
          itemId: "answer_begin",
          content: [{ type: "text", text: "First part. " }],
        },
      },
      ...Array.from(
        { length: 24 },
        (_, index): RolloutItem => ({
          type: "item_completed",
          turnId: "request_latest",
          item: {
            type: "command_execution",
            itemId: `tool_${index}`,
            toolCallId: `call_${index}`,
            name: "exec_command",
            input: { cmd: "fixture" },
            command: "fixture",
            requiresPermission: false,
            resultItemId: `result_${index}`,
            content: { kind: "text", text: "x".repeat(16 * 1024) },
          },
        }),
      ),
      answerPiece("answer_latest", "Answer latest"),
    )
    const end = items.findIndex(
      (record) => record.type === "turn_completed" && record.turnId === turnId,
    )
    items[end] = {
      type: "turn_completed",
      turnId,
      outcome: "completed",
      completion: { answerItemIds: ["answer_begin", "answer_latest"] },
    }
  }
  if (options.cold)
    items.push({
      type: "token_count",
      turnId: "request_latest",
      activeContextTokens: 73,
    })
  await store.appendItems(sessionId, items)
  await store.persistThread(sessionId, PersistContext.TurnStart)
  await store.flushThread(sessionId)
  if (options.cold) {
    await store.shutdownThread(sessionId)
    await store.close()
    store = await createTestSessionStorage({ root: join(root, "store") })
  } else {
    await store.readInputAdmissions(sessionId, [])
  }
  const manager = new ThreadManager({
    store,
    createTurnProcessor: () => {
      throw new Error("Read-only session loading must not start execution.")
    },
  })
  const handlers = createThreadServerHandlers({
    sidebar: store.sidebar,
    manager,
    store,
    inputQueueDatabasePath: ":memory:",
  })
  cleanups.push(async () => {
    await handlers.close()
    await manager.shutdown()
    if (!options.cold) await store.shutdownThread(sessionId)
    await rm(root, { recursive: true, force: true })
  })
  vi.spyOn(store, "readThread").mockImplementation(async () => {
    throw new Error("Session loading must not reconstruct the full rollout.")
  })
  const { processor, eventHub } = createTestProcessor({ handlers })
  const connection = openTestConnection(processor)
  cleanups.push(async () => {
    await processor.closeConnection(connection.id)
  })
  await initializeConnection(connection)
  return { store, handlers, eventHub, connection }
}

describe("bounded session loading", () => {
  it("starts a live subscription at the captured watermark without completed history", async () => {
    const { connection, eventHub, handlers } = await setup({ cold: true })
    const read = handlers.readLiveSession.bind(handlers)
    vi.spyOn(handlers, "readLiveSession").mockImplementationOnce(
      async (input) => {
        const snapshot = await read(input)
        eventHub.publishDurable([
          createEventEnvelope({
            sessionId,
            seq: 16,
            event: {
              type: "turn.completed",
              data: {
                turnId: "request_latest",
                outcome: { status: "completed" },
              },
            },
          }),
          createEventEnvelope({
            sessionId,
            seq: 18,
            event: {
              type: "turn.started",
              data: { turnId: "request_after_snapshot" },
            },
          }),
        ])
        return snapshot
      },
    )
    const frame = await connection.sendRequest("session/open", {
      sessionId,
    })
    if (!("result" in frame)) throw new Error("Expected live snapshot.")
    const snapshot = frame.result as OpenSessionSnapshot
    expect(snapshot).toMatchObject({ session: { seq: 17 }, watermarkSeq: 17 })
    expect(snapshot).not.toHaveProperty("activeTurn")
    expect(snapshot).not.toHaveProperty("events")
    await connection.waitForFrame(
      (message) => "method" in message && message.method === "session/event",
    )
    expect(
      connection.notifications("session/event").map(({ params }) => params),
    ).toMatchObject([
      { seq: 18, event: { data: { turnId: "request_after_snapshot" } } },
    ])
  })

  it("opens at one cut and keeps a steering request in its owning Turn", async () => {
    const { connection, eventHub, handlers, store } = await setup({
      cold: true,
      steering: true,
    })
    const load = handlers.listCompletedTurns.bind(handlers)
    vi.spyOn(handlers, "listCompletedTurns").mockImplementationOnce(
      async (input) => {
        const result = await load(input)
        eventHub.publishDurable([
          createEventEnvelope({
            sessionId,
            seq: 19,
            event: {
              type: "turn.started",
              data: { turnId: "request_after_history" },
            },
          }),
        ])
        return result
      },
    )
    const open = await connection.sendRequest("session/open", { sessionId })
    expect(open).toMatchObject({
      result: {
        watermarkSeq: 18,
        history: { rolloutId: sessionId, seq: 18, view: "summary" },
      },
    })
    if (!("result" in open)) throw new Error("Expected initial Turn history")
    const snapshot =
      open.result as import("../../src/protocol/rpc-methods.ts").OpenSessionSnapshot
    expect(snapshot.history.turns[0]?.events).toContainEqual(
      expect.objectContaining({
        type: "input.admitted",
        data: expect.objectContaining({
          requestId: "request_steered",
          steered: true,
        }),
      }),
    )
    await connection.waitForFrame(
      (frame) => "method" in frame && frame.method === "session/event",
    )
    expect(
      connection.notifications("session/event").map(({ params }) => params),
    ).toMatchObject([{ seq: 19, event: { type: "turn.started" } }])
    const status = await connection.sendRequest("session/input/status", {
      sessionId,
      requestIds: ["request_steered"],
    })
    expect(status).toHaveProperty(
      "result.events.0.data.requestId",
      "request_steered",
    )
    expect(
      await store.searchThreadOccurrences({
        threadId: sessionId,
        searchTerm: "Steering belongs",
        limit: 1,
      }),
    ).toMatchObject({
      occurrences: [{ turnId: "request_latest", itemId: "message_steered" }],
    })
  })

  it("resolves a specific tool result by rollout without reading unrelated history", async () => {
    const { connection } = await setup({ activity: true })
    const located = await connection.sendRequest("session/turn/activity", {
      sessionId,
      rolloutId: sessionId,
      turnId: "request_latest",
      aroundItemId: "tool_4",
    })
    expect(located).toMatchObject({
      result: {
        events: expect.arrayContaining([
          expect.objectContaining({
            type: "item.completed",
            data: expect.objectContaining({
              item: expect.objectContaining({ itemId: "tool_4" }),
            }),
          }),
        ]),
      },
    })
    expect(located).toHaveProperty("result.events.length", 1)
  })

  it("reads the queue and skills while full rollout reads are unavailable", async () => {
    const { connection } = await setup()
    expect(
      await connection.sendRequest("session/queue/list", { sessionId }),
    ).toMatchObject({ result: { items: [] } })
    expect(
      await connection.sendRequest("session/skills", { sessionId }),
    ).toMatchObject({ result: { skills: [] } })
  })

  it("recovers only requested input admissions without expanding the display window", async () => {
    const { connection } = await setup()
    const response = await connection.sendRequest("session/input/status", {
      sessionId,
      requestIds: ["request_old", "request_missing", "request_old"],
    })
    expect(response).toMatchObject({
      result: {
        seq: 16,
        rolloutId: expect.any(String),
        events: [
          {
            seq: 2,
            type: "input.admitted",
            data: {
              requestId: "request_old",
              inputId: "input_old",
              content: { text: "Prompt old" },
            },
          },
        ],
      },
    })
    const live = await connection.sendRequest("session/open", {
      sessionId,
    })
    expect(live).toMatchObject({ result: { watermarkSeq: 16 } })
    expect(live).not.toHaveProperty("result.activeTurn")
    expect(live).not.toHaveProperty("result.events")
    const page = await connection.sendRequest("session/turns/list", {
      sessionId,
      view: "summary",
      rolloutId: sessionId,
      limit: 1,
      through: 16,
    })
    expect(page).toMatchObject({
      result: {
        seq: 16,
        nextBefore: 15,
        turns: [{ turnId: "request_latest" }],
      },
    })
  })
})
