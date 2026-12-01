import { createTestSessionStorage } from "../support/session-storage.ts"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { RolloutItem } from "../../src/core/rollout.ts"
import { SqliteThreadHistoryProjection } from "../../src/core/sqlite-thread-history-projection.ts"
import { ThreadManager } from "../../src/core/thread-manager.ts"
import { createUserInput } from "../../src/core/user-input.ts"
import {
  ModelStopReason,
  type StreamFn,
} from "../../src/runtime/models/model.ts"
import { createPermissionGate } from "../../src/runtime/permission-gate.ts"
import { createToolRegistry } from "../../src/runtime/tools/registry.ts"
import { createUserQuestionsTool } from "../../src/runtime/tools/user-questions.ts"
import { createTurnProcessor } from "../../src/runtime/turn-processor.ts"
import { createThreadServerHandlers } from "../../src/server/handlers.ts"
import { InputQueue } from "../../src/server/input-queue.ts"
import {
  createSqliteProjectStore,
  type ProjectStore,
} from "../../src/server/sqlite-project-store.ts"
import {
  createElicitationBroker,
  createSessionInteractions,
} from "../../src/server/user-interactions.ts"
import {
  createTestProcessor,
  initializeConnection,
  openTestConnection,
} from "./rpc/testkit.ts"

const sessionId = "session_00000000-0000-4000-8000-000000000091"
const createdAt = "2026-11-12T00:00:00.000Z"
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function prompt(turnId: string): RolloutItem {
  return {
    type: "response_item",
    item: {
      id: `input_${turnId}`,
      turnId,
      createdAt,
      item: { role: "user", content: [{ type: "text", text: "Continue" }] },
    },
  }
}

function start(turnId: string): RolloutItem {
  return {
    type: "turn_started",
    turnId,
    inputItemId: `input_${turnId}`,
    source: "human",
    purpose: "message",
  }
}

function question(toolCallId: string): RolloutItem {
  return {
    type: "item_completed",
    turnId: "turn_question",
    item: {
      type: "dynamic_tool_call",
      itemId: `item_${toolCallId}`,
      toolCallId,
      name: "request_user_input_async",
      input: { questions: [{ title: "Where?" }] },
      requiresPermission: false,
      resultItemId: `result_${toolCallId}`,
      content: { kind: "text", text: "Questions presented." },
      output: { kind: "user_questions", questions: [{ title: "Where?" }] },
    },
  }
}

async function rootDirectory() {
  const root = await mkdtemp(join(tmpdir(), "yakitori-sidebar-status-"))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  return root
}

async function persistedHandlers(
  items: readonly RolloutItem[],
  options: {
    projectId?: string
    projectStore?: ProjectStore
    beforeReopen?: (root: string) => void
  } = {},
) {
  const root = await rootDirectory()
  const writer = await createTestSessionStorage({ root })
  await writer.createThread({
    id: sessionId,
    conversationId: sessionId,
    createdAt,
    updatedAt: createdAt,
    ...(options.projectId === undefined
      ? {}
      : { projectId: options.projectId }),
  })
  await writer.persistThread(sessionId, "turn_start")
  await writer.appendItems(sessionId, items)
  await writer.shutdownThread(sessionId)
  options.beforeReopen?.(root)
  const store = await createTestSessionStorage({ root })
  await store.initialize()
  const manager = new ThreadManager({
    store,
    createTurnProcessor: () => {
      throw new Error("Sidebar reads must not load the runtime.")
    },
  })
  const inputQueue = new InputQueue(":memory:")
  const handlers = createThreadServerHandlers({
    sidebar: store.sidebar,
    manager,
    store,
    inputQueue,
    ...(options.projectStore === undefined
      ? {}
      : { projectStore: options.projectStore }),
  })
  cleanups.push(async () => {
    await handlers.close()
    await manager.shutdown()
    inputQueue.close()
  })
  return { handlers, store }
}

describe("authoritative session sidebar status", () => {
  it("lists independent forks separately and excludes subagents from root entries", async () => {
    const { handlers, store } = await persistedHandlers([])
    const independentId = "session_00000000-0000-4000-8000-000000000092"
    const subagentId = "session_00000000-0000-4000-8000-000000000093"
    for (const id of [independentId, subagentId]) {
      await store.createThread({
        id,
        conversationId: id,
        createdAt,
        updatedAt: createdAt,
        title: id === independentId ? "Independent worker" : "Child worker",
        parentThreadId: sessionId,
        ...(id === subagentId
          ? { metadata: { agent: { kind: "subagent" } } }
          : {}),
      })
    }
    cleanups.push(async () => {
      for (const id of [independentId, subagentId])
        await store.shutdownThread(id)
    })
    expect(
      await handlers.readSessionSummary({ sessionId: independentId }),
    ).toMatchObject({
      ok: true,
      value: {
        id: independentId,
        title: "Independent worker",
        parentSessionId: sessionId,
        status: "idle",
      },
    })
    const child = await handlers.readSessionSummary({ sessionId: subagentId })
    if (!child.ok) throw new Error(child.error.message)
    expect(child.value.metadata).toEqual({ agent: { kind: "subagent" } })
    const listed = await handlers.listSessions()
    if (!listed.ok) throw new Error(listed.error.message)
    expect(listed.value.sessions.map(({ id }) => id).sort()).toEqual(
      [sessionId, independentId].sort(),
    )
  })

  it("returns current sidebar presentation and suppresses deleted project ownership", async () => {
    const projectStore = createSqliteProjectStore(":memory:")
    cleanups.push(async () => projectStore.close())
    const { project } = await projectStore.createProject({
      name: "Workspace",
      roots: ["/workspace"],
    })
    const { handlers, store } = await persistedHandlers([], {
      projectId: project.id,
      projectStore,
    })
    await store.sidebar.update({
      type: "session",
      sessionId,
      title: "Renamed worker",
      archived: true,
      sectionId: "pinned",
    })
    expect(await handlers.readSessionSummary({ sessionId })).toMatchObject({
      ok: true,
      value: {
        title: "Renamed worker",
        archived: true,
        sectionId: "pinned",
        projectId: project.id,
      },
    })
    await projectStore.deleteProject(project.id)
    const result = await handlers.readSessionSummary({ sessionId })
    if (!result.ok) throw new Error(result.error.message)
    expect(result.value).not.toHaveProperty("projectId")
    expect(result.value).toMatchObject({
      title: "Renamed worker",
      archived: true,
      sectionId: "pinned",
    })
  })

  it("reads a complete sidebar summary over RPC from the cached projection without loading history", async () => {
    const { handlers, store } = await persistedHandlers([
      start("turn_success"),
      { type: "turn_completed", turnId: "turn_success", outcome: "completed" },
      start("turn_failure"),
      { type: "turn_completed", turnId: "turn_failure", outcome: "failed" },
    ])
    vi.spyOn(store, "readThread").mockRejectedValue(
      new Error("Status reads must not load history."),
    )
    vi.spyOn(store, "readDisplayWindow").mockRejectedValue(
      new Error("Status reads must not load display history."),
    )
    const rebuild = vi.spyOn(
      SqliteThreadHistoryProjection.prototype,
      "applyEntries",
    )
    const { processor } = createTestProcessor({ handlers })
    const connection = openTestConnection(processor)
    try {
      await initializeConnection(connection)
      expect(
        await connection.sendRequest("session/summary", { sessionId }),
      ).toMatchObject({
        result: {
          id: sessionId,
          status: "failed",
          latestCompletionSeq: 3,
        },
      })
      const result = await handlers.readSessionSummary({ sessionId })
      expect(result).toMatchObject({
        ok: true,
        value: {
          id: sessionId,
          status: "failed",
          latestCompletionSeq: 3,
        },
      })
      expect(rebuild).not.toHaveBeenCalled()
    } finally {
      await processor.closeConnection(connection.id)
    }
  })

  it("retains a failed latest turn and prior successful completion after reopening without rebuilding on lists", async () => {
    const { handlers, store } = await persistedHandlers([
      start("turn_success"),
      { type: "turn_completed", turnId: "turn_success", outcome: "completed" },
      start("turn_failure"),
      { type: "turn_completed", turnId: "turn_failure", outcome: "failed" },
    ])
    const rebuild = vi.spyOn(
      SqliteThreadHistoryProjection.prototype,
      "applyEntries",
    )
    for (let iteration = 0; iteration < 2; iteration++) {
      expect(await handlers.listSessions()).toMatchObject({
        ok: true,
        value: {
          sessions: [
            { id: sessionId, status: "failed", latestCompletionSeq: 3 },
          ],
        },
      })
    }
    expect(await store.readThreadSummary(sessionId)).toMatchObject({
      latestTurnOutcome: "failed",
      latestCompletionSeq: 3,
    })
    expect(rebuild).not.toHaveBeenCalled()
    expect(await handlers.readSession({ sessionId })).toMatchObject({
      ok: true,
      value: { session: { status: "failed", latestCompletionSeq: 3 } },
    })
  })

  it("rebuilds the disposable cache when older question lifecycle semantics were materialized", async () => {
    const { handlers, store } = await persistedHandlers(
      [
        start("turn_question"),
        question("ask_expired"),
        {
          type: "turn_completed",
          turnId: "turn_question",
          outcome: "completed",
        },
      ],
      {
        beforeReopen(root) {
          const cache = new DatabaseSync(join(root, "sessions.sqlite"))
          try {
            cache
              .prepare(
                "UPDATE projection_threads SET status_json = ? WHERE thread_id = ?",
              )
              .run(
                JSON.stringify({
                  latestTurnOutcome: "completed",
                  latestCompletionSeq: 4,
                  unansweredQuestionIds: ["ask_expired"],
                }),
                sessionId,
              )
            cache.exec("UPDATE projection_version SET version=0")
          } finally {
            cache.close()
          }
        },
      },
    )
    expect(await handlers.readSessionSummary({ sessionId })).toMatchObject({
      ok: true,
      value: { status: "idle", latestCompletionSeq: 4 },
    })
    expect(await store.readThreadSummary(sessionId)).not.toHaveProperty(
      "unansweredQuestionIds",
    )
  })

  it("reports incomplete question history as idle after a cold restart", async () => {
    const { handlers, store } = await persistedHandlers([
      start("turn_question"),
      prompt("turn_question"),
      question("ask_first"),
    ])
    expect(await handlers.readLiveSession({ sessionId })).toMatchObject({
      ok: true,
      value: { session: { status: "idle" } },
    })
    expect(await handlers.listSessions()).toMatchObject({
      ok: true,
      value: { sessions: [{ status: "idle" }] },
    })
    expect(await store.readThreadSummary(sessionId)).not.toHaveProperty(
      "latestCompletionSeq",
    )
  })

  it("returns idle without a completion watermark for an empty persisted session", async () => {
    const { handlers } = await persistedHandlers([])
    const result = await handlers.listSessions()
    if (!result.ok) throw new Error(result.error.message)
    expect(result.value.sessions[0]).toMatchObject({ status: "idle" })
    expect(result.value.sessions[0]).not.toHaveProperty("latestCompletionSeq")
  })

  it("reports working during async questions and waiting only during permission requests", async () => {
    const root = await rootDirectory()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let calls = 0
    const stream: StreamFn = async function* () {
      calls++
      if (calls === 1) {
        yield {
          type: "response",
          response: {
            stopReason: ModelStopReason.ToolUse,
            content: [
              {
                type: "tool_call",
                id: "ask_live",
                name: "request_user_input_async",
                input: { questions: [{ title: "Where?" }] },
              },
            ],
          },
        }
        return
      }
      if (calls === 2) {
        entered.resolve()
        await release.promise
      }
      yield {
        type: "response",
        response: {
          stopReason: ModelStopReason.EndTurn,
          content: [{ type: "text", text: "Done" }],
        },
      }
    }
    const store = await createTestSessionStorage({ root: join(root, "state") })
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream,
          toolRegistry: createToolRegistry([createUserQuestionsTool()]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const inputQueue = new InputQueue(":memory:")
    const gate = createPermissionGate()
    const changed = vi.fn()
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
      inputQueue,
      listPendingPermissions: gate.list,
      notifySidebarChanged: changed,
    })
    cleanups.push(async () => {
      release.resolve()
      await manager.shutdown()
      await handlers.close()
      inputQueue.close()
    })
    const created = await handlers.createSession({
      workingDirectory: root,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const liveId = created.value.session.id
    const status = async () => {
      const result = await handlers.readSessionSummary({ sessionId: liveId })
      if (!result.ok) throw new Error(result.error.message)
      return result.value.status
    }
    const admitted = await handlers.admitInput({
      sessionId: liveId,
      requestId: "request_sidebar_status",
      content: createUserInput("Ask me"),
    })
    if (!admitted.ok) throw new Error(admitted.error.message)
    await entered.promise
    expect(await status()).toBe("working")
    const permission = gate.request({
      sessionId: liveId,
      turnId: admitted.value.turnId,
      toolCallId: "permission_tool",
      action: "command_execution",
      timeoutMs: 10_000,
    })
    const pending = gate.list(liveId)[0]
    if (pending === undefined) throw new Error("Missing permission")
    expect(await status()).toBe("waiting")
    gate.resolve({
      sessionId: liveId,
      turnId: pending.turnId,
      permissionRequestId: pending.permissionRequestId,
      behavior: "allow",
    })
    await permission
    expect(await status()).toBe("working")
    const broker = createElicitationBroker()
    const interactions = createSessionInteractions(store, handlers, broker)
    changed.mockClear()
    const answer = await interactions.answer({
      sessionId: liveId,
      toolCallId: "ask_live",
      answers: ["Workspace"],
    })
    if (!answer.ok) throw new Error(answer.error.message)
    release.resolve()
    await expect.poll(status).toBe("idle")
    await expect.poll(() => changed.mock.calls.length).toBeGreaterThan(0)
    const afterAnswer = await store.readThreadSummary(liveId)
    expect(afterAnswer?.latestCompletionSeq).toBeGreaterThan(0)
    broker.close()
  })
})
