import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { SqliteThreadStore } from "../../src/core/sqlite-thread-store.ts"
import { ThreadManager } from "../../src/core/thread-manager.ts"
import type { ModelMessage } from "../../src/kernel/events.ts"
import { createSessionId } from "../../src/kernel/ids.ts"
import { createToolRegistry } from "../../src/runtime/tools/registry.ts"
import { createTurnProcessor } from "../../src/runtime/turn-processor.ts"
import { inputFixture } from "../fixtures/user-input.ts"

const createdAt = "2026-12-01T00:00:00.000Z"
function response(turnId: string, id: string, item: ModelMessage) {
  return {
    type: "response_item" as const,
    item: { id, turnId, createdAt, item },
  }
}

it("restores only successful parent messages as reference data and retains their attachments through promotion and deletion", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-side-history-"))
  let store = await SqliteThreadStore.open(root)
  const open = () =>
    new ThreadManager({
      store,
      createTurnProcessor: () => ({
        createTask() {
          throw new Error("No task expected")
        },
      }),
    })
  let manager = open()
  try {
    const parent = await manager.createThread({
      workingDirectory: root,
      mateId: "mate_test",
      mateRevisionId: "revision_test",
    })
    const file = { rolloutId: parent.id, path: "parent.pdf" }
    await store.withRolloutAssetMutation(parent.id, () =>
      writeFile(join(root, "files", parent.id, "parent.pdf"), "%PDF"),
    )
    await store.appendItems(parent.id, [
      response("failed", "input_failed", {
        role: "user",
        content: [{ type: "text", text: "failed task" }],
      }),
      { type: "turn_completed", turnId: "failed", outcome: "failed" },
      { type: "turn_started", turnId: "ok", inputItemId: "input_ok" },
      response("steer_request", "input_steered", {
        role: "user",
        content: [{ type: "text", text: "clarification in successful turn" }],
      }),
      response("ok", "hidden", {
        role: "developer",
        content: [{ type: "text", text: "old instruction" }],
      }),
      response("ok", "granted", {
        role: "tool",
        toolCallId: "read",
        content: [
          { type: "text", text: "quoted read" },
          {
            type: "document",
            mediaType: "application/pdf",
            name: "parent.pdf",
            sizeBytes: 4,
            file,
          },
        ],
        fileObservations: [{ path: "old.txt", kind: "edit", complete: true }],
      }),
      { type: "turn_completed", turnId: "ok", outcome: "completed" },
    ])
    await store.persistThread(parent.id, "turn_start")
    const source = { threadId: parent.id, rolloutId: parent.id, throughSeq: 8 }
    await store.appendItems(parent.id, [
      response("later", "later_input", {
        role: "user",
        content: [{ type: "text", text: "later task" }],
      }),
      { type: "turn_completed", turnId: "later", outcome: "completed" },
    ])
    // Change the source's active rollout after the user captured the draft.
    // The completed turn and its file are now only on the previous version.
    const { result: reverted } = await manager.revertThread({
      threadId: parent.id,
      beforeTurnId: "ok",
    })
    expect(reverted.thread.metadata.rolloutId).not.toBe(source.rolloutId)
    const input = { threadId: createSessionId(), source }
    const [side, retry] = await Promise.all([
      manager.createSideThread(input),
      manager.createSideThread(input),
    ])
    expect(side).toBe(retry)
    const expected = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: expect.stringContaining("Frozen parent reference"),
          },
          { type: "text", text: "clarification in successful turn" },
        ],
      },
      {
        role: "user",
        content: [
          expect.objectContaining({
            type: "text",
            text: expect.stringContaining("Frozen parent reference"),
          }),
          { type: "text", text: "quoted read" },
          {
            type: "document",
            mediaType: "application/pdf",
            name: "parent.pdf",
            sizeBytes: 4,
            file,
          },
        ],
      },
    ]
    expect(side.snapshot().context.history.map((entry) => entry.item)).toEqual(
      expected,
    )
    expect(
      (await store.readInputAdmissions(side.id, ["failed"]))?.records,
    ).toEqual([])
    expect(
      (await store.readInputAdmissions(parent.id, ["failed"]))?.records.length,
    ).toBe(1)
    expect(side.agentStatus).toBe("pending_init")
    expect(await store.readThreadSummary(side.id)).not.toHaveProperty(
      "latestCompletionSeq",
    )
    expect(
      await store.readCompletedTurns(side.id, { view: "outline", limit: 1 }),
    ).not.toHaveProperty("latestCompletionSeq")
    const nested = await manager.createSideThread({
      threadId: createSessionId(),
      source: { threadId: side.id, rolloutId: side.id, throughSeq: 8 },
    })
    expect(nested.snapshot().metadata.parentThreadId).toBe(parent.id)
    expect(
      nested.snapshot().context.history.map((entry) => entry.item),
    ).toEqual(expected)
    await expect(
      manager.createSideThread({
        ...input,
        source: { ...source, throughSeq: 0 },
      }),
    ).rejects.toMatchObject({ code: "invalid_state" })
    await expect(
      manager.createSideThread({
        threadId: createSessionId(),
        source: { ...source, throughSeq: 3 },
      }),
    ).rejects.toMatchObject({ code: "invalid_argument" })
    await manager.promoteSideThread(side.id)
    expect(manager.getThread(side.id)).toBeUndefined()
    expect(
      (await store.listSideThreadSummaries([parent.id])).map((t) => t.id),
    ).toEqual([nested.id])
    await manager.discardThread(nested.id)
    await manager.discardThread(parent.id)
    await manager.shutdown()
    await store.close()
    store = await SqliteThreadStore.open(root)
    manager = open()
    const resumed = await manager.createSideThread(input)
    expect(resumed.snapshot().metadata.placement).toBeUndefined()
    expect(
      resumed.snapshot().context.history.map((entry) => entry.item),
    ).toEqual(expected)
    expect(
      await readFile(join(root, "files", parent.id, "parent.pdf"), "utf8"),
    ).toBe("%PDF")
    await store.appendItems(side.id, [
      {
        type: "compacted",
        turnId: "side_compact",
        summary: "side summary",
        replacement: [
          {
            id: "summary",
            turnId: "side_compact",
            createdAt,
            item: { role: "compaction", mode: "summary", text: "side summary" },
          },
        ],
      },
    ])
    await manager.closeThread(side.id)
    expect(
      (await manager.resumeThread(side.id))
        ?.snapshot()
        .context.history.map((entry) => entry.item),
    ).toEqual([{ role: "compaction", mode: "summary", text: "side summary" }])
  } finally {
    await manager.shutdown()
    await store.close()
    await rm(root, { recursive: true, force: true })
  }
})

it("forks without interrupting an active parent and defers promotion until the side turn finishes", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-side-active-"))
  const store = await SqliteThreadStore.open(root)
  const manager = new ThreadManager({
    store,
    createTurnProcessor: () =>
      createTurnProcessor({
        toolRegistry: createToolRegistry([]),
        loadProjectInstructions: async () => undefined,
        async *stream(request) {
          if (request.signal && !request.signal.aborted)
            await new Promise<void>((resolve) =>
              request.signal?.addEventListener("abort", () => resolve(), {
                once: true,
              }),
            )
          yield { type: "cancelled" }
        },
      }),
  })
  try {
    const parent = await manager.createThread({
      workingDirectory: root,
      mateId: "mate_test",
      mateRevisionId: "revision_test",
    })
    const source = { threadId: parent.id, rolloutId: parent.id, throughSeq: 0 }
    const side = await manager.createSideThread({
      threadId: createSessionId(),
      source,
    })
    expect(await store.listThreadIds()).toContain(parent.id)
    await parent.startIfIdle({
      submissionId: "parent_turn",
      content: inputFixture([{ type: "text", text: "parent" }]),
    })
    const other = await manager.createSideThread({
      threadId: createSessionId(),
      source,
    })
    expect(other.snapshot().context.history).toEqual([])
    expect(parent.snapshot().activeTurnId).toBe("parent_turn")
    await side.startIfIdle({
      submissionId: "side_turn",
      content: inputFixture([{ type: "text", text: "side" }]),
    })
    await expect(manager.promoteSideThread(side.id)).rejects.toMatchObject({
      code: "invalid_state",
    })
    expect(side.snapshot().activeTurnId).toBe("side_turn")
    const independent = await manager.createSideThread({
      threadId: createSessionId(),
      workingDirectory: root,
    })
    expect(independent.snapshot().metadata.placement).toBeUndefined()
    await expect(
      manager.createSideThread({ threadId: parent.id }),
    ).rejects.toMatchObject({ code: "invalid_state" })
  } finally {
    await manager.shutdown()
    await store.close()
    await rm(root, { recursive: true, force: true })
  }
})
