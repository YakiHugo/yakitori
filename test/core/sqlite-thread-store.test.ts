import { SessionDatabase } from "../../src/core/session-database.ts"
import { createSessionStorage } from "../../src/server/session-sidebar-store.ts"
import { execFile } from "node:child_process"
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { promisify } from "node:util"
import { expect, it } from "vitest"
import { ThreadManager } from "../../src/core/thread-manager.ts"
import { createTurnProcessor } from "../../src/runtime/turn-processor.ts"
import { createToolRegistry } from "../../src/runtime/tools/registry.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { createFauxProvider } from "../support/faux-provider.ts"
import { SqliteThreadStore } from "../../src/core/sqlite-thread-store.ts"
import { acquireRuntimeLock } from "../../src/kernel/runtime-lock.ts"

const metadata = (id: string) => ({
  id,
  conversationId: id,
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
})
const start = (turnId: string) => ({
  type: "turn_started" as const,
  turnId,
  inputItemId: `input_${turnId}`,
})
const done = (turnId: string) => ({
  type: "turn_completed" as const,
  turnId,
  outcome: "completed" as const,
})

it("rolls back an entire failed publication, append or version switch and retries from the committed head", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-sqlite-retry-"))
  const store = await SqliteThreadStore.open(root)
  const db = new DatabaseSync(join(root, "sessions.sqlite"))
  try {
    const id = "session_retry"
    await store.createThread(metadata(id))
    await store.appendItems(id, [start("one"), done("one")])
    await store.flushThread(id)
    expect(await store.listThreadIds()).toEqual([])
    expect(
      await store.readCompletedTurns(id, { view: "outline", limit: 2 }),
    ).toEqual({ rolloutId: id, seq: 1, turns: [] })
    db.exec(`CREATE TRIGGER fail_insert BEFORE INSERT ON session_events WHEN NEW.seq IN (2,4)
      BEGIN SELECT RAISE(ABORT,'injected failure'); END`)
    await expect(store.persistThread(id, "turn_start")).rejects.toThrow(
      "injected failure",
    )
    expect(await store.listThreadIds()).toEqual([])
    db.exec("DROP TRIGGER fail_insert")
    await store.persistThread(id, "turn_start")
    db.exec(`CREATE TRIGGER fail_insert BEFORE INSERT ON session_events WHEN NEW.seq=4
      BEGIN SELECT RAISE(ABORT,'injected failure'); END`)
    await expect(
      store.appendItems(id, [start("two"), done("two")]),
    ).rejects.toThrow("injected failure")
    expect((await store.readThread(id))?.rollout.map((r) => r.seq)).toEqual([
      0, 1, 2,
    ])
    db.exec("DROP TRIGGER fail_insert")
    expect(
      (await store.appendItems(id, [start("two"), done("two")])).records.map(
        (r) => r.seq,
      ),
    ).toEqual([3, 4])
    await store.shutdownThread(id)
    db.exec(`CREATE TRIGGER fail_switch AFTER UPDATE OF segment_id ON sessions
      BEGIN SELECT RAISE(ABORT,'failed switch'); END`)
    const revert = { threadId: id, beforeTurnId: "two", expectedRolloutId: id }
    await expect(store.revertThread(revert)).rejects.toThrow("failed switch")
    expect(
      (await store.readThreadVersions(id)).map((t) => t.metadata.rolloutId),
    ).toEqual([id])
    db.exec("DROP TRIGGER fail_switch")
    expect(
      (await store.revertThread(revert)).thread.rollout.map((r) => r.seq),
    ).toEqual([0, 1, 2])
  } finally {
    db.close()
    await store.close()
    await rm(root, { recursive: true, force: true })
  }
})

it("publishes staged presentation and short Chinese search hits with the journal in one transaction", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-sqlite-publish-"))
  const owner = await SessionDatabase.open(root)
  const { store, sidebar } = await createSessionStorage(owner)
  const id = "session_search"
  try {
    await store.createThread(metadata(id))
    await sidebar.update({ type: "session", sessionId: id, title: "Draft" })
    await store.appendItems(id, [
      {
        type: "response_item",
        item: {
          id: "input_one",
          turnId: "turn_one",
          createdAt: "2026-12-01T10:00:00Z",
          item: {
            role: "user",
            content: [{ type: "text", text: "你好，你好" }],
          },
        },
      },
    ])
    owner.connection.exec(
      "CREATE TRIGGER fail_search BEFORE INSERT ON search_messages BEGIN SELECT RAISE(ABORT,'search failed'); END",
    )
    await expect(store.persistThread(id, "turn_start")).rejects.toThrow(
      "search failed",
    )
    expect(await store.listThreadIds()).toEqual([])
    expect(
      owner.connection.prepare("SELECT thread_id FROM sidebar_entries").all(),
    ).toEqual([])
    expect(await sidebar.presentation(id)).toEqual({ title: "Draft" })
    owner.connection.exec("DROP TRIGGER fail_search")
    await store.persistThread(id, "turn_start")
    expect(
      owner.connection.prepare("SELECT title FROM sidebar_entries").get(),
    ).toEqual({ title: "Draft" })
    await sidebar.update({
      type: "session",
      sessionId: id,
      title: "Renamed conversation",
    })
    const exported = await promisify(execFile)(process.execPath, [
      "scripts/export-session.ts",
      "--database",
      join(root, "sessions.sqlite"),
      "--session",
      id,
      "--format",
      "markdown",
    ])
    expect(exported.stdout.split("\n")[0]).toBe("# Renamed conversation")
    for (const [searchTerm, ends] of [
      ["好", [2, 5]],
      ["你好", [2, 5]],
    ] as const) {
      const result = await store.searchThreadOccurrences({
        threadId: id,
        searchTerm,
        limit: 10,
      })
      expect(result?.occurrences.map((hit) => hit.snippetMatchRange)).toEqual(
        ends.map((end) => ({ start: end - searchTerm.length, end })),
      )
    }
  } finally {
    await store.close()
    await owner.close()
    await rm(root, { recursive: true, force: true })
  }
})

it("pins a nested fork to its prepared prefix through source growth, revert and ancestor deletion", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-sqlite-fork-"))
  const store = await SqliteThreadStore.open(root)
  try {
    await store.createThread(metadata("parent"))
    await store.persistThread("parent", "goal_set")
    await store.appendItems("parent", [start("first"), done("first")])
    const first = await store.prepareFork({
      sourceThreadId: "parent",
      boundary: { type: "latest" },
    })
    await store.appendItems("parent", [start("later"), done("later")])
    await store.shutdownThread("parent")
    await expect(store.deleteThread("parent")).rejects.toThrow("reservation")
    await store.revertThread({
      threadId: "parent",
      expectedRolloutId: "parent",
      beforeTurnId: "first",
    })
    await store.createFork({ prepared: first, target: metadata("child") })
    await store.appendItems("child", [start("child_only"), done("child_only")])
    const second = await store.prepareFork({
      sourceThreadId: "child",
      boundary: { type: "through_turn", turnId: "first" },
    })
    await store.createFork({ prepared: second, target: metadata("grandchild") })
    await expect(
      store.createFork({ prepared: second, target: metadata("extra") }),
    ).rejects.toThrow("reservation")
    for (const id of ["parent", "child"]) {
      await store.shutdownThread(id)
      await store.deleteThread(id)
    }
    expect(
      (await store.readThread("grandchild"))?.rollout.slice(1),
    ).toMatchObject([
      { rolloutId: "parent", seq: 1, item: start("first") },
      { rolloutId: "parent", seq: 2, item: done("first") },
    ])
    expect(
      (await store.appendItems("grandchild", [start("next")])).records[0]?.seq,
    ).toBe(3)
  } finally {
    await store.close()
    await rm(root, { recursive: true, force: true })
  }
})

it("excludes another process at runtime.lock and resumes committed WAL history after the writer dies", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-sqlite-crash-"))
  const checkpoint = [
    {
      type: "item_started",
      turnId: "active",
      item: {
        type: "command_execution",
        itemId: "command_1",
        toolCallId: "call_1",
        name: "exec_command",
        input: { cmd: "pwd" },
        command: "pwd",
        requiresPermission: false,
      },
    },
    {
      type: "turn_usage",
      turnId: "active",
      usage: { inputTokens: 24, outputTokens: 7 },
    },
  ]
  const run = (source: string) =>
    promisify(execFile)(process.execPath, [
      "--input-type=module",
      "-e",
      `
    import { SqliteThreadStore } from ${JSON.stringify(new URL("../../src/core/sqlite-thread-store.ts", import.meta.url).href)}
    const store = await SqliteThreadStore.open(process.argv[1])
    ${source}
  `,
      root,
    ])
  try {
    const lock = await acquireRuntimeLock(root)
    try {
      await expect(run("await store.close()")).rejects.toThrow(
        "Runtime lock is held",
      )
    } finally {
      await lock.release()
    }
    await expect(
      run(`
      await store.createThread(${JSON.stringify(metadata("draft"))})
      await store.createThread(${JSON.stringify(metadata("session"))})
      await store.appendItems("session",[${JSON.stringify(start("active"))}])
      await store.persistThread("session","turn_start")
      await store.appendItems("session",${JSON.stringify(checkpoint)})
      await store.flushThread("session")
      await store.prepareFork({sourceThreadId:"session",boundary:{type:"latest"}})
      process.kill(process.pid,"SIGKILL")
    `),
    ).rejects.toMatchObject({ signal: "SIGKILL" })
    const store = await SqliteThreadStore.open(root)
    try {
      expect(await store.listThreadIds()).toEqual(["session"])
      expect(
        (await store.resumeThread("session"))?.rollout
          .slice(1)
          .map((r) => r.item),
      ).toEqual([start("active"), ...checkpoint])
      expect(
        (await store.appendItems("session", [done("active")])).records[0]?.seq,
      ).toBe(4)
      await store.shutdownThread("session")
      await store.deleteThread("session")
      expect(await store.listThreadIds()).toEqual([])
    } finally {
      await store.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it("restores the model history and exact instruction text for a second turn after reopening", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-sqlite-session-"))
  const instructions = "Preserve this prompt exactly.\n一緒に確認する。"
  const provider = createFauxProvider([
    { content: [{ type: "text", text: "first answer" }] },
    {
      content: [{ type: "text", text: "second answer" }],
      assertRequest(request) {
        expect(request.messages).toContainEqual(
          expect.objectContaining({
            role: "assistant",
            content: expect.arrayContaining([
              { type: "text", text: "first answer" },
            ]),
          }),
        )
        expect(request.system).toContainEqual(
          expect.objectContaining({ text: instructions }),
        )
      },
    },
  ])
  const openManager = (store: SqliteThreadStore) =>
    new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: provider.stream,
          baseInstructions: instructions,
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
  let store = await SqliteThreadStore.open(root)
  let manager = openManager(store)
  try {
    const thread = await manager.createThread({
      workingDirectory: root,
      mateId: "mate_test",
      mateRevisionId: "revision_test",
    })
    await thread.startIfIdle({
      content: inputFixture([{ type: "text", text: "first" }]),
    })
    await expect
      .poll(() => thread.agentStatus)
      .toEqual({ completed: "first answer" })
    await manager.shutdown()
    await store.close()
    store = await SqliteThreadStore.open(root)
    manager = openManager(store)
    const resumed = await manager.resumeThread(thread.id)
    if (!resumed) throw new Error("Missing resumed thread.")
    await resumed.startIfIdle({
      content: inputFixture([{ type: "text", text: "second" }]),
    })
    await expect
      .poll(() => resumed.agentStatus)
      .toEqual({ completed: "second answer" })
    const records = (await store.readThread(thread.id))?.rollout ?? []
    const prompts = records.flatMap(({ item }) =>
      item.type === "turn_context"
        ? [item.context.configuration.baseInstructions.text]
        : [],
    )
    expect(prompts).toEqual([instructions, instructions])
    const exportSession = (format: string) =>
      promisify(execFile)(process.execPath, [
        "scripts/export-session.ts",
        "--database",
        join(root, "sessions.sqlite"),
        "--session",
        thread.id,
        "--format",
        format,
      ])
    const jsonl = await exportSession("jsonl")
    expect(
      jsonl.stdout
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual(records)
    const markdown = await exportSession("markdown")
    expect(markdown.stdout).toContain(thread.id)
    expect(markdown.stdout).toContain("first answer")
    const db = new DatabaseSync(join(root, "sessions.sqlite"), {
      readOnly: true,
    })
    try {
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM display_items WHERE kind='turn_context' AND record_json IS NOT NULL",
          )
          .get(),
      ).toEqual({ n: 0 })
      expect(db.prepare("SELECT text FROM instruction_blobs").all()).toEqual([
        { text: instructions },
      ])
      expect(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM session_events WHERE instr(payload, ?) > 0",
          )
          .get(instructions.split("\n")[0] ?? ""),
      ).toEqual({ count: 0 })
    } finally {
      db.close()
    }
  } finally {
    await manager.shutdown()
    await store.close()
    await rm(root, { recursive: true, force: true })
  }
})

it("holds runtime.lock until an admitted asset write finishes and discards the unpublished session", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-sqlite-drain-"))
  const store = await SqliteThreadStore.open(root)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  try {
    await store.createThread(metadata("draft"))
    const write = store.withRolloutAssetMutation("draft", async () => {
      entered.resolve()
      await release.promise
      await writeFile(join(root, "files", "draft", "unfinished.txt"), "draft")
    })
    await entered.promise
    const closing = store.close()
    await expect(SqliteThreadStore.open(root)).rejects.toThrow(
      "Runtime lock is held",
    )
    await expect(store.appendItems("draft", [])).rejects.toThrow("closed")
    release.resolve()
    await Promise.all([write, closing])
    await expect(stat(join(root, "files", "draft"))).rejects.toMatchObject({
      code: "ENOENT",
    })
    const reopened = await SqliteThreadStore.open(root)
    try {
      expect(await reopened.listThreadIds()).toEqual([])
    } finally {
      await reopened.close()
    }
  } finally {
    release.resolve()
    await store.close()
    await rm(root, { recursive: true, force: true })
  }
})

it.each([
  "delete",
  "rebuild",
] as const)("returns unused pages to the database file after a projection %s", async (action) => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-reclaim-"))
  const owner = await SessionDatabase.open(root)
  let store = SqliteThreadStore.using(owner)
  const db = owner.connection
  try {
    await store.createThread(metadata("large"))
    await store.persistThread("large", "goal_set")
    await store.shutdownThread("large")
    // Model a large obsolete projection. A rebuild should discard this row
    // because it has no matching journal event.
    db.exec(
      `INSERT INTO search_messages VALUES('large',1,'turn','input','user',hex(zeroblob(1500000)),NULL)`,
    )
    const pageCount = () =>
      Number(db.prepare("PRAGMA page_count").get()?.page_count)
    const before = pageCount()
    if (action === "delete") await store.deleteThread("large")
    else {
      await store.close()
      db.exec("UPDATE projection_version SET version=0")
      store = SqliteThreadStore.using(owner)
    }
    expect(pageCount()).toBeLessThan(before)
    expect(
      Number(db.prepare("PRAGMA freelist_count").get()?.freelist_count),
    ).toBeGreaterThan(0)
    expect(db.prepare("SELECT item_id FROM search_messages").all()).toEqual([])
  } finally {
    await store.close()
    await owner.close()
    await rm(root, { recursive: true, force: true })
  }
})

it("indexes instruction_hash so deleting a session avoids full session_events scans", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-index-"))
  const owner = await SessionDatabase.open(root)
  try {
    const plan = owner.connection
      .prepare(
        `EXPLAIN QUERY PLAN DELETE FROM instruction_blobs WHERE hash NOT IN (
          SELECT instruction_hash FROM session_events WHERE instruction_hash IS NOT NULL
        )`,
      )
      .all()
      .map((row) => String(row.detail))
    expect(
      plan.some((detail) => detail.includes("session_events_instruction_hash")),
    ).toBe(true)
    expect(plan.some((detail) => detail === "SCAN session_events")).toBe(false)
  } finally {
    await owner.close()
    await rm(root, { recursive: true, force: true })
  }
})
