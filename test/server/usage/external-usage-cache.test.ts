import { rename, rm, stat, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setImmediate } from "node:timers/promises"
import { expect, it, vi } from "vitest"
import { externalAdapters } from "../../../src/server/usage/adapters/index.ts"
import { ExternalUsageCache } from "../../../src/server/usage/external-usage-cache.ts"
import { fixtureHome, jsonl, writeFixture } from "./scanner-fixture.ts"

const relative = ".claude/projects/work/chat.jsonl"
function transcript(id: string, output: number) {
  return jsonl({
    type: "assistant",
    sessionId: id,
    timestamp: 1000,
    message: { id: "reply", model: "sonnet", usage: { output_tokens: output } },
  })
}

it("reuses persisted fingerprints on reopen, replaces same-mtime size changes and prunes deleted files", async () => {
  const homeDir = await fixtureHome()
  const dbPath = join(homeDir, "state.db")
  const original = transcript("old", 4)
  const path = await writeFixture(homeDir, relative, original)
  await utimes(path, 1000, 1000)
  {
    using db = new DatabaseSync(dbPath)
    const first = await new ExternalUsageCache(db, { homeDir }).scan()
    expect(first.sessions[0]?.events[0]?.outputTokens).toBe(4)
  }
  // An equal-sized invalid body with the same mtime would warn if reparsed.
  await writeFile(path, "!".repeat(Buffer.byteLength(original)))
  await utimes(path, 1000, 1000)
  using db = new DatabaseSync(dbPath)
  const cache = new ExternalUsageCache(db, { homeDir })
  const reused = await cache.scan()
  expect(reused.sessions[0]?.events[0]?.outputTokens).toBe(4)
  expect(
    reused.sources.find((s) => s.id === "claude-code")?.warning,
  ).toBeUndefined()
  await writeFile(path, transcript("replacement", 71))
  await utimes(path, 1000, 1000)
  const replaced = await cache.scan()
  expect(replaced.sessions).toMatchObject([
    { sessionId: "replacement", events: [{ outputTokens: 71 }] },
  ])
  await rm(path)
  const disabled = await cache.scan({ disabledSources: ["claude-code"] })
  expect(disabled.sessions).toEqual([])
  expect(disabled.sources.find((s) => s.id === "claude-code")).toMatchObject({
    enabled: false,
    sessions: 1,
  })
  const removed = await cache.scan()
  expect(removed.sessions).toEqual([])
  expect(removed.sources.find((s) => s.id === "claude-code")).toMatchObject({
    enabled: true,
    status: "not_found",
    sessions: 0,
  })
})

it("rolls back identity, metrics and fingerprint when a replacement transaction fails", async () => {
  const homeDir = await fixtureHome()
  const dbPath = join(homeDir, "state.db")
  const path = await writeFixture(homeDir, relative, transcript("before", 4))
  {
    using db = new DatabaseSync(dbPath)
    const cache = new ExternalUsageCache(db, { homeDir })
    await cache.scan()
    db.exec(`CREATE TRIGGER fail_usage_write BEFORE INSERT ON external_usage_turns
      BEGIN SELECT RAISE(ABORT, 'fixture write failed'); END;`)
    await writeFile(path, transcript("after", 897))
    await expect(cache.scan()).rejects.toThrow("fixture write failed")
  }
  using db = new DatabaseSync(dbPath)
  db.exec("DROP TRIGGER fail_usage_write")
  const cache = new ExternalUsageCache(db, { homeDir })
  expect(
    db
      .prepare("SELECT session_id,output_tokens FROM external_usage_turns")
      .all(),
  ).toEqual([{ session_id: "before", output_tokens: 4 }])
  expect((await cache.scan()).sessions).toMatchObject([
    { sessionId: "after", events: [{ outputTokens: 897 }] },
  ])
})

it("shares a concurrent import and preserves committed sessions when a directory cannot be read", async () => {
  const homeDir = await fixtureHome()
  await writeFixture(homeDir, relative, transcript("claude", 18))
  await writeFixture(
    homeDir,
    ".gemini/tmp/work/chats/session-a.json",
    JSON.stringify({
      sessionId: "gemini",
      startTime: 1000,
      messages: [],
    }),
  )
  using db = new DatabaseSync(":memory:")
  const cache = new ExternalUsageCache(db, { homeDir })
  db.exec(`CREATE TABLE imports(path TEXT); CREATE TRIGGER track_import AFTER INSERT ON external_usage_files
    BEGIN INSERT INTO imports VALUES(NEW.file_path); END;`)
  const scans = await Promise.all([cache.scan(), cache.scan(), cache.scan()])
  expect(
    scans.map((s) => s.sessions.map(({ sessionId }) => sessionId).sort()),
  ).toEqual(Array.from({ length: 3 }, () => ["claude", "gemini"]))
  expect(
    db.prepare("SELECT COUNT(*) AS writes FROM imports").get()?.writes,
  ).toBe(2)
  const claudeDir = join(homeDir, ".claude/projects")
  await rename(claudeDir, `${claudeDir}-saved`)
  await writeFile(claudeDir, "temporarily unavailable")
  const next = await cache.scan()
  expect(next.sources.find((s) => s.id === "claude-code")).toMatchObject({
    status: "error",
    sessions: 1,
    warning: expect.stringContaining("ENOTDIR"),
  })
  expect(next.sources.find((s) => s.id === "gemini-cli")).toMatchObject({
    status: "ready",
    sessions: 1,
  })
  expect(next.sessions.map((s) => s.sessionId).sort()).toEqual([
    "claude",
    "gemini",
  ])
})

it("does not prune a file refreshed on another connection after discovery", async () => {
  const homeDir = await fixtureHome()
  const dbPath = join(homeDir, "app.db")
  const path = await writeFixture(homeDir, relative, transcript("original", 8))
  using first = new DatabaseSync(dbPath)
  using second = new DatabaseSync(dbPath)
  const current = new ExternalUsageCache(first, { homeDir })
  await current.scan()
  await rm(path)
  const inventoryRead = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const create = externalAdapters["claude-code"]
  const install = vi
    .spyOn(externalAdapters, "claude-code")
    .mockImplementation((home) => {
      const adapter = create(home)
      return {
        ...adapter,
        async discover(signal) {
          const files = await adapter.discover(signal)
          inventoryRead.resolve()
          await resume.promise
          return files
        },
      }
    })
  const slow = new ExternalUsageCache(second, { homeDir })
  install.mockRestore()
  const pending = slow.scan()
  await inventoryRead.promise
  try {
    await writeFile(path, transcript("updated on first connection", 38))
    expect((await current.scan()).sessions[0]?.sessionId).toBe(
      "updated on first connection",
    )
  } finally {
    resume.resolve()
  }
  expect((await pending).sessions[0]?.sessionId).toBe(
    "updated on first connection",
  )
})

it("returns cached data at the deadline and fences a late directory result from pruning a newer scan", async () => {
  const homeDir = await fixtureHome()
  await writeFixture(homeDir, relative, transcript("timed", 2))
  using db = new DatabaseSync(":memory:")
  const stable = new ExternalUsageCache(db, { homeDir })
  await stable.scan()
  const discover = Promise.withResolvers<[]>()
  const create = externalAdapters["claude-code"]
  const install = vi
    .spyOn(externalAdapters, "claude-code")
    .mockImplementation((home) => ({
      ...create(home),
      discover: () => discover.promise,
    }))
  const slow = new ExternalUsageCache(db, { homeDir, timeoutMs: 25 })
  install.mockRestore()
  const result = await slow.scan()
  expect(result.sessions[0]?.sessionId).toBe("timed")
  expect(result.sources.find((s) => s.id === "claude-code")).toMatchObject({
    status: "error",
    warning: expect.stringContaining("timed out"),
  })
  await writeFile(join(homeDir, relative), transcript("replacement", 6))
  expect((await stable.scan()).sessions).toMatchObject([
    { sessionId: "replacement" },
  ])
  discover.resolve([])
  await setImmediate()
  expect(
    db.prepare("SELECT session_id FROM external_usage_sessions").all(),
  ).toEqual([{ session_id: "replacement" }])
})

it("reimports unchanged Codex rollouts that were cached before authored messages were counted", async () => {
  const homeDir = await fixtureHome()
  const path = await writeFixture(
    homeDir,
    ".codex/sessions/rollout.jsonl",
    jsonl(
      { timestamp: 1000, type: "session_meta", payload: { id: "unchanged" } },
      {
        timestamp: 2000,
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Restore my title" }],
        },
      },
    ),
  )
  using db = new DatabaseSync(":memory:")
  // This fingerprint predates parser revisions and still matches the file on disk.
  db.exec(`CREATE TABLE external_usage_files (
    source TEXT, file_path TEXT, mtime_ms REAL, size INTEGER, wal TEXT, scanned_at INTEGER,
    PRIMARY KEY (source,file_path)
  ) STRICT`)
  const info = await stat(path)
  db.prepare("INSERT INTO external_usage_files VALUES (?,?,?,?,?,?)").run(
    "codex",
    path,
    info.mtimeMs,
    info.size,
    "",
    1000,
  )
  const cache = new ExternalUsageCache(db, { homeDir })
  expect((await cache.scan()).sessions).toMatchObject([
    {
      sessionId: "unchanged",
      title: "Restore my title",
      events: [{ at: 2000, messages: 1 }],
    },
  ])
})
