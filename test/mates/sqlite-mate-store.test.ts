import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Worker } from "node:worker_threads"
import { describe, expect, it } from "vitest"
import { YakitoriErrorCode } from "../../src/kernel/errors.ts"
import { type MateEvent, MateEventType } from "../../src/mates/events.ts"
import { createMateId, createMateRevisionId } from "../../src/mates/ids.ts"
import { createMateKernel } from "../../src/mates/mate-kernel.ts"
import {
  createSqliteMateStore,
  type SqliteMateStore,
} from "../../src/mates/sqlite-mate-store.ts"

describe("SQLite mate store", () => {
  it("persists identities across reopen", async () => {
    await withStores(async (context) => {
      const store = context.open()
      const kernel = createMateKernel(store)
      const created = await kernel.createMate({
        instructions: "Initial",
        name: "Momo",
        role: "Builder",
      })
      store.close()

      const reopened = context.open()
      expect(
        (await createMateKernel(reopened).readMate({ mateId: created.mate.id }))
          .mate,
      ).toEqual(created.mate)
      expect(await reopened.listMates()).toEqual({
        mates: [created.mate],
      })
    })
  })

  it("rejects stale appends from genuinely concurrent workers", async () => {
    await withStores(async (context) => {
      const store = context.open()
      const mateId = createMateId()
      const databasePath = join(context.rootDir, "mates.sqlite")
      const startGate = new Int32Array(new SharedArrayBuffer(4))
      const workers = [
        createAppendWorker(databasePath, mateId, startGate.buffer),
        createAppendWorker(databasePath, mateId, startGate.buffer),
      ]
      await Promise.all(
        workers.map((worker) => waitForWorkerMessage<WorkerReady>(worker)),
      )
      const results = workers.map((worker) =>
        waitForWorkerMessage<WorkerResult>(worker),
      )
      const exits = workers.map(waitForWorkerExit)
      Atomics.store(startGate, 0, 1)
      Atomics.notify(startGate, 0, workers.length)

      const settled = await Promise.all(results)
      expect(await Promise.all(exits)).toEqual([0, 0])

      expect(settled.filter((result) => result.ok)).toHaveLength(1)
      expect(settled.filter((result) => !result.ok)).toEqual([
        { ok: false, code: YakitoriErrorCode.InvalidState },
      ])
      expect(await store.readEvents(mateId)).toHaveLength(1)
    })
  })

  it("rejects runtime event fields that could overwrite the envelope", async () => {
    await withStores(async (context) => {
      const store = context.open()
      const mateId = createMateId()
      const event = { ...createdEvent(), seq: 7 } as unknown as MateEvent

      await expect(
        store.appendEvent(mateId, event, { expectedSeq: 0 }),
      ).rejects.toThrow("Mate event is invalid.")
      expect(await store.readEvents(mateId)).toEqual([])
    })
  })

  it("rejects invalid mate ids at the storage boundary", async () => {
    await withStores(async (context) => {
      await expect(
        context.open().readEvents("../../outside"),
      ).rejects.toMatchObject({
        code: YakitoriErrorCode.InvalidArgument,
      })
    })
  })

  it("persists events and lists summaries", async () => {
    await withStores(async (context) => {
      const store = context.open()
      const mateId = createMateId()
      const event = createdEvent()
      const created = await store.appendEvent(mateId, event, {
        expectedSeq: 0,
      })
      const events = await store.readEvents(mateId)
      expect(events).toEqual([
        {
          id: created.id,
          mateId,
          seq: 1,
          version: 1,
          createdAt: created.createdAt,
          ...event,
        },
      ])
      expect(await store.listMates()).toEqual({
        mates: [
          {
            id: mateId,
            seq: 1,
            createdAt: created.createdAt,
            updatedAt: created.createdAt,
            currentRevision: {
              ...event.data.profile,
              id: event.data.revisionId,
              revision: 1,
              createdAt: created.createdAt,
            },
          },
        ],
      })
    })
  })

  it("paginates mate summaries and rejects invalid cursors", async () => {
    await withStores(async (context) => {
      const store = context.open()
      const mateIds = [createMateId(), createMateId()]
      await Promise.all(
        mateIds.map((mateId) =>
          store.appendEvent(mateId, createdEvent(), { expectedSeq: 0 }),
        ),
      )

      const first = await store.listMates({ limit: 1 })
      if (!first.nextCursor) throw new Error("Expected a next cursor.")
      const second = await store.listMates({
        cursor: first.nextCursor,
        limit: 1,
      })

      expect(
        [...first.mates, ...second.mates].map((mate) => mate.id),
      ).toEqual(expect.arrayContaining(mateIds))
      await expect(store.listMates({ limit: 0 })).rejects.toMatchObject({
        code: YakitoriErrorCode.InvalidArgument,
      })
      await expect(
        store.listMates({ cursor: createMateId() }),
      ).rejects.toMatchObject({ code: YakitoriErrorCode.InvalidArgument })
    })
  })

  it("rejects a stale expectedSeq append", async () => {
    await withStores(async (context) => {
      const store = context.open()
      const mateId = createMateId()
      await store.appendEvent(mateId, createdEvent(), { expectedSeq: 0 })

      await expect(
        store.appendEvent(mateId, createdEvent(), { expectedSeq: 0 }),
      ).rejects.toMatchObject({
        code: YakitoriErrorCode.InvalidState,
      })
      expect(await store.readEvents(mateId)).toHaveLength(1)
    })
  })

  it("keeps the committed history and summary unchanged when replay rejects an append", async () => {
    await withStores(async (context) => {
      const store = context.open()
      const mateId = createMateId()
      const created = await store.appendEvent(mateId, createdEvent(), {
        expectedSeq: 0,
      })
      const before = await store.listMates()

      await expect(
        store.appendEvent(mateId, createdEvent(), { expectedSeq: 1 }),
      ).rejects.toMatchObject({ code: YakitoriErrorCode.InvalidEventLog })

      expect(await store.readEvents(mateId)).toEqual([created])
      expect(await store.listMates()).toEqual(before)
    })
  })
})

function createdEvent() {
  return {
    type: MateEventType.Created,
    data: {
      profile: { instructions: "Initial", name: "Momo", role: "Builder" },
      revisionId: createMateRevisionId(),
    },
  } as const
}

type WorkerReady = { readonly type: "ready" }
type WorkerResult =
  | { readonly ok: true }
  | { readonly code?: string; readonly ok: false }

function createAppendWorker(
  databasePath: string,
  mateId: string,
  startGate: SharedArrayBuffer,
): Worker {
  return new Worker(new URL("./sqlite-mate-store-worker.ts", import.meta.url), {
    workerData: { databasePath, mateId, startGate },
  })
}

function waitForWorkerMessage<T>(worker: Worker): Promise<T> {
  return new Promise((resolve, reject) => {
    worker.once("message", resolve)
    worker.once("error", reject)
  })
}

function waitForWorkerExit(worker: Worker): Promise<number> {
  return new Promise((resolve) => worker.once("exit", resolve))
}

async function withStores(
  run: (context: {
    readonly open: () => SqliteMateStore
    readonly rootDir: string
  }) => Promise<void>,
): Promise<void> {
  const rootDir = await mkdtemp(join(tmpdir(), "yakitori-mates-"))
  const stores: SqliteMateStore[] = []
  try {
    await run({
      open() {
        const store = createSqliteMateStore(join(rootDir, "mates.sqlite"))
        stores.push(store)
        return store
      },
      rootDir,
    })
  } finally {
    for (const store of stores) store.close()
    await rm(rootDir, { force: true, recursive: true })
  }
}
