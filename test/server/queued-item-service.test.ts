import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { ThreadManager } from "../../src/core/thread-manager.ts"
import { draftToEditorParts } from "../../src/gui/input-draft.ts"
import { createSessionId } from "../../src/kernel/ids.ts"
import { ModelStopReason } from "../../src/runtime/models/model.ts"
import { createToolRegistry } from "../../src/runtime/tools/registry.ts"
import { createTurnProcessor } from "../../src/runtime/turn-processor.ts"
import { InputQueue } from "../../src/server/input-queue.ts"
import {
  MAX_QUEUED_INPUT_TEXT_CHARS,
  QueuedInputTooLargeError,
  QueuedItemService,
} from "../../src/server/queued-item-service.ts"
import { MemoryThreadStore } from "../core/memory-thread-store.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { waitForValue } from "../support/wait-for-value.ts"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()))
})

describe("queued item service", () => {
  it("counts authored text and editor markers against one character budget", async () => {
    const queue = new InputQueue()
    const manager = new ThreadManager({
      store: new MemoryThreadStore(),
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: async function* () {
            yield { type: "cancelled" }
          },
          toolRegistry: createToolRegistry([]),
        }),
    })
    const service = new QueuedItemService({
      queue,
      manager,
      reporter: () => undefined,
    })
    try {
      const image = {
        type: "image" as const,
        name: "image.png",
        mediaType: "image/png" as const,
        sizeBytes: 42,
        file: { rolloutId: "session_one", path: "image.png" },
      }
      const parts = [
        {
          type: "text" as const,
          text: "🦊".repeat(MAX_QUEUED_INPUT_TEXT_CHARS / 2),
        },
        image,
        {
          type: "text" as const,
          text: "x".repeat(MAX_QUEUED_INPUT_TEXT_CHARS / 2 - 9),
        },
      ]
      expect(
        draftToEditorParts(
          service.enqueue("session_one", {
            submissionId: "fits",
            content: inputFixture(parts),
          }).input.content,
        ),
      ).toEqual(parts)
      expect(() =>
        service.enqueue("session_one", {
          submissionId: "too_large",
          content: inputFixture([...parts, { type: "text", text: "!" }]),
        }),
      ).toThrow(QueuedInputTooLargeError)
      expect(
        queue.list("session_one").map((item) => item.input.submissionId),
      ).toEqual(["fits"])
    } finally {
      await service.close()
      await manager.shutdown()
      queue.close()
    }
  })

  it.each([
    "automatic",
    "explicit",
  ])("continues %s dispatch after removing an already accepted queue head", async (mode) => {
    const queue = new InputQueue()
    const seen: string[] = []
    const manager = new ThreadManager({
      store: new MemoryThreadStore(),
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: async function* (request) {
            seen.push(
              request.messages
                .flatMap((message) =>
                  message.role === "user" ? message.content : [],
                )
                .flatMap((block) =>
                  block.type === "text" &&
                  (block.text === "first" || block.text === "next")
                    ? [block.text]
                    : [],
                )
                .at(-1) ?? "",
            )
            yield {
              type: "response",
              response: {
                stopReason: ModelStopReason.EndTurn,
                content: [{ type: "text", text: "done" }],
              },
            }
          },
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const service = new QueuedItemService({
      queue,
      manager,
      reporter: () => undefined,
    })
    try {
      const thread = await manager.createThread({
        workingDirectory: process.cwd(),
        mateId: "mate_test",
        mateRevisionId: "mate_revision_test",
      })
      const first = {
        submissionId: "accepted_before_cleanup",
        content: inputFixture([{ type: "text", text: "first" }]),
      }
      expect((await thread.startIfIdle(first)).type).toBe("started")
      await waitForValue(() => (thread.status === "idle" ? true : undefined))
      // This is the restart/retry window between core acceptance and queue deletion.
      queue.enqueue(thread.id, first)
      queue.enqueue(thread.id, {
        submissionId: "next_input",
        content: inputFixture([{ type: "text", text: "next" }]),
      })
      if (mode === "automatic") service.install(thread)
      else {
        const head = queue.list(thread.id)[0]
        if (head === undefined) throw new Error("Missing queue head.")
        const result = await service.withLock(thread.id, () =>
          service.start(thread, head),
        )
        expect(result.type).toBe("replayed")
      }
      await waitForValue(() =>
        seen.length === 2 && queue.list(thread.id).length === 0
          ? true
          : undefined,
      )
      expect(queue.list(thread.id)).toEqual([])
      expect(seen).toEqual(["first", "next"])
    } finally {
      await service.close()
      await manager.shutdown()
      queue.close()
    }
  })

  it("dispatches a side input whose request ID also occurs in the frozen source", async () => {
    const queue = new InputQueue()
    const store = new MemoryThreadStore()
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: async function* () {
            yield {
              type: "response",
              response: {
                stopReason: ModelStopReason.EndTurn,
                content: [{ type: "text", text: "done" }],
              },
            }
          },
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const service = new QueuedItemService({
      queue,
      manager,
      reporter: () => undefined,
    })
    try {
      const parent = await manager.createThread({
        workingDirectory: process.cwd(),
        mateId: "mate_test",
        mateRevisionId: "mate_revision_test",
      })
      const submissionId = "overlapping_request"
      await parent.startIfIdle({
        submissionId,
        content: inputFixture([{ type: "text", text: "parent input" }]),
      })
      await waitForValue(() => (parent.status === "idle" ? true : undefined))
      const summary = await store.readThreadSummary(parent.id)
      if (!summary?.latestCompletionSeq)
        throw new Error("Missing parent completion")
      const side = await manager.createSideThread({
        threadId: createSessionId(),
        source: {
          threadId: parent.id,
          rolloutId: parent.id,
          throughSeq: summary.latestCompletionSeq,
        },
      })
      const item = service.enqueue(side.id, {
        submissionId,
        content: inputFixture([{ type: "text", text: "side input" }]),
      })
      expect((await service.start(side, item)).type).toBe("started")
      await waitForValue(() => (side.status === "idle" ? true : undefined))
      expect(
        (await store.readThread(side.id))?.rollout.filter(
          (record) =>
            record.threadId === side.id &&
            record.item.type === "turn_started" &&
            record.item.turnId === submissionId,
        ),
      ).toHaveLength(1)
      expect(queue.list(side.id)).toEqual([])
    } finally {
      await service.close()
      await manager.shutdown()
      queue.close()
    }
  })

  it("notices an external SQLite writer and dispatches a loaded idle thread", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-queue-external-"))
    const path = join(root, "queue.sqlite")
    const queue = new InputQueue(path)
    const external = new InputQueue(path)
    const seen: string[] = []
    const manager = new ThreadManager({
      store: new MemoryThreadStore(),
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: async function* (request) {
            const text = request.messages
              .flatMap((message) =>
                message.role === "user" ? message.content : [],
              )
              .flatMap((block) => (block.type === "text" ? [block.text] : []))
              .find((value) => value === "external input")
            if (text !== undefined) seen.push(text)
            yield {
              type: "response",
              response: {
                stopReason: ModelStopReason.EndTurn,
                content: [{ type: "text", text: "done" }],
              },
            }
          },
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const changed: string[] = []
    const service = new QueuedItemService({
      queue,
      manager,
      notifyChanged: (sessionId) => changed.push(sessionId),
      reporter: () => undefined,
    })
    cleanups.push(async () => {
      await manager.shutdown()
      await service.close()
      external.close()
      queue.close()
      await rm(root, { recursive: true, force: true })
    })
    const thread = await manager.createThread({
      workingDirectory: root,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    service.install(thread)
    service.pollExternalChanges()
    const version = queue.changeVersion()
    external.enqueue(thread.id, {
      submissionId: "request_external",
      content: inputFixture([
        { type: "text" as const, text: "external input" },
      ]),
    })
    expect(queue.changeVersion()).toBeGreaterThan(version)
    expect(queue.changesSince(0, [thread.id])).toEqual([
      expect.objectContaining({ sessionId: thread.id }),
    ])

    service.pollExternalChanges()
    expect(changed).toContain(thread.id)
    await waitForValue(() => (seen.length === 1 ? true : undefined))
    expect(seen).toEqual(["external input"])
    expect(queue.list(thread.id)).toEqual([])
  })
})
