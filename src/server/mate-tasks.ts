import type { DatabaseSync } from "node:sqlite"
import type { ThreadManager } from "../core/thread-manager.ts"
import type { ThreadStore } from "../core/thread-store.ts"
import type { JsonValue } from "../kernel/index.ts"
import type { MateTaskPage } from "../protocol/mate-mode.ts"
import {
  type BoundThreadCollaboration,
  MAX_THREAD_WAIT_MS,
  type ThreadCollaboration,
  ThreadCollaborationError,
  type ThreadRequestResult,
} from "../runtime/thread-collaboration.ts"
import { threadMessageSubmissionId } from "../runtime/thread-message-identity.ts"
import type { EngineRegistry } from "./engine-registry.ts"

type Task = Readonly<{
  id: number
  source: string
  source_turn: string
  target: string
  request: string
  title: string
  accepted: number
  notified: number
}>

export type TaskNotice = Readonly<{
  source: string
  sourceTurn: string
  target: string
  messageId: string
  text: string
}>

const outcomes = {
  completed: "已完成，待验收",
  failed: "执行失败",
  interrupted: "已中断",
  delivery_incomplete: "未确认送达",
  not_found: "未找到执行记录",
  refused: "被拒绝",
  truncated: "输出被截断",
  running: "正在执行",
}

// A task owns one initial request, never the recipient session. Its state
// comes from the recipient's native journal or external engine receipts.
export function createMateTasks(options: {
  database: DatabaseSync
  store: ThreadStore
  getThreadManager(): ThreadManager
  engines: EngineRegistry
  collaboration: ThreadCollaboration
  notify(notice: TaskNotice): void
  changed(): void
  onError(error: unknown): void
}) {
  const { database, engines, collaboration } = options
  database.exec(`CREATE TABLE IF NOT EXISTS mate_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    source_turn TEXT NOT NULL, target TEXT NOT NULL UNIQUE,
    request TEXT NOT NULL, title TEXT NOT NULL,
    accepted INTEGER NOT NULL DEFAULT 0, notified INTEGER NOT NULL DEFAULT 0,
    UNIQUE(source, request)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS mate_task_owner ON mate_tasks(source, id);
  CREATE INDEX IF NOT EXISTS mate_task_pending ON mate_tasks(id) WHERE notified=0`)
  const controller = new AbortController()
  const { signal } = controller
  const watchers = new Map<number, Promise<void>>()
  // A finished task can still be waiting for an idle foreground to notify.
  const running = new Map<number, string>()

  function find(source: string, target: string) {
    return database
      .prepare("SELECT * FROM mate_tasks WHERE source=? AND target=?")
      .get(source, target) as Task | undefined
  }

  async function observe(
    task: Task,
    timeoutMs = 0,
  ): Promise<ThreadRequestResult> {
    // The native admission ID also addresses a pending external receipt,
    // including after a crash between dispatch and receipt delivery.
    const { source, target: threadId, request: requestId } = task
    const turnId = threadMessageSubmissionId(source, threadId, requestId)
    const { results } = await collaboration
      .bind(source)
      .wait([{ threadId, requestId, turnId }], timeoutMs, signal)
    const result = results[0]
    if (!result) throw new Error("Missing task observation.")
    return result
  }

  async function watch(task: Task) {
    while (!signal.aborted) {
      const result = await observe(task, MAX_THREAD_WAIT_MS)
      if (signal.aborted) return
      if (result.status === "running") continue
      running.delete(task.id)
      options.changed()
      const { id, source, source_turn: sourceTurn, target } = task
      const messageId = `mate-task-${id}`
      const text = `后台任务 T${id} ${outcomes[result.completionReason ?? result.status]}。`
      const stored = await options.store.readThread(source)
      // Reverting the dispatch or deleting its conversation retires delivery.
      if (
        stored?.rollout.some(
          ({ threadId, item }) =>
            threadId === source &&
            item.type === "turn_started" &&
            item.turnId === sourceTurn,
        )
      ) {
        const owner = await options.getThreadManager().resumeThread(source)
        if (
          !owner ||
          signal.aborted ||
          owner.snapshot().metadata.rolloutId !== stored.metadata.rolloutId
        )
          return
        // A passive, idempotent agent event cannot launch another model/tool
        // turn or inject the worker's output into a busy foreground turn.
        while (!signal.aborted) {
          if (owner.status === "shutdown") return
          // The foreground can finish reviewing the answer while this
          // notification waits for its turn to end.
          const current = find(source, target)
          if (!current || current.notified) return
          if (await owner.deliverAgentMessageIfIdle(messageId, text)) break
          await new Promise<void>((resolve) => {
            const done = () => {
              unsubscribe()
              signal.removeEventListener("abort", done)
              resolve()
            }
            const unsubscribe = owner.subscribeStatus(done)
            signal.addEventListener("abort", done, { once: true })
            if (owner.status !== "active" || signal.aborted) done()
          })
        }
        if (signal.aborted) return
        options.notify({ source, sourceTurn, target, messageId, text })
      }
      database.prepare("UPDATE mate_tasks SET notified=1 WHERE id=?").run(id)
      return
    }
  }

  function track(task: Task) {
    if (signal.aborted || task.notified || watchers.has(task.id)) return
    running.set(task.id, task.source)
    options.changed()
    watchers.set(
      task.id,
      watch(task)
        .catch(options.onError)
        .finally(() => {
          watchers.delete(task.id)
          if (running.delete(task.id) && !signal.aborted) options.changed()
        }),
    )
  }

  // Use the same source-bound receipts for the model and the desktop.
  async function list(
    source: string,
    before: number | undefined,
    canAccess: (id: string) => boolean,
  ) {
    const rows = database
      .prepare(`SELECT * FROM mate_tasks
      WHERE source=? AND id<? ORDER BY id DESC LIMIT 21`)
      .all(source, before ?? Number.MAX_SAFE_INTEGER) as Task[]
    const tasks = await Promise.all(
      rows
        .slice(0, 20)
        .filter((row) => canAccess(row.target))
        .map(async (row) => {
          const result = await observe(row)
          return {
            taskId: `T${row.id}`,
            title: row.title,
            threadId: row.target,
            turnId: result.turnId,
            requestId: row.request,
            status: result.status,
            completionReason: result.completionReason ?? null,
            accepted: !!row.accepted,
          }
        }),
    )
    const last = rows[19]
    return {
      tasks: tasks.filter((task) => canAccess(task.threadId)),
      ...(rows.length > 20 && last && { nextBefore: last.id }),
    }
  }

  return {
    runningCounts() {
      const counts = new Map<string, number>()
      for (const source of running.values())
        counts.set(source, (counts.get(source) ?? 0) + 1)
      return counts
    },
    async page(source: string, before?: number): Promise<MateTaskPage> {
      const page = await list(source, before, () => true)
      return {
        ...page,
        tasks: page.tasks.map(
          ({
            taskId,
            title,
            threadId,
            status,
            completionReason,
            accepted,
          }) => ({
            taskId,
            title,
            threadId,
            status,
            completionReason,
            accepted,
            ...(engines.hasSession(threadId) && {
              engineId: engines.read(threadId).session.engineId,
            }),
          }),
        ),
      }
    },
    recover() {
      for (const task of database
        .prepare("SELECT * FROM mate_tasks WHERE notified=0")
        .all() as Task[])
        track(task)
    },
    async close() {
      controller.abort()
      await Promise.all(watchers.values())
    },
    reserve(
      source: string,
      sourceTurn: string,
      target: string,
      request: string,
      title: string,
    ) {
      database
        .prepare(`INSERT INTO mate_tasks(source, source_turn, target, request, title)
        VALUES(?,?,?,?,?) ON CONFLICT(source, request) DO NOTHING`)
        .run(source, sourceTurn, target, request, title)
      const task = find(source, target)
      if (!task || task.request !== request)
        throw new Error("Missing Mate task reservation.")
      return task
    },
    track,
    async guard(source: string, target: string) {
      const task = find(source, target)
      // A foreground peer message may start an idle recipient, but only
      // the exact managed task authorizes steering a busy recipient.
      if (!task) return {}
      const result = await observe(task)
      if (result.status !== "running")
        throw new ThreadCollaborationError(
          "task_finished",
          "The addressed task has ended. Create a new task for further work.",
        )
      return { expectedTurnId: result.turnId }
    },
    async control(
      source: string,
      command: Parameters<NonNullable<BoundThreadCollaboration["task"]>>[0],
      canAccess: (id: string) => boolean,
      hasRead: (thread: string, turn: string, item: string) => boolean,
    ): Promise<JsonValue> {
      if (command.action === "list") {
        return list(source, command.before, canAccess)
      }
      const task = database
        .prepare("SELECT * FROM mate_tasks WHERE source=? AND 'T'||id=?")
        .get(source, command.taskId) as Task | undefined
      if (!task || !canAccess(task.target))
        throw new ThreadCollaborationError(
          "unknown_task",
          "Unknown task for this conversation.",
        )
      const result = await observe(task)
      if (!canAccess(task.target))
        throw new ThreadCollaborationError(
          "unknown_task",
          "Task access has been revoked.",
        )
      if (command.action === "accept") {
        if (
          result.status !== "completed" ||
          result.completionReason ||
          !result.answerItemIds?.length
        )
          throw new ThreadCollaborationError(
            "incomplete_task",
            "Review requires a complete answer.",
          )
        if (
          !result.answerItemIds.every((item) =>
            hasRead(task.target, result.turnId, item),
          )
        )
          throw new ThreadCollaborationError(
            "unread_answer",
            "Read all answerItemIds with read_thread in this turn before accepting the task.",
          )
        database
          .prepare("UPDATE mate_tasks SET accepted=1, notified=1 WHERE id=?")
          .run(task.id)
        options.changed()
        return { taskId: command.taskId, accepted: true }
      }
      if (result.status !== "running") return { status: "not_running" }
      const { threadId: sessionId, turnId } = result
      if (engines.hasSession(sessionId))
        return engines.cancel({ sessionId, turnId })
      const requested = await options
        .getThreadManager()
        .getThread(sessionId)
        ?.interruptTurn(turnId)
      return { status: requested ? "requested" : "not_running" }
    },
  }
}
