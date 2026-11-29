import { describe, expect, it } from "vitest"
import type { AgentThread } from "../../src/core/agent-thread.ts"
import type { RolloutItem } from "../../src/core/rollout.ts"
import { SessionStatus, type TurnInput } from "../../src/core/session-io.ts"
import type { SessionTaskRunner } from "../../src/core/session.ts"
import type { TurnControl } from "../../src/core/session-task.ts"
import { ThreadManager } from "../../src/core/thread-manager.ts"
import { createUserInput, inputContentText } from "../../src/core/user-input.ts"
import { SessionConfiguration } from "../../src/runtime/session-configuration.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import {
  bindExecution,
  type TestTurnRuntime,
} from "../support/session-execution.ts"
import { MemoryThreadStore } from "./memory-thread-store.ts"

describe("live Session actor", () => {
  it("deduplicates ordered steering retries before and after the active Turn consumes them", async () => {
    const consume = deferred<void>()
    const consumed = deferred<void>()
    const finish = deferred<void>()
    const observed: TurnInput[] = []
    const manager = createManager({
      async run(_runtime, _input, control) {
        await consume.promise
        observed.push(...control.takeSteering())
        consumed.resolve()
        await finish.promise
        observed.push(...control.takeSteering())
      },
    })
    try {
      const thread = await manager.createThread()
      await thread.startIfIdle({
        submissionId: "turn_active",
        content: createUserInput("start"),
      })
      const image = {
        type: "image" as const,
        name: "placed.png",
        mediaType: "image/png" as const,
        sizeBytes: 42,
        file: { rolloutId: thread.id, path: "image.png" },
      }
      const steer: TurnInput = {
        source: "agent",
        submissionId: "steer_ordered",
        content: inputFixture([
          { type: "text", text: "before" },
          image,
          { type: "text", text: "after" },
        ]),
      }
      expect(await thread.steer(steer, "turn_active")).toEqual({
        type: "steered",
        turnId: "turn_active",
      })
      expect(await thread.steer(steer, "turn_active")).toEqual({
        type: "steered",
        turnId: "turn_active",
      })
      expect(
        await thread.steer(
          {
            ...steer,
            content: inputFixture([
              image,
              { type: "text", text: "beforeafter" },
            ]),
          },
          "turn_active",
        ),
      ).toEqual({ type: "not_submitted", reason: "request_conflict" })
      consume.resolve()
      await consumed.promise
      expect(await thread.steer(steer, "turn_active")).toEqual({
        type: "steered",
        turnId: "turn_active",
      })
      finish.resolve()
      await nextEventOfType(thread, "turn.completed")
      expect(observed).toEqual([steer])
    } finally {
      consume.resolve()
      finish.resolve()
      await manager.shutdown()
    }
  })

  it("compares a checkpoint prefix under the mutation lock and preserves its concurrent tail", async () => {
    const store = new MemoryThreadStore()
    const manager = createManager(
      {
        async run(runtime, input) {
          const prefix = structuredClone(runtime.snapshot().context.history)
          const appended = {
            id: "concurrent",
            turnId: input.submissionId,
            createdAt: "2026-10-04T00:00:00.000Z",
            item: {
              role: "developer" as const,
              content: [
                { type: "text" as const, text: "Keep this new constraint" },
              ],
            },
          }
          await runtime.recordConversationItems([appended])
          const changed = prefix.map((entry) => ({
            ...entry,
            item: {
              role: "user" as const,
              content: [
                {
                  type: "text" as const,
                  text: "changed content under same id",
                },
              ],
            },
          }))
          expect(
            await runtime.checkpointHistory({
              replacement: [],
              summary: "must not commit",
              baseHistoryLength: prefix.length,
              expectedPrefix: changed,
            }),
          ).toBe(false)
          expect(runtime.snapshot().context.history).toEqual([
            ...prefix,
            appended,
          ])
          expect(
            await Promise.all([
              runtime.checkpointHistory({
                replacement: [],
                summary: "checkpoint",
                baseHistoryLength: prefix.length,
                expectedPrefix: prefix,
              }),
              runtime.checkpointHistory({
                replacement: [],
                summary: "competing checkpoint",
                baseHistoryLength: prefix.length,
                expectedPrefix: prefix,
              }),
            ]),
          ).toEqual([true, false])
          expect(runtime.snapshot().context.history).toEqual([appended])
          expect(
            await runtime.checkpointHistory({
              replacement: prefix,
              summary: "stale checkpoint",
              baseHistoryLength: prefix.length,
              expectedPrefix: prefix,
            }),
          ).toBe(false)
        },
      },
      store,
    )
    try {
      const thread = await manager.createThread()
      await thread.startIfIdle({
        content: inputFixture([
          { type: "text" as const, text: "original constraint" },
        ]),
      })
      await nextEventOfType(thread, "turn.completed")
      expect(
        (await store.readThread(thread.id))?.rollout.filter(
          ({ item }) => item.type === "compacted",
        ),
      ).toHaveLength(1)
    } finally {
      await manager.shutdown()
    }
  })

  it("flushes admitted usage before an interrupted Turn's terminal record", async () => {
    const store = new MemoryThreadStore()
    const entered = deferred<void>()
    const beginUsage = deferred<void>()
    const flushStarted = deferred<void>()
    const releaseFlush = deferred<void>()
    let savedRuntime: TestTurnRuntime | undefined
    let usageAcknowledged = false
    const manager = createManager(
      {
        async run(runtime, _input, control) {
          savedRuntime = runtime
          entered.resolve()
          await beginUsage.promise
          await runtime.checkpointUsage({
            inputTokens: 1_000_000,
            outputTokens: 1_000,
          })
          usageAcknowledged = true
          if (!control.signal.aborted)
            await new Promise<void>((resolve) =>
              control.signal.addEventListener("abort", () => resolve(), {
                once: true,
              }),
            )
        },
      },
      store,
    )
    try {
      const thread = await manager.createThread()
      await thread.startIfIdle({
        submissionId: "turn_checkpoint",
        content: inputFixture([{ type: "text" as const, text: "run" }]),
      })
      await entered.promise
      store.flushStarted = () => flushStarted.resolve()
      store.flushBarrier = releaseFlush.promise
      beginUsage.resolve()
      await flushStarted.promise
      expect(usageAcknowledged).toBe(false)
      await thread.interrupt("during checkpoint")
      // Finishing after the hard-abort grace must still wait for this flush.
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(thread.status).toBe(SessionStatus.Active)
      releaseFlush.resolve()
      await nextEventOfType(thread, "turn.interrupted")
      expect(usageAcknowledged).toBe(true)
      const accounting = (await store.readThread(thread.id))?.rollout
        .filter(
          ({ item }) =>
            item.type === "turn_usage" || item.type === "turn_completed",
        )
        .map(({ item }) => item)
      expect(accounting).toEqual([
        {
          type: "turn_usage",
          turnId: "turn_checkpoint",
          usage: { inputTokens: 1_000_000, outputTokens: 1_000 },
        },
        {
          type: "turn_completed",
          turnId: "turn_checkpoint",
          outcome: "interrupted",
          usage: { inputTokens: 1_000_000, outputTokens: 1_000 },
        },
      ])
      await expect(
        savedRuntime?.checkpointUsage({
          inputTokens: 2_000_000,
          outputTokens: 2_000,
        }),
      ).rejects.toThrow("Turn execution is no longer active")
    } finally {
      releaseFlush.resolve()
      await manager.shutdown()
    }
  })

  it("drains an admitted tool result queued behind usage before interruption completes", async () => {
    const store = new MemoryThreadStore()
    const entered = deferred<TestTurnRuntime>()
    const flushStarted = deferred<void>()
    const releaseFlush = deferred<void>()
    const hardAborted = deferred<void>()
    const manager = createManager(
      {
        async run(runtime) {
          entered.resolve(runtime)
          await hardAborted.promise
        },
        abort() {
          hardAborted.resolve()
        },
      },
      store,
    )
    try {
      const thread = await manager.createThread()
      await thread.startIfIdle({
        submissionId: "turn_drain",
        content: createUserInput("run"),
      })
      const runtime = await entered.promise
      store.flushStarted = () => flushStarted.resolve()
      store.flushBarrier = releaseFlush.promise
      const usage = runtime.checkpointUsage({ inputTokens: 5, outputTokens: 2 })
      await flushStarted.promise
      const response = {
        id: "result_drained",
        turnId: "turn_drain",
        createdAt: "2026-10-08T00:00:00.000Z",
        item: {
          role: "tool" as const,
          toolCallId: "call_drained",
          content: [{ type: "text" as const, text: "file changed" }],
        },
      }
      const completion = {
        type: "dynamic_tool_call" as const,
        itemId: "tool_drained",
        toolCallId: "call_drained",
        name: "write_file",
        input: {},
        requiresPermission: false,
        resultItemId: response.id,
        content: { kind: "text" as const, text: "file changed" },
      }
      const committed = runtime.recordToolResult(response, completion).then(
        () => "committed",
        (error: unknown) => error,
      )
      await thread.interrupt("stop")
      await hardAborted.promise
      // Let finalization begin while both accepted mutations remain queued.
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(thread.status).toBe(SessionStatus.Active)
      releaseFlush.resolve()
      await usage
      expect(await committed).toBe("committed")
      await nextEventOfType(thread, "turn.interrupted")
      const items =
        (await store.readThread(thread.id))?.rollout.map(({ item }) => item) ??
        []
      expect(items.slice(-4)).toEqual([
        { type: "response_item", item: response },
        { type: "item_completed", turnId: "turn_drain", item: completion },
        expect.objectContaining({
          type: "response_item",
          item: expect.objectContaining({
            item: expect.objectContaining({ role: "developer" }),
          }),
        }),
        {
          type: "turn_completed",
          turnId: "turn_drain",
          outcome: "interrupted",
          usage: { inputTokens: 5, outputTokens: 2 },
        },
      ])
      expect(thread.snapshot().context.history.at(-2)).toEqual(response)
      await expect(
        runtime.recordToolResult(response, completion),
      ).rejects.toThrow("no longer active")
    } finally {
      releaseFlush.resolve()
      await manager.shutdown()
    }
  })

  it("rejects a failed usage flush before the processor can start its next request", async () => {
    const store = new MemoryThreadStore()
    const errors: unknown[] = []
    let proceeded = false
    const manager = new ThreadManager({
      store,
      onPersistenceError: (error) => errors.push(error),
      createTurnProcessor: () =>
        withPreparation({
          async run(runtime) {
            store.failNextFlush = true
            await runtime.checkpointUsage({
              inputTokens: 100,
              outputTokens: 20,
            })
            proceeded = true
          },
        }),
    })
    try {
      const thread = await manager.createThread()
      await thread.startIfIdle({
        content: inputFixture([{ type: "text" as const, text: "run" }]),
      })
      await nextEventOfType(thread, "turn.failed")
      expect(proceeded).toBe(false)
      expect(errors).toHaveLength(1)
      expect(thread.agentStatus).toEqual({ errored: "flush failed" })
    } finally {
      await manager.shutdown()
    }
  })

  it("awaits installation listeners before exposing an actor for admission", async () => {
    const manager = createManager({ run: async () => undefined })
    const installing = deferred<string>()
    const attached = deferred<void>()
    const unsubscribe = manager.subscribeThreadInstalled(async (thread) => {
      installing.resolve(thread.id)
      await attached.promise
    })
    try {
      const created = manager.createThread()
      const threadId = await installing.promise
      expect(manager.getThread(threadId)).toBeUndefined()
      expect(manager.residentThreadCount).toBe(0)
      attached.resolve()
      const thread = await created
      expect(manager.getThread(threadId)).toBe(thread)
      unsubscribe()
      await manager.closeThread(threadId)
      expect(await manager.resumeThread(threadId)).not.toBe(thread)
    } finally {
      attached.resolve()
      unsubscribe()
      await manager.shutdown()
    }
  })

  it("preserves stored history and releases an actor when its installation listener fails", async () => {
    const store = new MemoryThreadStore()
    let disposed = 0
    const manager = createManager(
      {
        run: async () => undefined,
        dispose() {
          disposed += 1
        },
      },
      store,
    )
    const thread = await manager.createThread()
    await manager.closeThread(thread.id)
    const unsubscribe = manager.subscribeThreadInstalled(async () => {
      throw new Error("listener attachment failed")
    })
    try {
      await expect(manager.resumeThread(thread.id)).rejects.toThrow(
        "listener attachment failed",
      )
      expect(manager.getThread(thread.id)).toBeUndefined()
      expect(disposed).toBe(2)
      expect(await store.readThread(thread.id)).toBeDefined()
      unsubscribe()
      expect(await manager.resumeThread(thread.id)).toBeDefined()
    } finally {
      unsubscribe()
      await manager.shutdown()
    }
  })

  it("an explicit fork after a revert remains a separate session", async () => {
    const store = new MemoryThreadStore()
    const manager = createManager({ run: async () => undefined }, store)
    const original = await manager.createThread()
    await original.startIfIdle({
      submissionId: "turn_original",
      content: inputFixture([{ type: "text" as const, text: "original" }]),
    })
    await nextEventOfType(original, "turn.completed")
    const { thread: edited } = await manager.revertThread({
      threadId: original.id,
      beforeTurnId: "turn_original",
    })
    expect(edited.id).toBe(original.id)
    expect(edited).not.toBe(original)
    await edited.startIfIdle({
      submissionId: "turn_edited",
      content: inputFixture([{ type: "text" as const, text: "edited" }]),
    })
    await nextEventOfType(edited, "turn.completed")
    const { thread: fork } = await manager.forkThread({
      sourceThreadId: edited.id,
      beforeTurnId: "turn_edited",
    })
    const ids = (await store.listThreads({ view: "sessions" })).threads.map(
      (thread) => thread.id,
    )
    expect(ids).toHaveLength(2)
    expect(ids).toContain(edited.id)
    expect(ids).toContain(fork.id)
    expect(fork.id).not.toBe(original.id)
    expect(fork.snapshot().metadata.previousRolloutId).toBeUndefined()
    await manager.shutdown()
  })

  it("removes a newly created Thread when async processor setup fails", async () => {
    const store = new MemoryThreadStore()
    const manager = new ThreadManager({
      store,
      async createTurnProcessor() {
        throw new Error("processor setup failed")
      },
    })

    await expect(manager.createThread()).rejects.toThrow(
      "processor setup failed",
    )
    await expect(store.listThreads()).resolves.toMatchObject({ threads: [] })
    await manager.shutdown()
  })

  it("closes a live Session without deleting its resumable rollout", async () => {
    const store = new MemoryThreadStore()
    const manager = createManager({ run: async () => undefined }, store)
    const thread = await manager.createThread()
    await thread.startIfIdle({
      submissionId: "turn_before_close",
      content: inputFixture([{ type: "text" as const, text: "persist me" }]),
    })
    await nextEventOfType(thread, "turn.completed")

    expect(await manager.closeThread(thread.id)).toBe(true)
    expect(manager.residentThreadCount).toBe(0)
    expect(await store.readThread(thread.id)).toBeDefined()

    const resumed = await manager.resumeThread(thread.id)
    expect(resumed?.snapshot().context.history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          item: expect.objectContaining({ role: "user" }),
        }),
      ]),
    )
    await manager.shutdown()
  })

  it("evicts the least recently used completed subagent runtime", async () => {
    const store = new MemoryThreadStore()
    const manager = new ThreadManager({
      store,
      maxResidentSubagentThreads: 1,
      createTurnProcessor: () =>
        withPreparation({ run: async () => undefined }),
    })
    const root = await manager.createThread()
    const first = await manager.createThread(subagentInput(root.id, "first"))
    await first.startIfIdle({
      submissionId: "turn_first_child",
      content: inputFixture([{ type: "text" as const, text: "finish" }]),
    })
    await nextEventOfType(first, "turn.completed")
    const second = await manager.createThread(subagentInput(root.id, "second"))

    await waitForValue(() =>
      manager.getThread(first.id) === undefined ? true : undefined,
    )
    expect(manager.getThread(second.id)).toBe(second)
    expect(await store.readThread(first.id)).toBeDefined()
    expect(manager.residentThreadCount).toBe(2)
    await manager.shutdown()
  })

  it("does not count user forks as resident subagents", async () => {
    const manager = new ThreadManager({
      store: new MemoryThreadStore(),
      maxResidentSubagentThreads: 1,
      createTurnProcessor: () =>
        withPreparation({ run: async () => undefined }),
    })
    const root = await manager.createThread()
    const firstFork = await manager.createThread({ parentThreadId: root.id })
    await firstFork.startIfIdle({
      content: inputFixture([{ type: "text" as const, text: "done" }]),
    })
    await nextEventOfType(firstFork, "turn.completed")
    const secondFork = await manager.createThread({ parentThreadId: root.id })
    await Promise.resolve()

    expect(manager.getThread(firstFork.id)).toBe(firstFork)
    expect(manager.getThread(secondFork.id)).toBe(secondFork)
    expect(manager.residentThreadCount).toBe(3)
    await manager.shutdown()
  })

  it("rechecks the resident cap when concurrent subagents become idle", async () => {
    const release = deferred<void>()
    const manager = new ThreadManager({
      store: new MemoryThreadStore(),
      maxResidentSubagentThreads: 1,
      createTurnProcessor: () =>
        withPreparation({
          async run() {
            await release.promise
          },
        }),
    })
    const root = await manager.createThread()
    const first = await manager.createThread(subagentInput(root.id, "first"))
    const second = await manager.createThread(subagentInput(root.id, "second"))
    await first.startIfIdle({
      content: inputFixture([{ type: "text" as const, text: "first" }]),
    })
    await second.startIfIdle({
      content: inputFixture([{ type: "text" as const, text: "second" }]),
    })

    release.resolve()
    await nextEventOfType(first, "turn.completed")
    await nextEventOfType(second, "turn.completed")
    await waitForValue(() =>
      manager.residentThreadCount === 2 ? true : undefined,
    )

    expect(
      [first.id, second.id].filter(
        (threadId) => manager.getThread(threadId) !== undefined,
      ),
    ).toHaveLength(1)
    await manager.shutdown()
  })

  it("keeps a reused subagent running while older eviction candidates finish disposal", async () => {
    const finishes = new Map(
      ["blocker", "first", "second", "third"].map((name) => [
        name,
        deferred<void>(),
      ]),
    )
    const blockerDisposing = deferred<void>()
    const releaseBlocker = deferred<void>()
    const firstDisposing = deferred<void>()
    const releaseFirst = deferred<void>()
    const reuseStarted = deferred<void>()
    const finishReuse = deferred<void>()
    let reusedSignal: AbortSignal | undefined
    const manager = new ThreadManager({
      store: new MemoryThreadStore(),
      maxResidentSubagentThreads: 1,
      createTurnProcessor: (stored) =>
        withPreparation({
          async run(_runtime, input, control) {
            if (input.submissionId === "reused") {
              reusedSignal = control.signal
              reuseStarted.resolve()
              await finishReuse.promise
            } else {
              await finishes.get(stored.metadata.title ?? "")?.promise
            }
          },
          async dispose() {
            if (stored.metadata.title === "blocker") {
              blockerDisposing.resolve()
              await releaseBlocker.promise
            } else if (stored.metadata.title === "first") {
              firstDisposing.resolve()
              await releaseFirst.promise
            }
          },
        }),
    })
    try {
      const root = await manager.createThread()
      const children = new Map<string, AgentThread>()
      for (const name of finishes.keys()) {
        const child = await manager.createThread({
          ...subagentInput(root.id, name),
          title: name,
        })
        children.set(name, child)
        await child.startIfIdle({ content: createUserInput(name) })
      }
      finishes.get("blocker")?.resolve()
      await blockerDisposing.promise
      for (const name of ["first", "second", "third"]) {
        finishes.get(name)?.resolve()
        const child = children.get(name)
        if (!child) throw new Error("Missing child")
        await nextEventOfType(child, "turn.completed")
      }
      await waitForValue(() =>
        [...children.values()].every((thread) => thread.status === "idle")
          ? true
          : undefined,
      )
      releaseBlocker.resolve()
      await firstDisposing.promise
      const reused = children.get("second")
      const third = children.get("third")
      if (!reused || !third) throw new Error("Missing child")
      expect(
        await reused.startIfIdle({
          submissionId: "reused",
          content: createUserInput("continue"),
        }),
      ).toMatchObject({ type: "started" })
      await reuseStarted.promise
      releaseFirst.resolve()
      await waitForValue(() =>
        manager.getThread(third.id) === undefined || reusedSignal?.aborted
          ? true
          : undefined,
      )
      expect(reusedSignal?.aborted).toBe(false)
      expect(manager.getThread(reused.id)).toBe(reused)
      expect(reused.status).toBe(SessionStatus.Active)
      expect(manager.residentThreadCount).toBe(2)
    } finally {
      for (const finish of finishes.values()) finish.resolve()
      releaseBlocker.resolve()
      releaseFirst.resolve()
      finishReuse.resolve()
      await manager.shutdown()
    }
  })

  it("applies the resident subagent cap independently to each root", async () => {
    const manager = new ThreadManager({
      store: new MemoryThreadStore(),
      maxResidentSubagentThreads: 1,
      createTurnProcessor: () =>
        withPreparation({ run: async () => undefined }),
    })
    const firstRoot = await manager.createThread()
    const secondRoot = await manager.createThread()
    const firstChild = await manager.createThread(
      subagentInput(firstRoot.id, "first"),
    )
    const secondChild = await manager.createThread(
      subagentInput(secondRoot.id, "second"),
    )

    expect(manager.getThread(firstChild.id)).toBe(firstChild)
    expect(manager.getThread(secondChild.id)).toBe(secondChild)
    expect(manager.residentThreadCount).toBe(4)
    await manager.shutdown()
  })

  it("lets close win against an in-progress resume", async () => {
    const store = new MemoryThreadStore()
    const manager = createManager({ run: async () => undefined }, store)
    const thread = await manager.createThread()
    await manager.closeThread(thread.id)
    const releaseResume = deferred<void>()
    store.resumeBarrier = releaseResume.promise

    const resumed = manager.resumeThread(thread.id)
    const closed = manager.closeThread(thread.id)
    releaseResume.resolve()

    await expect(resumed).rejects.toThrow("closed while resuming")
    await expect(closed).resolves.toBe(true)
    expect(manager.getThread(thread.id)).toBeUndefined()
    store.resumeBarrier = undefined
    await expect(manager.resumeThread(thread.id)).resolves.toBeDefined()
    await manager.shutdown()
  })

  it("reports active Turn ownership synchronously enough for shutdown", async () => {
    const mayFinish = deferred<void>()
    const counts: number[] = []
    const manager = createManager({
      async run() {
        await mayFinish.promise
      },
    })
    const unsubscribe = manager.subscribeRunningTurnCount((count) => {
      counts.push(count)
    })
    const thread = await manager.createThread()

    await thread.startIfIdle({
      content: inputFixture([{ type: "text" as const, text: "run" }]),
    })
    expect(manager.runningTurnCount).toBe(1)

    mayFinish.resolve()
    await nextEventOfType(thread, "turn.completed")
    expect(manager.runningTurnCount).toBe(0)
    expect(counts).toContain(0)

    unsubscribe()
    await manager.shutdown()
  })

  it("routes turn input atomically as Started, Steered, or NotSubmitted", async () => {
    const mayFinish = deferred<void>()
    const steering: string[] = []
    const manager = createManager({
      async run(_session, _input, control) {
        await mayFinish.promise
        steering.push(
          ...control
            .takeSteering()
            .map((item) => inputContentText(item.content)),
        )
      },
    })
    const thread = await manager.createThread()
    expect(thread.agentStatus).toBe("pending_init")

    const started = await thread.startIfIdle({
      submissionId: "turn_first",
      content: inputFixture([{ type: "text" as const, text: "first" }]),
    })
    expect(started).toEqual({
      type: "started",
      turnId: "turn_first",
      inputItemId: expect.any(String),
    })
    expect(thread.agentStatus).toBe("running")
    expect(
      await thread.startIfIdle({
        content: inputFixture([
          { type: "text" as const, text: "must not queue" },
        ]),
      }),
    ).toEqual({ type: "not_submitted", reason: "not_idle" })
    expect(
      await thread.steer(
        {
          content: inputFixture([{ type: "text" as const, text: "wrong" }]),
        },
        "turn_previous",
      ),
    ).toEqual({ type: "not_submitted", reason: "turn_mismatch" })
    expect(
      await thread.steer(
        {
          content: inputFixture([
            { type: "text" as const, text: "correction one" },
          ]),
        },
        "turn_first",
      ),
    ).toEqual({ type: "steered", turnId: "turn_first" })
    expect(
      await thread.steer(
        {
          content: inputFixture([
            { type: "text" as const, text: "correction two" },
          ]),
        },
        "turn_first",
      ),
    ).toEqual({ type: "steered", turnId: "turn_first" })

    mayFinish.resolve()
    await nextEventOfType(thread, "turn.completed")
    expect(steering).toEqual(["correction one", "correction two"])
    expect(thread.status).toBe(SessionStatus.Idle)
    expect(thread.agentStatus).toEqual({ completed: null })
    await manager.shutdown()
  })

  it("rejects steering once the active task has atomically closed its input", async () => {
    const closed = deferred<void>()
    const mayFinish = deferred<void>()
    const manager = createManager({
      async run(_runtime, _input, control) {
        expect(control.takeSteeringOrComplete()).toEqual({ type: "complete" })
        closed.resolve()
        await mayFinish.promise
      },
    })
    const thread = await manager.createThread()
    await thread.startIfIdle({
      submissionId: "turn_closing",
      content: inputFixture([{ type: "text" as const, text: "run" }]),
    })
    await closed.promise

    await expect(
      thread.steer(
        {
          content: inputFixture([{ type: "text" as const, text: "too late" }]),
        },
        "turn_closing",
      ),
    ).resolves.toEqual({ type: "not_submitted", reason: "no_active_turn" })

    mayFinish.resolve()
    await nextEventOfType(thread, "turn.completed")
    await manager.shutdown()
  })

  it("deduplicates durable submissions and compares cancellation inside the actor", async () => {
    const mayFinish = deferred<void>()
    const store = new MemoryThreadStore()
    const manager = createManager(
      {
        async run() {
          await mayFinish.promise
        },
      },
      store,
    )
    const thread = await manager.createThread()
    const input = {
      source: "agent" as const,
      submissionId: "turn_idempotent",
      content: inputFixture([{ type: "text" as const, text: "once" }]),
    }
    expect(await thread.startIfIdle(input)).toEqual({
      type: "started",
      turnId: "turn_idempotent",
      inputItemId: expect.any(String),
    })
    // The dedupe entry is registered at acceptance; the context record lands
    // with the background recording.
    const inputItemId = await waitForValue(
      () => thread.snapshot().context.history[0]?.id,
    )
    expect(await thread.startIfIdle(input)).toEqual({
      type: "replayed",
      turnId: "turn_idempotent",
      inputItemId,
    })
    expect(
      await thread.startIfIdle({
        ...input,
        content: inputFixture([{ type: "text" as const, text: "different" }]),
      }),
    ).toEqual({ type: "not_submitted", reason: "request_conflict" })
    expect(await thread.interruptTurn("turn_other")).toBe(false)
    expect(await thread.interruptTurn("turn_idempotent", "cancelled")).toBe(
      true,
    )
    mayFinish.resolve()
    await nextEventOfType(thread, "turn.interrupted")
    await manager.shutdown()

    const resumedManager = createManager({ run: async () => undefined }, store)
    const resumed = await resumedManager.resumeThread(thread.id)
    expect(await resumed?.startIfIdle(input)).toEqual({
      type: "replayed",
      turnId: "turn_idempotent",
      inputItemId,
    })
    await resumedManager.shutdown()
    mayFinish.resolve()
  })

  it("does not admit or mutate a Turn when preparation fails", async () => {
    const store = new MemoryThreadStore()
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () => ({
        createTask() {
          throw new Error("configuration unavailable")
        },
      }),
    })
    const thread = await manager.createThread()

    await expect(
      thread.startIfIdle({
        content: inputFixture([
          { type: "text" as const, text: "must not persist" },
        ]),
      }),
    ).rejects.toThrow("configuration unavailable")
    expect(thread.status).toBe(SessionStatus.Idle)
    expect(thread.agentStatus).toEqual({
      errored: "configuration unavailable",
    })
    expect(thread.snapshot()).toMatchObject({
      context: { history: [] },
    })
    expect(thread.snapshot().configuration).toBeUndefined()
    expect(
      (await store.readThread(thread.id))?.rollout.map(
        (entry) => entry.item.type,
      ),
    ).toEqual(["session_meta", "agent_status"])
    await manager.shutdown()

    const resumedManager = createManager({ run: async () => undefined }, store)
    const resumed = await resumedManager.resumeThread(thread.id)
    expect(resumed?.agentStatus).toEqual({
      errored: "configuration unavailable",
    })
    await resumedManager.shutdown()
  })

  it("survives synchronous processor failures and reports aborts as interruption", async () => {
    let call = 0
    const manager = createManager({
      run(_session, _input, control) {
        call += 1
        if (call === 1) throw new Error("sync failure")
        return new Promise((_resolve, reject) => {
          control.signal.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"))
          })
        })
      },
    })
    const thread = await manager.createThread()

    await thread.startIfIdle({
      content: inputFixture([{ type: "text" as const, text: "fail" }]),
    })
    expect(await nextEventOfType(thread, "session.error")).toMatchObject({
      message: "sync failure",
    })
    expect(thread.status).toBe(SessionStatus.Idle)
    expect(thread.agentStatus).toEqual({ errored: "sync failure" })

    await thread.startIfIdle({
      submissionId: "turn_abort",
      content: inputFixture([{ type: "text" as const, text: "abort" }]),
    })
    await thread.interrupt("user_cancelled")
    expect(await nextEventOfType(thread, "turn.interrupted")).toMatchObject({
      reason: "user_cancelled",
    })
    expect(thread.status).toBe(SessionStatus.Idle)
    expect(thread.agentStatus).toBe("interrupted")
    await manager.shutdown()
  })

  it("retains execution ownership until an uncooperative task actually stops", async () => {
    let lateWrite: Promise<void> | undefined
    let lateToolWrite: Promise<void> | undefined
    let abortCalls = 0
    const never = deferred<void>()
    const running = deferred<void>()
    const manager = createManager({
      async run(runtime) {
        running.resolve()
        await never.promise
        lateWrite = runtime.recordConversationItems([])
        lateToolWrite = runtime.recordToolResult(
          {
            id: "late_result",
            turnId: "turn_stuck",
            createdAt: new Date().toISOString(),
            item: {
              role: "tool",
              toolCallId: "late_call",
              content: [{ type: "text", text: "late" }],
            },
          },
          {
            type: "dynamic_tool_call",
            itemId: "late_tool",
            toolCallId: "late_call",
            name: "late",
            input: {},
            requiresPermission: false,
            resultItemId: "late_result",
            content: { kind: "text", text: "late" },
          },
        )
      },
      abort() {
        abortCalls += 1
      },
    })
    const thread = await manager.createThread()
    await thread.startIfIdle({
      submissionId: "turn_stuck",
      content: inputFixture([{ type: "text" as const, text: "stuck" }]),
    })
    await running.promise

    await thread.interrupt("forced")
    await expect.poll(() => abortCalls).toBe(1)
    expect(thread.status).toBe(SessionStatus.Active)
    expect(
      await thread.startIfIdle({ content: createUserInput("next") }),
    ).toEqual({ type: "not_submitted", reason: "not_idle" })
    // Cancellation cannot detach the running task or prove its effects stopped.
    never.resolve()
    await nextEventOfType(thread, "turn.interrupted")
    expect(thread.status).toBe(SessionStatus.Idle)
    await expect(lateWrite).rejects.toThrow("no longer active")
    // Tool results may drain during stopping, before the single terminal event.
    await expect(lateToolWrite).resolves.toBeUndefined()
    await manager.shutdown()
  })

  it("keeps a cleanup failure observable without releasing execution ownership", async () => {
    const never = deferred<void>()
    const running = deferred<void>()
    const manager = createManager({
      run: async () => {
        running.resolve()
        return never.promise
      },
      abort() {
        throw new Error("kill failed")
      },
    })
    const thread = await manager.createThread()
    await thread.startIfIdle({
      submissionId: "turn_abort_throws",
      content: inputFixture([{ type: "text" as const, text: "stuck" }]),
    })
    await running.promise

    await thread.interrupt("forced")
    expect(await nextEventOfType(thread, "session.error")).toMatchObject({
      operation: "interrupt",
      message: "kill failed",
    })
    never.resolve()
    await expect
      .poll(() => thread.agentStatus)
      .toEqual({
        errored: "Task resource cleanup failed; the Session remains occupied.",
      })
    expect(thread.status).toBe(SessionStatus.Active)
    expect(
      await thread.startIfIdle({ content: createUserInput("next") }),
    ).toEqual({ type: "not_submitted", reason: "not_idle" })
    await expect(manager.shutdown()).rejects.toThrow("kill failed")
  })

  it("acknowledges at routing, then records the input and TurnStart fence before sampling", async () => {
    const store = new MemoryThreadStore()
    const mayFinish = deferred<void>()
    let rolloutAtSampling: readonly string[] | undefined
    const manager = createManager(
      {
        run: async () => {
          rolloutAtSampling = (await store.readThread(thread.id))?.rollout.map(
            (entry) => entry.item.type,
          )
          await mayFinish.promise
        },
      },
      store,
    )
    const thread = await manager.createThread()

    expect(
      await thread.startIfIdle({
        submissionId: "turn_durable",
        content: inputFixture([{ type: "text" as const, text: "durable" }]),
      }),
    ).toEqual({
      type: "started",
      turnId: "turn_durable",
      inputItemId: expect.any(String),
    })

    // The acknowledgment comes at routing; the durable fence still lands
    // before the first sampling request.
    await waitForValue(() =>
      rolloutAtSampling === undefined ? undefined : true,
    )
    expect(rolloutAtSampling).toEqual([
      "session_meta",
      "turn_started",
      "turn_context",
      "response_item",
    ])

    mayFinish.resolve()
    await nextEventOfType(thread, "turn.completed")
    expect(
      (await store.readThread(thread.id))?.rollout.at(-1)?.item,
    ).toMatchObject({ type: "turn_completed", outcome: "completed" })
    await manager.shutdown()
  })

  it.each([
    "before",
    "after",
  ] as const)("recovers an accepted input append that fails %s writing", async (failure) => {
    class UncertainInputStore extends MemoryThreadStore {
      failInput = true
      override async appendItems(
        threadId: string,
        items: readonly RolloutItem[],
      ): Promise<import("../../src/core/thread-store.ts").RolloutAppend> {
        const isInput =
          items[0]?.type === "response_item" &&
          items[0].item.id.startsWith("input_")
        if (isInput && this.failInput) {
          this.failInput = false
          if (failure === "before") throw new Error("input append failed")
          await super.appendItems(threadId, items)
          throw new Error("uncertain input append")
        }
        return super.appendItems(threadId, items)
      }
    }
    const store = new UncertainInputStore()
    let sampled = 0
    const manager = createManager(
      {
        run: async () => {
          sampled += 1
        },
      },
      store,
    )
    const thread = await manager.createThread()
    await thread.startIfIdle({
      submissionId: "turn_input_retry",
      content: inputFixture([{ type: "text" as const, text: "record once" }]),
    })
    await nextEventOfType(thread, "turn.completed")
    expect(sampled).toBe(1)
    expect(
      (await store.readThread(thread.id))?.rollout.filter(
        ({ item }) =>
          item.type === "response_item" && item.item.id.startsWith("input_"),
      ),
    ).toHaveLength(1)
    await manager.shutdown()
  })

  it("keeps failed start finalization ahead of a new Turn's admission", async () => {
    const failureRecording = deferred<void>()
    const releaseFailure = deferred<void>()
    const running = deferred<void>()
    const finish = deferred<void>()
    class FailedStartStore extends MemoryThreadStore {
      override async appendItems(
        threadId: string,
        items: readonly RolloutItem[],
      ) {
        if (
          items.some(
            (item) =>
              item.type === "turn_started" &&
              item.turnId === "turn_start_failed",
          )
        ) {
          throw new Error("start could not be stored")
        }
        if (items.some((item) => item.type === "agent_status")) {
          failureRecording.resolve()
          await releaseFailure.promise
        }
        return super.appendItems(threadId, items)
      }
    }
    const manager = createManager(
      {
        async run() {
          running.resolve()
          await finish.promise
        },
      },
      new FailedStartStore(),
    )
    try {
      const thread = await manager.createThread()
      await thread.startIfIdle({
        submissionId: "turn_start_failed",
        content: createUserInput("first"),
      })
      await failureRecording.promise
      expect(
        await thread.steer(
          {
            submissionId: "steer_failed",
            content: createUserInput("followup"),
          },
          "turn_start_failed",
        ),
      ).toEqual({ type: "not_submitted", reason: "no_active_turn" })
      expect(
        await thread.startIfIdle({
          submissionId: "turn_next",
          content: createUserInput("next"),
        }),
      ).toEqual({ type: "not_submitted", reason: "not_idle" })
      releaseFailure.resolve()
      await waitForValue(() =>
        thread.status === SessionStatus.Idle ? true : undefined,
      )
      expect(thread.agentStatus).toEqual({
        errored: "start could not be stored",
      })
      expect(
        await thread.startIfIdle({
          submissionId: "turn_next",
          content: createUserInput("next"),
        }),
      ).toMatchObject({ type: "started" })
      await running.promise
      expect(thread.agentStatus).toBe("running")
      finish.resolve()
      await nextEventOfType(thread, "turn.completed")
    } finally {
      releaseFailure.resolve()
      finish.resolve()
      await manager.shutdown()
    }
  })

  it("waits for an acknowledged Turn's persistence fence before disposing its processor", async () => {
    const store = new MemoryThreadStore()
    const flushStarted = deferred<void>()
    const releaseFlush = deferred<void>()
    store.flushStarted = () => flushStarted.resolve()
    store.flushBarrier = releaseFlush.promise
    let disposed = false
    let startedAfterDisposal = false
    const manager = createManager(
      {
        run: async () => {
          startedAfterDisposal = disposed
        },
        dispose() {
          disposed = true
        },
      },
      store,
    )
    const thread = await manager.createThread()
    await thread.startIfIdle({
      submissionId: "turn_shutdown_fence",
      content: inputFixture([{ type: "text" as const, text: "acknowledged" }]),
    })
    await flushStarted.promise
    const shutdown = manager.shutdown()
    await Promise.resolve()
    expect(disposed).toBe(false)
    releaseFlush.resolve()
    await shutdown
    expect(disposed).toBe(true)
    expect(startedAfterDisposal).toBe(false)
    expect(
      (await store.readThread(thread.id))?.rollout.some(
        (entry) =>
          entry.item.type === "turn_started" &&
          entry.item.turnId === "turn_shutdown_fence",
      ),
    ).toBe(true)
  })

  it("continues sampling when accepted input materialization fails", async () => {
    const store = new MemoryThreadStore()
    let preparations = 0
    let starts = 0
    const persistenceErrors: unknown[] = []
    const manager = new ThreadManager({
      store,
      onPersistenceError: (error) => persistenceErrors.push(error),
      createTurnProcessor: () => {
        const processor = withPreparation({
          run: async () => {
            starts += 1
          },
        })
        return {
          ...processor,
          createTask(snapshot, input) {
            preparations += 1
            return processor.createTask(snapshot, input)
          },
        }
      },
    })
    const thread = await manager.createThread()
    const input = {
      submissionId: "turn_retry_fence",
      content: inputFixture([{ type: "text" as const, text: "send once" }]),
    }
    store.failNextFlush = true

    // The accepted input is already in model history. A failed materialization
    // reports a warning while the Turn continues and completion retries flush.
    expect(await thread.startIfIdle(input)).toEqual({
      type: "started",
      turnId: input.submissionId,
      inputItemId: expect.any(String),
    })
    await nextEventOfType(thread, "turn.completed")
    expect(persistenceErrors).toEqual([expect.any(Error)])
    expect(starts).toBe(1)
    expect(thread.status).toBe(SessionStatus.Idle)

    // Human sends never replay a previous request; an explicit resend uses a new ID.
    expect(await thread.startIfIdle(input)).toEqual({
      type: "not_submitted",
      reason: "request_conflict",
    })
    expect(
      await thread.startIfIdle({
        submissionId: "turn_other",
        content: inputFixture([{ type: "text" as const, text: "different" }]),
      }),
    ).toEqual({
      type: "started",
      turnId: "turn_other",
      inputItemId: expect.any(String),
    })
    await nextEventOfType(thread, "turn.completed")
    expect(preparations).toBe(2)
    expect(starts).toBe(2)
    expect(
      (await store.readThread(thread.id))?.rollout.filter(
        (entry) => entry.item.type === "response_item",
      ),
    ).toHaveLength(2)
    await manager.shutdown()
  })

  it("recovers an uncertain first append inline without duplicating the admitted Turn", async () => {
    const store = new MemoryThreadStore()
    let starts = 0
    let preparations = 0
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () => {
        const processor = withPreparation({
          run: async () => {
            starts += 1
          },
        })
        return {
          ...processor,
          createTask(snapshot, input) {
            preparations += 1
            return processor.createTask(snapshot, input)
          },
        }
      },
    })
    const thread = await manager.createThread()
    const input = {
      submissionId: "turn_uncertain_append",
      content: inputFixture([{ type: "text" as const, text: "only once" }]),
    }
    store.failNextAppend = true
    // The recording drains, detects the uncertain append, and lands the batch
    // inline instead of rejecting the admission.
    expect(await thread.startIfIdle(input)).toEqual({
      type: "started",
      turnId: input.submissionId,
      inputItemId: expect.any(String),
    })
    await nextEventOfType(thread, "turn.completed")
    expect(preparations).toBe(1)
    expect(starts).toBe(1)
    const items = (await store.readThread(thread.id))?.rollout.map(
      (record) => record.item.type,
    )
    expect(items?.filter((type) => type === "response_item")).toHaveLength(1)
    expect(items?.filter((type) => type === "turn_started")).toHaveLength(1)
    await manager.shutdown()
  })

  it("preserves image attachments in the durable initial user item", async () => {
    const store = new MemoryThreadStore()
    const manager = createManager({ run: async () => undefined }, store)
    const thread = await manager.createThread()

    await thread.startIfIdle({
      submissionId: "turn_image",
      content: inputFixture([
        { type: "text" as const, text: "inspect" },
        {
          type: "image" as const,
          name: "screen.png",
          mediaType: "image/png",
          sizeBytes: 123,
          detail: "original",
          file: { rolloutId: thread.id, path: "attachments/screen.png" },
        },
      ]),
    })
    await nextEventOfType(thread, "turn.completed")

    const stored = await store.readThread(thread.id)
    const input = stored?.rollout.find(
      (entry) => entry.item.type === "response_item",
    )
    expect(input?.item).toMatchObject({
      type: "response_item",
      item: {
        item: {
          role: "user",
          content: [
            {
              type: "image",
              mediaType: "image/png",
              detail: "original",
              file: {
                rolloutId: thread.id,
                path: "attachments/screen.png",
              },
              sizeBytes: 123,
            },
            { type: "text", text: "inspect[Image 1]" },
          ],
        },
      },
    })
    await manager.shutdown()
  })

  it("flushes a buffered terminal item before publishing its event", async () => {
    const store = new MemoryThreadStore()
    const mayFinish = deferred<void>()
    const running = deferred<void>()
    const persistenceErrors: unknown[] = []
    const manager = new ThreadManager({
      store,
      onPersistenceError: (error) => persistenceErrors.push(error),
      createTurnProcessor: () =>
        withPreparation({
          run: async () => {
            running.resolve()
            return mayFinish.promise
          },
        }),
    })
    const thread = await manager.createThread()
    await thread.startIfIdle({
      submissionId: "turn_terminal_retry",
      content: inputFixture([{ type: "text" as const, text: "finish" }]),
    })
    await running.promise

    store.failNextAppend = true
    mayFinish.resolve()
    await nextEventOfType(thread, "turn.completed")

    expect((await store.readThread(thread.id))?.rollout.at(-1)?.item).toEqual({
      type: "turn_completed",
      turnId: "turn_terminal_retry",
      outcome: "completed",
    })
    expect(persistenceErrors).toEqual([expect.any(Error)])
    await manager.shutdown()
  })

  it("keeps the Turn active until its terminal rollout and event are published", async () => {
    const store = new MemoryThreadStore()
    const mayFinish = deferred<void>()
    const terminalFlushStarted = deferred<void>()
    const terminalMayFlush = deferred<void>()
    const manager = createManager({ run: async () => mayFinish.promise }, store)
    const thread = await manager.createThread()
    await thread.startIfIdle({
      submissionId: "turn_terminal_fence",
      content: inputFixture([{ type: "text" as const, text: "finish" }]),
    })
    store.flushStarted = () => terminalFlushStarted.resolve()
    store.flushBarrier = terminalMayFlush.promise

    mayFinish.resolve()
    await terminalFlushStarted.promise
    expect(thread.status).toBe(SessionStatus.Active)
    await expect(
      thread.startIfIdle({
        content: inputFixture([{ type: "text" as const, text: "too early" }]),
      }),
    ).resolves.toEqual({ type: "not_submitted", reason: "not_idle" })

    terminalMayFlush.resolve()
    await nextEventOfType(thread, "turn.completed")
    expect(thread.status).toBe(SessionStatus.Idle)
    await manager.shutdown()
  })

  it("holds a stable fork barrier while later input waits in the mailbox", async () => {
    const firstMayAbort = deferred<void>()
    const forkStarted = deferred<void>()
    const forkMayFinish = deferred<void>()
    const store = new MemoryThreadStore()
    store.prepareForkStarted = () => forkStarted.resolve()
    store.createForkBarrier = forkMayFinish.promise
    const manager = createManager(
      {
        async run(_session, input, control) {
          if (input.submissionId !== "item_cut") return
          if (control.signal.aborted) firstMayAbort.resolve()
          else {
            control.signal.addEventListener("abort", () =>
              firstMayAbort.resolve(),
            )
          }
          await firstMayAbort.promise
        },
      },
      store,
    )
    const source = await manager.createThread()
    await source.startIfIdle({
      submissionId: "item_before",
      content: inputFixture([{ type: "text" as const, text: "before" }]),
    })
    await nextEventOfType(source, "turn.completed")
    await source.startIfIdle({
      submissionId: "item_cut",
      content: inputFixture([{ type: "text" as const, text: "cut" }]),
    })

    const forkPromise = manager.forkThread({
      sourceThreadId: source.id,
      beforeTurnId: "item_cut",
    })
    await forkStarted.promise
    const laterInput = source.startIfIdle({
      submissionId: "item_later",
      content: inputFixture([{ type: "text" as const, text: "later" }]),
    })
    let laterSettled = false
    void laterInput.finally(() => {
      laterSettled = true
    })
    await Promise.resolve()
    expect(laterSettled).toBe(false)
    forkMayFinish.resolve()
    const { thread: fork } = await forkPromise

    expect(fork.snapshot().context.history.map((item) => item.turnId)).toEqual([
      "item_before",
    ])
    expect(await laterInput).toEqual({
      type: "started",
      turnId: "item_later",
      inputItemId: expect.any(String),
    })
    await nextEventOfType(source, "turn.completed")
    expect(source.status).toBe(SessionStatus.Idle)
    await manager.shutdown()
  })

  it("completes teardown and unregisters the Thread when persistence cleanup fails", async () => {
    const store = new MemoryThreadStore()
    const manager = createManager({ run: async () => undefined }, store)
    const thread = await manager.createThread()
    store.failNextFlush = true
    store.failNextShutdown = true

    await thread.shutdownAndWait()

    expect(thread.status).toBe(SessionStatus.Shutdown)
    expect(manager.getThread(thread.id)).toBeUndefined()
    await store.shutdownThread(thread.id)
    await manager.shutdown()
  })

  it("checks idle shutdown after earlier admissions and settles later commands", async () => {
    const finish = deferred<void>()
    const manager = createManager({ run: () => finish.promise })
    try {
      const thread = await manager.createThread()
      const admitted = thread.startIfIdle({ content: createUserInput("work") })
      expect(await thread.shutdownIfIdle()).toBe(false)
      expect((await admitted).type).toBe("started")
      expect(thread.status).toBe(SessionStatus.Active)

      finish.resolve()
      await nextEventOfType(thread, "turn.completed")
      await waitForValue(() =>
        thread.status === SessionStatus.Idle ? true : undefined,
      )
      const closing = thread.shutdownIfIdle()
      expect(thread.shutdownIfIdle()).toBe(closing)
      const late = thread.startIfIdle({ content: createUserInput("late") })
      await expect(late).rejects.toThrow("shutting down")
      expect(await closing).toBe(true)
      expect(thread.status).toBe(SessionStatus.Shutdown)
    } finally {
      finish.resolve()
      await manager.shutdown()
    }
  })

  it("disposes processor-owned live resources during Session shutdown", async () => {
    let disposals = 0
    const manager = createManager({
      run() {},
      dispose() {
        disposals += 1
      },
    })
    const thread = await manager.createThread()

    await thread.shutdownAndWait()

    expect(disposals).toBe(1)
    await manager.shutdown()
    expect(disposals).toBe(1)
  })

  it("isolates throwing persistence observers from teardown", async () => {
    const store = new MemoryThreadStore()
    const manager = new ThreadManager({
      store,
      onPersistenceError() {
        throw new Error("observer failed")
      },
      createTurnProcessor: () =>
        withPreparation({ run: async () => undefined }),
    })
    const thread = await manager.createThread()
    store.failNextFlush = true
    store.failNextShutdown = true

    await thread.shutdownAndWait()

    expect(thread.status).toBe(SessionStatus.Shutdown)
    expect(manager.getThread(thread.id)).toBeUndefined()
  })

  it("serializes resume with manager shutdown and cannot install an orphan", async () => {
    const store = new MemoryThreadStore()
    const creator = createManager({ run: async () => undefined }, store)
    const created = await creator.createThread()
    await creator.shutdown()

    const resumeMayFinish = deferred<void>()
    store.resumeBarrier = resumeMayFinish.promise
    const manager = createManager({ run: async () => undefined }, store)
    const resume = manager.resumeThread(created.id)
    const shutdown = manager.shutdown()
    const concurrentShutdown = manager.shutdown()
    let concurrentShutdownSettled = false
    void concurrentShutdown.finally(() => {
      concurrentShutdownSettled = true
    })
    await Promise.resolve()
    expect(concurrentShutdownSettled).toBe(false)
    resumeMayFinish.resolve()
    await expect(resume).rejects.toThrow("shut down while resuming")
    await Promise.all([shutdown, concurrentShutdown])

    expect(manager.getThread(created.id)).toBeUndefined()
  })

  it("releases a failed fork reservation and leaves no phantom target", async () => {
    const store = new MemoryThreadStore()
    const manager = createManager({ run: async () => undefined }, store)
    const source = await manager.createThread()
    await source.startIfIdle({
      submissionId: "turn_source",
      content: inputFixture([{ type: "text" as const, text: "source" }]),
    })
    await nextEventOfType(source, "turn.completed")
    store.failNextCreateFork = true

    await expect(
      manager.forkThread({
        sourceThreadId: source.id,
        beforeTurnId: "turn_source",
      }),
    ).rejects.toThrow("create fork failed")
    expect((await manager.listThreads()).threads).toHaveLength(1)

    await manager.discardThread(source.id)
    expect(await store.readThread(source.id)).toBeUndefined()
    await manager.shutdown()
  })

  it("deletes a fork rollout when processor setup fails", async () => {
    const store = new MemoryThreadStore()
    let processors = 0
    const manager = new ThreadManager({
      store,
      createTurnProcessor() {
        processors += 1
        if (processors === 2) throw new Error("processor setup failed")
        return withPreparation({ run: async () => undefined })
      },
    })
    const source = await manager.createThread()
    await source.startIfIdle({
      submissionId: "turn_source",
      content: inputFixture([{ type: "text" as const, text: "source" }]),
    })
    await nextEventOfType(source, "turn.completed")

    await expect(
      manager.forkThread({
        sourceThreadId: source.id,
        beforeTurnId: "turn_source",
      }),
    ).rejects.toThrow("processor setup failed")
    expect(
      (await manager.listThreads()).threads.map((thread) => thread.id),
    ).toEqual([source.id])
    await manager.shutdown()
  })

  it("isolates status subscriber exceptions from Turn completion", async () => {
    const manager = createManager({ run: async () => undefined })
    const thread = await manager.createThread()
    thread.subscribeStatus(() => {
      throw new Error("observer failed")
    })

    await thread.startIfIdle({
      content: inputFixture([{ type: "text" as const, text: "run" }]),
    })
    await nextEventOfType(thread, "turn.completed")

    expect(thread.status).toBe(SessionStatus.Idle)
    await manager.shutdown()
  })

  it("does not reuse a previous Turn answer when a follow-up has no assistant text", async () => {
    let call = 0
    const manager = createManager({
      async run(runtime, input) {
        call += 1
        if (call !== 1) return
        await runtime.recordConversationItems([
          {
            id: "message_first_answer",
            turnId: input.submissionId,
            createdAt: new Date().toISOString(),
            item: {
              role: "assistant",
              content: [{ type: "text", text: "first answer" }],
            },
          },
        ])
      },
    })
    const thread = await manager.createThread()
    await thread.startIfIdle({
      submissionId: "turn_with_answer",
      content: inputFixture([{ type: "text" as const, text: "first" }]),
    })
    await nextEventOfType(thread, "turn.completed")
    expect(thread.agentStatus).toEqual({ completed: "first answer" })

    await thread.startIfIdle({
      submissionId: "turn_without_answer",
      content: inputFixture([{ type: "text" as const, text: "second" }]),
    })
    await nextEventOfType(thread, "turn.completed")
    expect(thread.agentStatus).toEqual({ completed: null })
    await manager.shutdown()
  })

  it.each([
    "truncated",
    "refused",
  ] as const)("keeps a %s answer chain complete in live status and replay after compaction", async (reason) => {
    const store = new MemoryThreadStore()
    const completion = {
      reason,
      answerItemIds: ["answer_first", "answer_second"],
    }
    const manager = createManager(
      {
        async run(runtime, input) {
          const assistant = (id: string, text: string) => ({
            id,
            turnId: input.submissionId,
            createdAt: "2026-10-02T00:00:00.000Z",
            item: {
              role: "assistant" as const,
              content: [{ type: "text" as const, text }],
            },
          })
          await runtime.recordConversationItems([
            assistant("progress", "Earlier progress."),
            assistant("answer_first", "Con"),
          ])
          await runtime.checkpointHistory({
            replacement: [],
            summary: "Compacted context.",
            baseHistoryLength: runtime.snapshot().context.history.length,
          })
          await runtime.recordConversationItems([
            assistant("answer_second", "tinuation."),
          ])
          return completion
        },
      },
      store,
    )
    const thread = await manager.createThread()
    await thread.startIfIdle({
      submissionId: "turn_answer",
      content: inputFixture([{ type: "text" as const, text: "answer" }]),
    })
    expect(await nextEventOfType(thread, "turn.completed")).toMatchObject({
      completion,
    })
    expect(thread.agentStatus).toEqual({ completed: "Continuation.", reason })
    expect(
      (await store.readThread(thread.id))?.rollout.at(-1)?.item,
    ).toMatchObject({
      type: "turn_completed",
      outcome: "completed",
      completion,
    })
    await manager.shutdown()
    const resumedManager = createManager({ run() {} }, store)
    const resumed = await resumedManager.resumeThread(thread.id)
    expect(resumed?.agentStatus).toEqual({ completed: "Continuation.", reason })
    await resumedManager.shutdown()
  })

  it("an explicit empty answer suppresses earlier text in the same Turn", async () => {
    const store = new MemoryThreadStore()
    const manager = createManager(
      {
        async run(runtime, input) {
          await runtime.recordConversationItems([
            {
              id: "progress_only",
              turnId: input.submissionId,
              createdAt: "2026-10-02T00:00:00.000Z",
              item: {
                role: "assistant",
                content: [{ type: "text", text: "Earlier progress." }],
              },
            },
          ])
          return { answerItemIds: [] }
        },
      },
      store,
    )
    const thread = await manager.createThread()
    await thread.startIfIdle({
      content: inputFixture([{ type: "text" as const, text: "run" }]),
    })
    await nextEventOfType(thread, "turn.completed")
    expect(thread.agentStatus).toEqual({ completed: null })
    await manager.shutdown()
    const resumedManager = createManager({ run() {} }, store)
    expect((await resumedManager.resumeThread(thread.id))?.agentStatus).toEqual(
      { completed: null },
    )
    await resumedManager.shutdown()
  })

  it("deduplicates a stable agent message after its first flush fails", async () => {
    const store = new MemoryThreadStore()
    const manager = createManager({ run() {} }, store)
    const thread = await manager.createThread()
    store.failNextFlush = true

    await expect(
      thread.deliverAgentMessage("agent_message_stable", "retry-safe"),
    ).rejects.toThrow("flush failed")
    await thread.deliverAgentMessage("agent_message_stable", "retry-safe")

    const stored = await store.readThread(thread.id)
    expect(
      stored?.rollout.filter(
        (record) =>
          record.item.type === "agent_message" &&
          record.item.messageId === "agent_message_stable",
      ),
    ).toHaveLength(1)
    expect(
      stored?.rollout.filter(
        (record) =>
          record.item.type === "agent_message" &&
          record.item.item.id === "agent_message_stable",
      ),
    ).toHaveLength(1)
    await manager.shutdown()
  })

  it("preserves an accepted agent message when compaction follows a failed flush", async () => {
    const snapshotTaken = deferred<void>()
    const releaseCompaction = deferred<void>()
    const store = new MemoryThreadStore()
    const manager = createManager(
      {
        async run(runtime) {
          const snapshot = runtime.snapshot()
          snapshotTaken.resolve()
          await releaseCompaction.promise
          await runtime.checkpointHistory({
            replacement: [],
            summary: "checkpoint",
            baseHistoryLength: snapshot.context.history.length,
          })
        },
      },
      store,
    )
    const thread = await manager.createThread()
    await thread.startIfIdle({
      submissionId: "turn_compaction_race",
      content: inputFixture([{ type: "text" as const, text: "compact" }]),
    })
    await snapshotTaken.promise
    store.failNextFlush = true
    await expect(
      thread.deliverAgentMessage("agent_message_race", "must survive"),
    ).rejects.toThrow("flush failed")
    releaseCompaction.resolve()
    await nextEventOfType(thread, "turn.completed")
    await manager.shutdown()

    const resumedManager = createManager({ run() {} }, store)
    const resumed = await resumedManager.resumeThread(thread.id)
    expect(
      resumed
        ?.snapshot()
        .context.history.some((message) => message.id === "agent_message_race"),
    ).toBe(true)
    await resumedManager.shutdown()
  })
})

function createManager(
  processor: TestProcessor,
  store: MemoryThreadStore = new MemoryThreadStore(),
): ThreadManager {
  return new ThreadManager({
    store,
    createTurnProcessor: () => withPreparation(processor),
  })
}

async function waitForValue<T>(read: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 2_000
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() >= deadline) throw new Error("Timed out waiting for value.")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function subagentInput(rootThreadId: string, taskName: string) {
  return {
    parentThreadId: rootThreadId,
    metadata: {
      agent: {
        version: 1,
        kind: "subagent",
        rootThreadId,
        parentThreadId: rootThreadId,
        taskName,
        path: taskName,
        agentType: "general",
        depth: 1,
      },
    },
  }
}

type TestProcessor = {
  run(
    runtime: TestTurnRuntime,
    input: TurnInput,
    control: TurnControl,
    // biome-ignore lint/suspicious/noConfusingVoidType: Test processors may complete synchronously without metadata.
  ): Promise<import("../../src/core/session.ts").TurnCompletion | void> | void
  abort?(): void
  dispose?(): void | Promise<void>
}

function withPreparation(processor: TestProcessor): SessionTaskRunner {
  return {
    dispose: () => processor.dispose?.(),
    createTask(_snapshot, input) {
      const selection = { provider: "faux", model: "scripted" }
      const context = {
        turnId: input.submissionId,
        selection,
        configuration: SessionConfiguration.create({
          selection,
          workspaceRoot: "/workspace",
          enabledTools: [],
          approvalPolicy: "always_approve",
          promptCacheKey: input.submissionId,
        }).snapshot,
      }
      return {
        async run(session, execution) {
          await session.beginExecution(execution, context)
          await session.recordInitialInput(execution)
          const completion = await processor.run(
            bindExecution(session, execution),
            input,
            {
              signal: execution.signal,
              takeSteering: () => session.takeSteering(execution),
              takeSteeringOrComplete: () =>
                session.takeSteeringOrComplete(execution),
            },
          )
          return completion ?? undefined
        },
        async abort() {
          processor.abort?.()
        },
      }
    },
  }
}

async function nextEventOfType<
  Type extends NonNullable<
    Awaited<
      ReturnType<
        import("../../src/core/agent-thread.ts").AgentThread["nextEvent"]
      >
    >
  >["type"],
>(thread: import("../../src/core/agent-thread.ts").AgentThread, type: Type) {
  for (;;) {
    const event = await thread.nextEvent()
    if (event === undefined) throw new Error(`Session ended before ${type}.`)
    if (event.type === type) return event
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept
    reject = decline
  })
  return { promise, resolve, reject }
}
