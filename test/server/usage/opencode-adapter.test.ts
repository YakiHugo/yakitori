import { mkdir, readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import { ExternalUsageCache } from "../../../src/server/usage/external-usage-cache.ts"
import { fixtureHome } from "./scanner-fixture.ts"

it("queries a WAL snapshot, follows WAL-only changes and leaves all third-party DB files untouched", async () => {
  using app = new DatabaseSync(":memory:")
  const homeDir = await fixtureHome()
  const dir = join(homeDir, ".local/share/opencode")
  await mkdir(dir, { recursive: true })
  const path = join(dir, "opencode.db")
  using writer = new DatabaseSync(path)
  writer.exec(`
    PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE project(id,worktree); CREATE TABLE session(id,title,directory,project_id,time_created,time_updated);
    CREATE TABLE message(id,session_id,time_created,data);
    INSERT INTO project VALUES('p','/project');
    INSERT INTO session VALUES('s','Refactor','/session','p',100,500);
    PRAGMA wal_checkpoint(TRUNCATE);
  `)
  const insert = writer.prepare("INSERT INTO message VALUES (?, 's', ?, ?)")
  insert.run("u", 200, JSON.stringify({ role: "user" }))
  const reply = {
    role: "assistant",
    modelID: "model",
    providerID: "provider",
    cost: 0.25,
    path: { cwd: "/turn" },
    tokens: {
      input: 7,
      reasoning: 5,
      output: 10,
      cache: { read: 21, write: 3 },
    },
  }
  insert.run("a", 300, JSON.stringify(reply))
  const bytes = () =>
    Promise.all(["", "-wal", "-shm"].map((suffix) => readFile(path + suffix)))
  const before = await bytes()
  const cache = new ExternalUsageCache(app, { homeDir })
  const scanned = await cache.scan()
  expect(scanned.sessions[0]).toMatchObject({
    sessionId: "s",
    title: "Refactor",
    cwd: "/turn",
    startedAt: 100,
    updatedAt: 500,
    events: [
      { at: 200, messages: 1 },
      {
        at: 300,
        provider: "provider",
        model: "model",
        inputTokens: 31,
        outputTokens: 15,
        cacheReadInputTokens: 21,
        cacheWriteInputTokens: 3,
        reportedCostUsd: 0.25,
      },
    ],
  })
  expect(await bytes()).toEqual(before)
  insert.run("a2", 400, JSON.stringify({ ...reply, cost: 0 }))
  expect(await readFile(path)).toEqual(before[0])
  const refreshed = await cache.scan()
  expect(refreshed.sessions[0]?.events).toHaveLength(3)
  expect(refreshed.sessions[0]?.events.at(-1)).not.toHaveProperty(
    "reportedCostUsd",
  )
  writer.close()
  expect(await readdir(dir)).toEqual(["opencode.db"])
  expect((await cache.scan()).sessions).toEqual(refreshed.sessions)
  expect(await readdir(dir)).toEqual(["opencode.db"])
})

it("retains the last committed usage while a writer spills dirty pages into a rollback-journal database", async () => {
  using app = new DatabaseSync(":memory:")
  const homeDir = await fixtureHome()
  const dir = join(homeDir, ".local/share/opencode")
  await mkdir(dir, { recursive: true })
  using writer = new DatabaseSync(join(dir, "opencode.db"))
  writer.exec(`
    PRAGMA journal_mode=PERSIST; PRAGMA cache_size=1;
    CREATE TABLE project(id,worktree); CREATE TABLE session(id,title,directory,project_id,time_created,time_updated);
    CREATE TABLE message(id,session_id,time_created,data);
    INSERT INTO session VALUES ('s','Committed','/session',NULL,100,500);
    CREATE TABLE spill(payload);
  `)
  const cache = new ExternalUsageCache(app, { homeDir })
  expect((await cache.scan()).sessions[0]?.title).toBe("Committed")
  writer.exec(`BEGIN EXCLUSIVE; UPDATE session SET title='Uncommitted';
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 100)
    INSERT INTO spill SELECT zeroblob(1000) FROM n;`)
  try {
    const busy = await cache.scan()
    expect(
      busy.sources.find((source) => source.id === "opencode"),
    ).toMatchObject({
      status: "error",
      warning: expect.stringContaining("transaction"),
    })
    expect(busy.sessions[0]?.title).toBe("Committed")
  } finally {
    writer.exec("ROLLBACK")
  }
  writer.exec("UPDATE session SET title='Next commit'")
  const recovered = await cache.scan()
  expect(
    recovered.sources.find((source) => source.id === "opencode"),
  ).toMatchObject({ status: "ready" })
  expect(recovered.sessions[0]?.title).toBe("Next commit")
})
