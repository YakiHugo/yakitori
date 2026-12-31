import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import {
  computeMemoryFingerprint,
  MemoryStoreConflictError,
  MemoryStoreValidationError,
  parseMemoryEntryFile,
  removeMemoryFileSafe,
  renderMemoryIndex,
  resolveProjectMemoryKey,
  resolveSafeMemoryPath,
  sanitizeMemoryText,
  serializeMemoryEntryFile,
  sha256Hex,
  writeMemoryFileAtomic,
} from "../../src/core/memory-files.ts"
import {
  initializeMemoryTables,
  SqliteMemoryStore,
} from "../../src/core/sqlite-memory-store.ts"
import {
  closeSqliteDatabase,
  openSqliteDatabase,
} from "../../src/kernel/sqlite.ts"
import {
  MEMORY_ENTRY_MAX_BYTES,
  MEMORY_INDEX_MAX_BYTES,
} from "../../src/protocol/memory.ts"

const tempRoots: string[] = []
const openDbs: DatabaseSync[] = []

async function makeTempDir(prefix = "yakitori-memory-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

function openDb(dbPath = ":memory:"): DatabaseSync {
  const db = openSqliteDatabase(dbPath, { profile: "durable" })
  openDbs.push(db)
  return db
}

afterEach(async () => {
  for (const db of openDbs.splice(0)) closeSqliteDatabase(db)
  await Promise.all(
    tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  )
})

describe("memory-files", () => {
  it("round-trips restricted scalar YAML frontmatter and rejects complex or duplicate YAML", () => {
    const original = {
      id: "mem_test_1",
      scope: "project" as const,
      projectKey: "yakitori-0123456789abcdef",
      kind: "preference" as const,
      title: 'Use "pnpm" & keep: strict',
      origin: "imported" as const,
      userModified: false,
      pinned: true,
      revision: 3,
      createdAtMs: Date.parse("2026-01-02T03:04:05.000Z"),
      updatedAtMs: Date.parse("2026-01-02T04:05:06.000Z"),
      body: "Line one\nLine two with 中文 and ÉCOLE.",
    }
    const serialized = serializeMemoryEntryFile(original)
    expect(parseMemoryEntryFile(serialized)).toEqual(original)

    // Duplicate key
    expect(() =>
      parseMemoryEntryFile(
        serialized.replace("pinned: true", "pinned: true\npinned: false"),
      ),
    ).toThrow(MemoryStoreValidationError)

    // Complex nested object
    expect(() =>
      parseMemoryEntryFile(
        serialized.replace("kind: preference", "kind:\n  nested: preference"),
      ),
    ).toThrow(MemoryStoreValidationError)

    // Flow array
    expect(() =>
      parseMemoryEntryFile(
        serialized.replace(
          `title: ${JSON.stringify(original.title)}`,
          "title: [a, b]",
        ),
      ),
    ).toThrow(MemoryStoreValidationError)

    // YAML alias / anchor / tag
    expect(() =>
      parseMemoryEntryFile(
        serialized.replace(
          `title: ${JSON.stringify(original.title)}`,
          "title: *alias_ref",
        ),
      ),
    ).toThrow(MemoryStoreValidationError)
    expect(() =>
      parseMemoryEntryFile(
        serialized.replace(
          `title: ${JSON.stringify(original.title)}`,
          "title: !!js/function foo",
        ),
      ),
    ).toThrow(MemoryStoreValidationError)
  })

  it("enforces MEMORY_ENTRY_MAX_BYTES (4096 UTF-8 bytes) on serialization", () => {
    const oversizedBody = "汉".repeat(1400) // 4200 UTF-8 bytes > 4096
    expect(() =>
      serializeMemoryEntryFile({
        id: "mem_big",
        scope: "global",
        kind: "reference",
        title: "Oversized",
        origin: "user",
        userModified: false,
        pinned: false,
        revision: 1,
        createdAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_000_000,
        body: oversizedBody,
      }),
    ).toThrow(MemoryStoreValidationError)

    // Verify boundary right at 4096 bytes succeeds.
    const base = serializeMemoryEntryFile({
      id: "mem_exact",
      scope: "global",
      kind: "reference",
      title: "Exact",
      origin: "user",
      userModified: false,
      pinned: false,
      revision: 1,
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_000,
      body: "a",
    })
    const remaining = MEMORY_ENTRY_MAX_BYTES - Buffer.byteLength(base, "utf8")
    const exact = serializeMemoryEntryFile({
      id: "mem_exact",
      scope: "global",
      kind: "reference",
      title: "Exact",
      origin: "user",
      userModified: false,
      pinned: false,
      revision: 1,
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_000,
      body: "a".repeat(1 + remaining),
    })
    expect(Buffer.byteLength(exact, "utf8")).toBe(MEMORY_ENTRY_MAX_BYTES)
  })

  it("strips dangerous invisible/bidi/control characters while preserving CJK, accents, tabs, and newlines", () => {
    const input =
      "Hello\u200B\u202EWorld\u2066\u2069\u0007\u0085\t中文\nÉCOLE café"
    expect(sanitizeMemoryText(input)).toBe("HelloWorld\t中文\nÉCOLE café")

    // Content fingerprint normalizes NFC, whitespace, and case.
    expect(computeMemoryFingerprint("  E\u0301COLE   中文\nTest  ")).toBe(
      computeMemoryFingerprint("école 中文 test"),
    )
  })

  it("rejects path traversal, absolute paths, null bytes, and symlinks", async () => {
    const root = await makeTempDir()
    const outside = await makeTempDir("yakitori-outside-")
    writeFileSync(join(outside, "secret.md"), "secret", "utf8")
    mkdirSync(join(root, "global"), { recursive: true })
    symlinkSync(join(outside, "secret.md"), join(root, "global", "link.md"))
    symlinkSync(outside, join(root, "linked-dir"))

    expect(() => resolveSafeMemoryPath(root, "../evil.md")).toThrow(
      MemoryStoreValidationError,
    )
    expect(() => resolveSafeMemoryPath(root, "global/../../evil.md")).toThrow(
      MemoryStoreValidationError,
    )
    expect(() => resolveSafeMemoryPath(root, "/etc/passwd")).toThrow(
      MemoryStoreValidationError,
    )
    expect(() => resolveSafeMemoryPath(root, "global/bad\0.md")).toThrow(
      MemoryStoreValidationError,
    )
    expect(() => resolveSafeMemoryPath(root, "global/link.md")).toThrow(
      MemoryStoreValidationError,
    )
    expect(() => resolveSafeMemoryPath(root, "linked-dir/file.md")).toThrow(
      MemoryStoreValidationError,
    )
    expect(() =>
      writeMemoryFileAtomic(root, "global/link.md", "overwrite"),
    ).toThrow(MemoryStoreValidationError)
    expect(() => removeMemoryFileSafe(root, "global/link.md")).toThrow(
      MemoryStoreValidationError,
    )
  })

  it("renders MEMORY.md deterministically and strictly enforces 8 KiB byte budget with omitted footer", () => {
    const ordered = renderMemoryIndex({
      scope: "global",
      title: "Global Memory",
      entries: [
        {
          id: "mem_b",
          title: "Unpinned newer",
          relativePath: "global/mem_b.md",
          summary: "Summary B",
          pinned: false,
          updatedAtMs: 200,
        },
        {
          id: "mem_c",
          title: "Pinned older",
          relativePath: "global/mem_c.md",
          summary: "Summary C",
          pinned: true,
          updatedAtMs: 100,
        },
        {
          id: "mem_a",
          title: "Unpinned tie A [bracket]\nnewline",
          relativePath: "global/mem_a.md",
          summary: "Summary A",
          pinned: false,
          updatedAtMs: 200,
        },
      ],
    })
    const lines = ordered.text.trim().split("\n")
    expect(lines[2]).toContain("Pinned older")
    expect(lines[3]).toContain("Unpinned tie A \\[bracket\\] newline")
    expect(lines[4]).toContain("Unpinned newer")
    expect(ordered.omittedCount).toBe(0)

    // Truncation at default 8 KiB budget
    const manyEntries = Array.from({ length: 120 }, (_, i) => ({
      id: `mem_${String(i).padStart(3, "0")}`,
      title: `Entry ${i} with a descriptive title`,
      relativePath: `global/mem_${String(i).padStart(3, "0")}.md`,
      summary: "x".repeat(140),
      pinned: i < 2,
      updatedAtMs: 1_700_000_000_000 - i * 1000,
    }))
    const truncated = renderMemoryIndex({
      scope: "global",
      title: "Global Memory",
      entries: manyEntries,
    })
    expect(truncated.byteCount).toBeLessThanOrEqual(MEMORY_INDEX_MAX_BYTES)
    expect(Buffer.byteLength(truncated.text, "utf8")).toBe(truncated.byteCount)
    expect(truncated.includedCount).toBeGreaterThan(0)
    expect(truncated.omittedCount).toBe(
      manyEntries.length - truncated.includedCount,
    )
    expect(truncated.text).toContain(
      `... and ${truncated.omittedCount} more memories; use memory_search to find them.`,
    )
  })

  it("resolves identical project memory keys across Git worktrees and marks tmp paths ephemeral", async () => {
    const tmpWorkspace = await makeTempDir("yakitori-ephemeral-")
    expect(resolveProjectMemoryKey({ projectRoot: tmpWorkspace })).toEqual({
      ephemeral: true,
    })

    // Simulate a main repo and a linked worktree sharing the same .git commonDir.
    const sandbox = await makeTempDir("yakitori-git-key-")
    const mainRepo = join(sandbox, "my-repo")
    const mainGitDir = join(mainRepo, ".git")
    const worktreeGitMeta = join(mainGitDir, "worktrees", "feature-branch")
    const linkedWorktree = join(sandbox, "my-repo-feature")
    mkdirSync(worktreeGitMeta, { recursive: true })
    mkdirSync(linkedWorktree, { recursive: true })
    writeFileSync(join(worktreeGitMeta, "commondir"), "../..\n", "utf8")
    writeFileSync(
      join(linkedWorktree, ".git"),
      `gitdir: ${worktreeGitMeta}\n`,
      "utf8",
    )

    const mainKey = resolveProjectMemoryKey({
      projectRoot: mainRepo,
      isEphemeralPath: () => false,
    })
    const worktreeKey = resolveProjectMemoryKey({
      projectRoot: linkedWorktree,
      isEphemeralPath: () => false,
    })
    expect(mainKey.ephemeral).toBe(false)
    expect(worktreeKey).toEqual(mainKey)
    if (!mainKey.ephemeral) {
      expect(mainKey.projectKey).toMatch(/^my-repo-[0-9a-f]{16}$/)
    }
  })
})

describe("SqliteMemoryStore", () => {
  it("keeps an invalid batch off disk and refuses to undo over a hand edit", async () => {
    const root = await makeTempDir()
    const memoryRoot = join(root, "memory")
    const target = { mateId: "mate_test", scope: "global" } as const
    const first = {
      kind: "preference",
      title: "Language",
      body: "Chinese",
      pinned: false,
      externalIdentity: "first",
    } as const
    const second = {
      ...first,
      title: "Editor",
      body: "Vim",
      externalIdentity: "second",
    }
    const store = new SqliteMemoryStore(openDb(join(root, "journal.db")), {
      memoryRoot,
    })
    expect(() =>
      store.importEntries(
        target,
        "gemini",
        [first, { ...second, body: "汉".repeat(1500) }],
        memoryRoot,
      ),
    ).toThrow(MemoryStoreValidationError)
    expect(store.listEntries(target)).toHaveLength(0)
    expect(existsSync(memoryRoot)).toBe(false)

    const revision = store.importEntries(
      target,
      "gemini",
      [first, second],
      memoryRoot,
    )
    const editor = store
      .listEntries(target)
      .find((entry) => entry.title === "Editor")
    if (!editor) throw new Error("Missing imported memory")
    const path = join(memoryRoot, editor.relativePath)
    const text = readFileSync(path, "utf8")
    writeFileSync(path, `${text}\nMy edit`)
    expect(() => store.undoImport(target.mateId, revision, memoryRoot)).toThrow(
      MemoryStoreConflictError,
    )
    expect(store.listEntries(target)).toHaveLength(2)
    expect(readFileSync(path, "utf8")).toContain("My edit")
    writeFileSync(path, text)
    expect(store.undoImport(target.mateId, revision, memoryRoot)).toBe(2)
    expect(existsSync(path)).toBe(false)
    expect(store.searchEntries({ ...target, query: "Chinese" })).toHaveLength(0)
    expect(store.reviewImports(target, [first, second])).toEqual([
      "ready",
      "ready",
    ])
  })

  it("persists across real SQLite reopen without touching PRAGMA user_version", async () => {
    const root = await makeTempDir()
    const dbPath = join(root, "memory.sqlite")
    const memoryRoot = join(root, "memory")

    const db1 = openDb(dbPath)
    db1.exec("PRAGMA user_version = 42")
    const store1 = new SqliteMemoryStore(db1, { now: () => 1_700_000_000_000 })
    expect(Number(db1.prepare("PRAGMA user_version").get()?.user_version)).toBe(
      42,
    )

    const created = store1.createEntry({
      mateId: "mate_default",
      scope: "global",
      kind: "preference",
      title: "Prefer pnpm",
      body: "Always use pnpm in this workspace.",
      memoryRoot,
    })
    store1.setThreadMemoryMode("staged_thread_no_session_row", "excluded")
    closeSqliteDatabase(db1)

    const db2 = openDb(dbPath)
    initializeMemoryTables(db2)
    expect(Number(db2.prepare("PRAGMA user_version").get()?.user_version)).toBe(
      42,
    )
    const store2 = new SqliteMemoryStore(db2, { now: () => 1_700_000_001_000 })

    expect(store2.getEntry("mate_default", created.id)).toEqual(created)
    expect(store2.getThreadMemoryMode("staged_thread_no_session_row")).toBe(
      "excluded",
    )
    expect(store2.getThreadMemoryMode("unknown_thread")).toBe("enabled")

    // Verify readEntry updates readCount in SQLite without touching Markdown files.
    const entryDiskPath = join(memoryRoot, created.relativePath)
    const indexDiskPath = join(memoryRoot, "global/MEMORY.md")
    const entryBefore = readFileSync(entryDiskPath, "utf8")
    const indexBefore = readFileSync(indexDiskPath, "utf8")
    const mtimeBefore = statSync(entryDiskPath).mtimeMs

    const read = store2.readEntry({
      mateId: "mate_default",
      relativePath: created.relativePath,
    })
    expect(read?.readCount).toBe(1)
    expect(read?.lastReadAtMs).toBe(1_700_000_001_000)
    expect(readFileSync(entryDiskPath, "utf8")).toBe(entryBefore)
    expect(readFileSync(indexDiskPath, "utf8")).toBe(indexBefore)
    expect(statSync(entryDiskPath).mtimeMs).toBe(mtimeBefore)
  })

  it("recovers pending outbox after crash and does not clobber conflicting hand edits", async () => {
    const root = await makeTempDir()
    const dbPath = join(root, "memory.sqlite")
    const memoryRoot = join(root, "memory")

    // Phase 1: commit entry WITHOUT flushing to disk (simulates crash before flush).
    const db1 = openDb(dbPath)
    const store1 = new SqliteMemoryStore(db1, { now: () => 1_700_000_000_000 })
    const entry1 = store1.createEntry({
      mateId: "mate_default",
      scope: "global",
      kind: "profile",
      title: "Crash recovery target",
      body: "Should materialize on startup recovery.",
      // Omit memoryRoot so outbox remains pending in SQLite.
    })
    expect(existsSync(join(memoryRoot, entry1.relativePath))).toBe(false)
    closeSqliteDatabase(db1)

    // Phase 2: reopen and recover pending outbox -> file & MEMORY.md materialize.
    const db2 = openDb(dbPath)
    const store2 = new SqliteMemoryStore(db2, { now: () => 1_700_000_005_000 })
    const recovered = store2.recoverPendingOutbox("mate_default", memoryRoot)
    expect(recovered.conflicts).toEqual([])
    expect(recovered.flushed).toBeGreaterThanOrEqual(2)
    expect(existsSync(join(memoryRoot, entry1.relativePath))).toBe(true)
    expect(
      readFileSync(join(memoryRoot, "global/MEMORY.md"), "utf8"),
    ).toContain("Crash recovery target")

    // Phase 3: queue an update without flushing, then externally hand-edit the disk file.
    store2.updateEntry({
      mateId: "mate_default",
      id: entry1.id,
      expectedRevision: 1,
      body: "SQLite queued update that would conflict",
      // Omit memoryRoot to leave pending in outbox.
    })
    const externalHandEdit = serializeMemoryEntryFile({
      id: entry1.id,
      scope: "global",
      kind: "profile",
      title: "Crash recovery target",
      origin: "user",
      userModified: false,
      pinned: false,
      revision: 1,
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_000,
      body: "User hand-edited content that must NOT be clobbered.",
    })
    writeFileSync(
      join(memoryRoot, entry1.relativePath),
      externalHandEdit,
      "utf8",
    )
    const externalSha = sha256Hex(externalHandEdit)

    const conflictResult = store2.recoverPendingOutbox(
      "mate_default",
      memoryRoot,
    )
    expect(conflictResult.conflicts).toHaveLength(1)
    expect(conflictResult.conflicts[0]?.relativePath).toBe(entry1.relativePath)
    expect(conflictResult.conflicts[0]?.actualSha256).toBe(externalSha)
    expect(readFileSync(join(memoryRoot, entry1.relativePath), "utf8")).toBe(
      externalHandEdit,
    )
  })

  it("detects disk hand edits via syncFromDisk, preserves origin and externalIdentity, bumps revision, and updates MEMORY.md", async () => {
    const root = await makeTempDir()
    const memoryRoot = join(root, "memory")
    let clock = 1_700_000_000_000
    const db = openDb()
    const store = new SqliteMemoryStore(db, {
      now: () => {
        clock += 1000
        return clock
      },
      memoryRoot,
    })

    const created = store.createEntry({
      mateId: "mate_default",
      scope: "global",
      kind: "preference",
      title: "Imported coding style",
      body: "Original imported preference.",
      origin: "imported",
      externalIdentity: "chatgpt:mem_ext_42",
      importSource: {
        platform: "chatgpt",
        importedAtMs: 1_700_000_000_000,
        externalIdentity: "chatgpt:mem_ext_42",
      },
    })
    expect(created.origin).toBe("imported")
    expect(created.userModified).toBe(false)
    expect(created.revision).toBe(1)

    // Hand-edit the markdown file on disk.
    const filePath = join(memoryRoot, created.relativePath)
    const raw = readFileSync(filePath, "utf8")
    const edited = raw
      .replace("Imported coding style", "Hand-edited coding style")
      .replace(
        "Original imported preference.",
        "Updated manually by user on disk.",
      )
    writeFileSync(filePath, edited, "utf8")

    const syncResult = store.syncFromDisk("mate_default", memoryRoot)
    expect(syncResult).toEqual({ synced: 1, userModifiedDetected: 1 })

    const updated = store.getEntry("mate_default", created.id)
    expect(updated?.userModified).toBe(true)
    expect(updated?.origin).toBe("imported")
    expect(updated?.externalIdentity).toBe("chatgpt:mem_ext_42")
    expect(updated?.revision).toBe(2)
    expect(updated?.title).toBe("Hand-edited coding style")
    expect(updated?.body).toBe("Updated manually by user on disk.")

    // MEMORY.md and FTS search reflect the hand edit.
    expect(
      readFileSync(join(memoryRoot, "global/MEMORY.md"), "utf8"),
    ).toContain("Hand-edited coding style")
    expect(
      store.searchEntries({
        mateId: "mate_default",
        query: "manually by user",
      }),
    ).toHaveLength(1)

    // Second sync with no further edits is idempotent.
    expect(store.syncFromDisk("mate_default", memoryRoot)).toEqual({
      synced: 0,
      userModifiedDetected: 0,
    })

    // Optimistic concurrency rejects stale expectedRevision.
    expect(() =>
      store.updateEntry({
        mateId: "mate_default",
        id: created.id,
        expectedRevision: 1,
        body: "Stale write",
      }),
    ).toThrow(MemoryStoreConflictError)
  })

  it("maintains search parity across 2-char CJK, 3-char CJK, ASCII symbols, % literal, and accented case-folding", () => {
    const db = openDb()
    const store = new SqliteMemoryStore(db, { now: () => 1_700_000_000_000 })

    const cjk = store.createEntry({
      mateId: "mate_default",
      scope: "global",
      kind: "reference",
      title: "中文检索规则",
      body: "确保中文检索在两字和三字查询下行为一致。",
    })
    const pragma = store.createEntry({
      mateId: "mate_default",
      scope: "global",
      kind: "procedure",
      title: "SQLite versioning",
      body: "Never touch PRAGMA user_version in memory migrations; keep 100% isolated.",
    })
    const french = store.createEntry({
      mateId: "mate_default",
      scope: "global",
      kind: "profile",
      title: "ÉCOLE Polytechnique",
      body: "Studied distributed systems at ÉCOLE.",
    })

    // 2-char Chinese (literal scan) and 3-char Chinese (FTS5 trigram + literal verify)
    expect(
      store
        .searchEntries({ mateId: "mate_default", query: "中文" })
        .map((e) => e.id),
    ).toEqual([cjk.id])
    expect(
      store
        .searchEntries({ mateId: "mate_default", query: "中文检" })
        .map((e) => e.id),
    ).toEqual([cjk.id])

    // ASCII symbol & spaces
    expect(
      store
        .searchEntries({ mateId: "mate_default", query: "PRAGMA user_version" })
        .map((e) => e.id),
    ).toEqual([pragma.id])

    // '%' must be matched literally, NOT as a SQL LIKE wildcard matching all rows.
    expect(
      store
        .searchEntries({ mateId: "mate_default", query: "%" })
        .map((e) => e.id),
    ).toEqual([pragma.id])

    // Accented case-folding (both NFC and NFD query forms)
    expect(
      store
        .searchEntries({ mateId: "mate_default", query: "éco" })
        .map((e) => e.id),
    ).toEqual([french.id])
    expect(
      store
        .searchEntries({ mateId: "mate_default", query: "e\u0301co" })
        .map((e) => e.id),
    ).toEqual([french.id])
  })

  it("forgets an entry cleanly: removes file, search hit, index row, purges revision bodies, and writes tombstone", async () => {
    const root = await makeTempDir()
    const memoryRoot = join(root, "memory")
    const db = openDb()
    const store = new SqliteMemoryStore(db, {
      now: () => 1_700_000_000_000,
      memoryRoot,
    })

    const created = store.createEntry({
      mateId: "mate_default",
      scope: "global",
      kind: "profile",
      title: "Private secret token",
      body: "Sensitive passphrase alpha-omega-999.",
      externalIdentity: "ext:secret-1",
    })
    const revBefore = store.getPolicyRevision("mate_default")
    const diskPath = join(memoryRoot, created.relativePath)
    expect(existsSync(diskPath)).toBe(true)

    const tombstone = store.forgetEntry({
      mateId: "mate_default",
      id: created.id,
      reason: "privacy",
    })
    expect(tombstone.entryId).toBe(created.id)
    expect(tombstone.reason).toBe("privacy")
    expect(tombstone.externalIdentity).toBe("ext:secret-1")
    expect(tombstone.contentFingerprint).toBe(created.contentFingerprint)

    expect(existsSync(diskPath)).toBe(false)
    expect(store.getEntry("mate_default", created.id)).toBeUndefined()
    expect(
      store.searchEntries({
        mateId: "mate_default",
        query: "alpha-omega-999",
      }),
    ).toEqual([])
    expect(
      readFileSync(join(memoryRoot, "global/MEMORY.md"), "utf8"),
    ).not.toContain("Private secret token")

    // Verify no recoverable body remains in memory_revision_items for this entry.
    const revisionItems = db
      .prepare(
        "SELECT before_state_json, after_state_json FROM memory_revision_items WHERE entry_id = ?",
      )
      .all(created.id) as unknown as ReadonlyArray<
      Readonly<{
        before_state_json: string | null
        after_state_json: string | null
      }>
    >
    expect(revisionItems.length).toBeGreaterThanOrEqual(2)
    for (const item of revisionItems) {
      expect(item.before_state_json).toBeNull()
      expect(item.after_state_json).toBeNull()
    }

    const stats = store.getStats("mate_default")
    expect(stats.activeCount).toBe(0)
    expect(stats.forgottenCount).toBe(1)
    expect(store.getPolicyRevision("mate_default")).not.toBe(revBefore)
  })

  it("supports archive/restore lifecycle and policy revision changes on settings", async () => {
    const root = await makeTempDir()
    const memoryRoot = join(root, "memory")
    const db = openDb()
    const store = new SqliteMemoryStore(db, {
      now: () => 1_700_000_000_000,
      memoryRoot,
    })

    const created = store.createEntry({
      mateId: "mate_default",
      scope: "project",
      projectKey: "demo-0123456789abcdef",
      kind: "project",
      title: "Architecture note",
      body: "Core must not import server.",
    })
    const indexPath = join(
      memoryRoot,
      "projects/demo-0123456789abcdef/MEMORY.md",
    )
    expect(readFileSync(indexPath, "utf8")).toContain("Architecture note")

    const archived = store.archiveEntry({
      mateId: "mate_default",
      id: created.id,
      expectedRevision: 1,
    })
    expect(archived.status).toBe("archived")
    expect(archived.revision).toBe(2)
    expect(readFileSync(indexPath, "utf8")).not.toContain("Architecture note")
    expect(
      store.getStats("mate_default", "demo-0123456789abcdef").archivedCount,
    ).toBe(1)

    const restored = store.restoreEntry({
      mateId: "mate_default",
      id: created.id,
      expectedRevision: 2,
    })
    expect(restored.status).toBe("active")
    expect(restored.revision).toBe(3)
    expect(readFileSync(indexPath, "utf8")).toContain("Architecture note")

    const rev1 = store.getPolicyRevision(
      "mate_default",
      "demo-0123456789abcdef",
    )
    store.setThreadMemoryMode("thread_1", "disabled")
    const rev2 = store.getPolicyRevision(
      "mate_default",
      "demo-0123456789abcdef",
    )
    expect(rev2).not.toBe(rev1)
    store.deleteThreadMemoryMode("thread_1")
    expect(store.getThreadMemoryMode("thread_1")).toBe("enabled")
  })
})
