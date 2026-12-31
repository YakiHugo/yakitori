import { randomUUID } from "node:crypto"
import { lstatSync, readdirSync, readFileSync } from "node:fs"
import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import {
  MEMORY_ENTRY_MAX_BYTES,
  MEMORY_INDEX_MAX_BYTES,
  type MemoryEntry,
  type MemoryForgetReason,
  type MemoryImportSource,
  type MemoryIndexStats,
  type MemoryKind,
  type MemoryOrigin,
  type MemoryScope,
  type MemoryStatus,
  type MemoryTombstone,
  memoryForgetReasons,
  memoryKinds,
  memoryOrigins,
  memoryScopes,
  memoryStatuses,
  type ThreadMemoryMode,
  threadMemoryModes,
} from "../protocol/memory.ts"
import { literalMatches } from "../shared/literal-matches.ts"
import {
  computeMemoryFingerprint,
  deriveMemorySummary,
  isValidProjectKey,
  MemoryStoreConflictError,
  MemoryStoreNotFoundError,
  MemoryStoreValidationError,
  parseMemoryEntryFile,
  type RenderedMemoryIndex,
  removeMemoryFileSafe,
  renderMemoryIndex,
  resolveSafeMemoryPath,
  sanitizeMemorySingleLine,
  sanitizeMemoryText,
  serializeMemoryEntryFile,
  sha256Hex,
  truncateCodePoints,
  writeMemoryFileAtomic,
} from "./memory-files.ts"

const CURRENT_MEMORY_SCHEMA_VERSION = 1

type MemoryEntryRow = Readonly<{
  rowid: number
  id: string
  mate_id: string
  scope: MemoryScope
  project_key: string
  relative_path: string
  kind: MemoryKind
  title: string
  summary: string
  body: string
  origin: MemoryOrigin
  user_modified: number
  status: MemoryStatus
  pinned: number
  revision: number
  import_source_json: string | null
  source_thread_id: string | null
  external_identity: string | null
  content_fingerprint: string
  content_sha256: string
  written_sha256: string
  file_mtime_ms: number | null
  file_size_bytes: number | null
  read_count: number
  last_read_at_ms: number | null
  created_at_ms: number
  updated_at_ms: number
}>

type MemoryTombstoneRow = Readonly<{
  id: string
  mate_id: string
  entry_id: string
  external_identity: string | null
  content_fingerprint: string
  reason: MemoryForgetReason
  created_at_ms: number
}>

type MemoryOutboxRow = Readonly<{
  id: number
  mate_id: string
  operation: "write_entry" | "delete_entry" | "write_index"
  relative_path: string
  expected_prior_sha256: string | null
  payload_text: string | null
  payload_sha256: string | null
  created_at_ms: number
}>

export type SqliteMemoryStoreOptions = Readonly<{
  now?: () => number
  memoryRoot?: string
}>

export type CreateMemoryEntryInput = Readonly<{
  id?: string
  mateId: string
  scope: MemoryScope
  projectKey?: string
  relativePath?: string
  kind: MemoryKind
  title: string
  summary?: string
  body: string
  origin?: MemoryOrigin
  userModified?: boolean
  status?: MemoryStatus
  pinned?: boolean
  importSource?: MemoryImportSource
  sourceThreadId?: string
  externalIdentity?: string
  memoryRoot?: string
}>

export type MemoryImportItem = Readonly<{
  title: string
  body: string
  kind: MemoryKind
  pinned: boolean
  externalIdentity: string
  sourceId?: string
}>

type ImportTarget = Readonly<{
  mateId: string
  scope: MemoryScope
  projectKey?: string
}>

export type UpdateMemoryEntryInput = Readonly<{
  mateId: string
  id: string
  expectedRevision?: number
  kind?: MemoryKind
  title?: string
  summary?: string
  body?: string
  pinned?: boolean
  status?: MemoryStatus
  userModified?: boolean
  memoryRoot?: string
}>

export type ArchiveMemoryEntryInput = Readonly<{
  mateId: string
  id: string
  expectedRevision?: number
  memoryRoot?: string
}>

export type ForgetMemoryEntryInput = Readonly<{
  mateId: string
  id: string
  expectedRevision?: number
  reason?: MemoryForgetReason
  memoryRoot?: string
}>

export type ListMemoryEntriesInput = Readonly<{
  mateId: string
  scope?: "all" | MemoryScope
  projectKey?: string
  status?: MemoryStatus | readonly MemoryStatus[]
  limit?: number
}>

export type ReadMemoryEntryInput = Readonly<{
  mateId: string
  id?: string
  relativePath?: string
}>

export type SearchMemoryEntriesInput = Readonly<{
  mateId: string
  projectKey?: string
  scope?: "all" | MemoryScope
  status?: MemoryStatus | readonly MemoryStatus[]
  query: string
  limit?: number
}>

export type MemoryOutboxConflict = Readonly<{
  outboxId: number
  operation: "write_entry" | "delete_entry"
  relativePath: string
  expectedPriorSha256: string | null
  actualSha256: string
}>

export type MemoryOutboxFlushResult = Readonly<{
  flushed: number
  conflicts: readonly MemoryOutboxConflict[]
}>

export type MemorySyncResult = Readonly<{
  synced: number
  userModifiedDetected: number
}>

export type RenderedMemoryIndexes = Readonly<{
  global: RenderedMemoryIndex
  project?: RenderedMemoryIndex
}>

export function createMemoryEntryId(): string {
  return `mem_${randomUUID()}`
}

export function initializeMemoryTables(database: DatabaseSync): void {
  const manageTransaction = !database.isTransaction
  if (manageTransaction) database.exec("BEGIN IMMEDIATE")
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS memory_schema_version (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        version INTEGER NOT NULL
      ) STRICT;
    `)
    const versionRow = database
      .prepare("SELECT version FROM memory_schema_version WHERE singleton = 1")
      .get() as Readonly<{ version: number }> | undefined
    if (
      versionRow !== undefined &&
      versionRow.version > CURRENT_MEMORY_SCHEMA_VERSION
    ) {
      throw new Error(
        `Unsupported memory schema version: ${versionRow.version}`,
      )
    }

    database.exec(`
      CREATE TABLE IF NOT EXISTS memory_entries (
        id TEXT NOT NULL UNIQUE,
        mate_id TEXT NOT NULL,
        scope TEXT NOT NULL CHECK (scope IN ('global', 'project')),
        project_key TEXT NOT NULL DEFAULT '',
        relative_path TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN (
          'profile', 'preference', 'feedback', 'project', 'reference', 'procedure'
        )),
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        body TEXT NOT NULL,
        origin TEXT NOT NULL CHECK (origin IN (
          'user', 'imported', 'extracted', 'consolidated'
        )),
        user_modified INTEGER NOT NULL DEFAULT 0 CHECK (user_modified IN (0, 1)),
        status TEXT NOT NULL CHECK (status IN ('active', 'observation', 'archived')),
        pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
        revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
        import_source_json TEXT,
        source_thread_id TEXT,
        external_identity TEXT,
        content_fingerprint TEXT NOT NULL,
        content_sha256 TEXT NOT NULL,
        written_sha256 TEXT NOT NULL,
        file_mtime_ms INTEGER,
        file_size_bytes INTEGER,
        read_count INTEGER NOT NULL DEFAULT 0 CHECK (read_count >= 0),
        last_read_at_ms INTEGER,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE (mate_id, relative_path)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_entries_scope_order
        ON memory_entries (mate_id, scope, project_key, status, pinned DESC, updated_at_ms DESC, id ASC);

      CREATE INDEX IF NOT EXISTS memory_entries_fingerprint
        ON memory_entries (mate_id, content_fingerprint);

      CREATE INDEX IF NOT EXISTS memory_entries_external_identity
        ON memory_entries (mate_id, external_identity);

      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        title,
        summary,
        body,
        content='memory_entries',
        content_rowid='rowid',
        tokenize='trigram'
      );

      CREATE TABLE IF NOT EXISTS memory_evidence (
        id TEXT PRIMARY KEY,
        entry_id TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        source_thread_id TEXT,
        source_rollout_id TEXT,
        source_item_id TEXT,
        source_turn_id TEXT,
        evidence_hash TEXT NOT NULL,
        relationship TEXT NOT NULL,
        observed_at_ms INTEGER NOT NULL,
        revoked_at_ms INTEGER
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_evidence_entry
        ON memory_evidence (entry_id);

      CREATE TABLE IF NOT EXISTS memory_tombstones (
        id TEXT PRIMARY KEY,
        mate_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        external_identity TEXT,
        content_fingerprint TEXT NOT NULL,
        reason TEXT NOT NULL CHECK (reason IN (
          'user_forget', 'superseded', 'source_deleted', 'privacy'
        )),
        created_at_ms INTEGER NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_tombstones_mate
        ON memory_tombstones (mate_id, created_at_ms DESC, id ASC);

      CREATE TABLE IF NOT EXISTS memory_revisions (
        id TEXT PRIMARY KEY,
        mate_id TEXT NOT NULL,
        source TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS memory_revision_items (
        id TEXT PRIMARY KEY,
        revision_id TEXT NOT NULL REFERENCES memory_revisions(id) ON DELETE CASCADE,
        entry_id TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN (
          'create', 'update', 'archive', 'restore', 'forget', 'sync_user_edit'
        )),
        before_state_json TEXT,
        after_state_json TEXT,
        expected_after_revision INTEGER,
        created_at_ms INTEGER NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_revision_items_entry
        ON memory_revision_items (entry_id);

      CREATE INDEX IF NOT EXISTS memory_revision_items_revision
        ON memory_revision_items (revision_id);

      CREATE TABLE IF NOT EXISTS memory_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        mate_id TEXT NOT NULL,
        operation TEXT NOT NULL CHECK (operation IN ('write_entry', 'delete_entry', 'write_index')),
        relative_path TEXT NOT NULL,
        expected_prior_sha256 TEXT,
        payload_text TEXT,
        payload_sha256 TEXT,
        created_at_ms INTEGER NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS memory_outbox_mate
        ON memory_outbox (mate_id, id ASC);

      CREATE TABLE IF NOT EXISTS thread_memory_settings (
        thread_id TEXT PRIMARY KEY,
        memory_mode TEXT NOT NULL CHECK (memory_mode IN ('enabled', 'disabled', 'excluded')),
        updated_at_ms INTEGER NOT NULL
      ) STRICT;
    `)

    database
      .prepare(
        `
        INSERT INTO memory_schema_version (singleton, version)
        VALUES (1, ?)
        ON CONFLICT (singleton) DO UPDATE SET version = excluded.version
      `,
      )
      .run(CURRENT_MEMORY_SCHEMA_VERSION)

    if (manageTransaction) database.exec("COMMIT")
  } catch (error) {
    if (manageTransaction && database.isTransaction) {
      database.exec("ROLLBACK")
    }
    throw error
  }
}

export class SqliteMemoryStore {
  readonly #database: DatabaseSync
  readonly #now: () => number
  readonly #defaultMemoryRoot?: string

  constructor(database: DatabaseSync, options?: SqliteMemoryStoreOptions) {
    this.#database = database
    this.#now = options?.now ?? (() => Date.now())
    if (options?.memoryRoot !== undefined) {
      this.#defaultMemoryRoot = options.memoryRoot
    }
    initializeMemoryTables(database)
  }

  rebuildFtsIndex(): void {
    this.#database.exec("INSERT INTO memory_fts(memory_fts) VALUES('rebuild')")
  }

  createEntry(input: CreateMemoryEntryInput): MemoryEntry {
    const created = this.#inTransaction(() => this.#insertEntry(input))
    const memoryRoot = input.memoryRoot ?? this.#defaultMemoryRoot
    if (memoryRoot !== undefined) this.flushOutbox(input.mateId, memoryRoot)
    return created
  }

  reviewImports(target: ImportTarget, items: readonly MemoryImportItem[]) {
    const projectKey = normalizeProjectKeyForScope(
      target.scope,
      target.projectKey,
    )
    const existing = this.#database.prepare(`
      SELECT 1 FROM memory_entries WHERE mate_id = ? AND scope = ? AND project_key = ?
      AND (external_identity = ? OR content_fingerprint = ? OR id = ?) LIMIT 1
    `)
    // Tombstones carry no scope. Fail closed for matching content within a Mate.
    const forgotten = new Set(
      this.listTombstones(target.mateId).flatMap((row) => [
        row.contentFingerprint,
        row.externalIdentity,
        row.entryId,
      ]),
    )
    const seen = new Set<string>()
    return items.map((item) => {
      const fingerprint = computeMemoryFingerprint(
        `${item.title}\n${item.body}`,
      )
      const keys = [item.externalIdentity, fingerprint, item.sourceId ?? ""]
      if (keys.some((key) => forgotten.has(key))) return "forgotten"
      if (
        seen.has(item.externalIdentity) ||
        seen.has(fingerprint) ||
        existing.get(target.mateId, target.scope, projectKey, ...keys)
      )
        return "duplicate"
      seen.add(item.externalIdentity)
      seen.add(fingerprint)
      return "ready"
    })
  }

  importEntries(
    target: ImportTarget,
    platform: MemoryImportSource["platform"],
    items: readonly MemoryImportItem[],
    memoryRoot: string,
  ): string {
    const revisionId = `mrev_${randomUUID()}`
    const importedAtMs = this.#now()
    this.#inTransaction(() => {
      if (
        !items.length ||
        this.reviewImports(target, items).some((state) => state !== "ready")
      ) {
        throw new MemoryStoreConflictError(
          "Memory changed. Preview the import again.",
        )
      }
      this.#database
        .prepare(`
        INSERT INTO memory_revisions (id, mate_id, source, created_at_ms)
        VALUES (?, ?, 'import', ?)
      `)
        .run(revisionId, target.mateId, importedAtMs)
      for (const item of items) {
        this.#insertEntry(
          {
            ...target,
            title: item.title,
            kind: item.kind,
            pinned: item.pinned,
            body: item.body,
            origin: "imported",
            externalIdentity: item.externalIdentity,
            importSource: {
              platform,
              importedAtMs,
              externalIdentity: item.externalIdentity,
            },
          },
          revisionId,
        )
      }
      this.#enqueueScopeIndex(
        target.mateId,
        target.scope,
        target.projectKey ?? "",
        importedAtMs,
      )
    })
    this.flushOutbox(target.mateId, memoryRoot)
    return revisionId
  }

  undoImport(mateId: string, revisionId: string, memoryRoot: string): number {
    const count = this.#inTransaction(() => {
      const items = this.#database
        .prepare(`
        SELECT i.entry_id, i.expected_after_revision
        FROM memory_revision_items i JOIN memory_revisions r ON r.id = i.revision_id
        WHERE r.id = ? AND r.mate_id = ? AND r.source = 'import' AND i.action = 'create'
      `)
        .all(revisionId, mateId) as {
        entry_id: string
        expected_after_revision: number
      }[]
      if (!items.length) throw new MemoryStoreNotFoundError("Import not found.")
      for (const item of items) {
        const row = this.#getEntryRowById(mateId, item.entry_id)
        if (
          !row ||
          row.revision !== item.expected_after_revision ||
          row.origin !== "imported" ||
          row.user_modified ||
          sha256Hex(
            readFileIfExistsSafe(memoryRoot, row.relative_path)?.bytes ?? "",
          ) !== row.content_sha256
        ) {
          throw new MemoryStoreConflictError(
            "An imported memory changed. Undo cancelled.",
          )
        }
        this.#ftsDelete(row.rowid, row.title, row.summary, row.body)
        this.#database
          .prepare("DELETE FROM memory_entries WHERE id = ?")
          .run(row.id)
        this.#enqueueOutbox({
          mateId,
          operation: "delete_entry",
          relativePath: row.relative_path,
          expectedPriorSha256: row.content_sha256,
          payloadText: null,
          payloadSha256: null,
          nowMs: this.#now(),
        })
        if (item === items.at(-1))
          this.#enqueueScopeIndex(
            mateId,
            row.scope,
            row.project_key,
            this.#now(),
          )
      }
      // Reversing a create must allow a deliberate reimport, unlike Forget.
      this.#database
        .prepare("DELETE FROM memory_revisions WHERE id = ?")
        .run(revisionId)
      return items.length
    })
    this.flushOutbox(mateId, memoryRoot)
    return count
  }

  #insertEntry(
    input: CreateMemoryEntryInput,
    batchRevision?: string,
  ): MemoryEntry {
    requireNonEmpty(input.mateId, "mateId")
    assertMemoryScope(input.scope)
    assertMemoryKind(input.kind)
    const origin = input.origin ?? "user"
    assertMemoryOrigin(origin)
    const status = input.status ?? "active"
    assertMemoryStatus(status)

    const projectKey = normalizeProjectKeyForScope(
      input.scope,
      input.projectKey,
    )
    const id = input.id?.trim() || createMemoryEntryId()
    const cleanTitle = sanitizeMemorySingleLine(input.title)
    if (cleanTitle === "") {
      throw new MemoryStoreValidationError(
        "Memory entry title must not be empty.",
      )
    }
    const cleanBody = sanitizeMemoryText(input.body)
    const cleanSummary =
      input.summary !== undefined
        ? truncateCodePoints(sanitizeMemorySingleLine(input.summary), 150)
        : deriveMemorySummary(cleanBody, cleanTitle)
    const relativePath = normalizeManagedRelativePath(
      input.scope,
      projectKey,
      input.relativePath ??
        defaultEntryRelativePath(input.scope, projectKey, id),
    )

    const nowMs = this.#now()
    const pinned = input.pinned ?? false
    const userModified = input.userModified ?? false
    const revision = 1

    const markdown = serializeMemoryEntryFile({
      id,
      scope: input.scope,
      ...(projectKey === "" ? {} : { projectKey }),
      kind: input.kind,
      title: cleanTitle,
      origin,
      userModified,
      pinned,
      revision,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      body: cleanBody,
    })
    const contentSha256 = sha256Hex(markdown)
    const contentFingerprint = computeMemoryFingerprint(
      `${cleanTitle}\n${cleanBody}`,
    )

    const insert = this.#database
      .prepare(`
          INSERT INTO memory_entries (
            id, mate_id, scope, project_key, relative_path,
            kind, title, summary, body, origin, user_modified,
            status, pinned, revision,
            import_source_json, source_thread_id, external_identity,
            content_fingerprint, content_sha256, written_sha256,
            file_mtime_ms, file_size_bytes, read_count, last_read_at_ms,
            created_at_ms, updated_at_ms
          ) VALUES (
            ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?,
            ?, ?, ?,
            ?, ?, ?,
            ?, ?, ?,
            NULL, NULL, 0, NULL,
            ?, ?
          )
        `)
      .run(
        id,
        input.mateId,
        input.scope,
        projectKey,
        relativePath,
        input.kind,
        cleanTitle,
        cleanSummary,
        cleanBody,
        origin,
        userModified ? 1 : 0,
        status,
        pinned ? 1 : 0,
        revision,
        input.importSource === undefined
          ? null
          : JSON.stringify(input.importSource),
        input.sourceThreadId ?? null,
        input.externalIdentity ?? null,
        contentFingerprint,
        contentSha256,
        "",
        nowMs,
        nowMs,
      )

    this.#ftsInsert(
      Number(insert.lastInsertRowid),
      cleanTitle,
      cleanSummary,
      cleanBody,
    )

    const row = this.#getEntryRowById(input.mateId, id)
    if (row === undefined) {
      throw new Error(`Failed to reload created memory entry '${id}'.`)
    }
    const created = rowToMemoryEntry(row)

    this.#recordRevision(
      {
        mateId: input.mateId,
        source: origin,
        summary: `Created memory '${cleanTitle}'`,
        entryId: id,
        action: "create",
        beforeState: undefined,
        afterState: created,
        expectedAfterRevision: revision,
        nowMs,
      },
      batchRevision,
    )

    this.#enqueueOutbox({
      mateId: input.mateId,
      operation: "write_entry",
      relativePath,
      expectedPriorSha256: null,
      payloadText: markdown,
      payloadSha256: contentSha256,
      nowMs,
    })

    if (status === "active" && !batchRevision) {
      this.#enqueueScopeIndex(input.mateId, input.scope, projectKey, nowMs)
    }
    return created
  }

  updateEntry(input: UpdateMemoryEntryInput): MemoryEntry {
    requireNonEmpty(input.mateId, "mateId")
    requireNonEmpty(input.id, "id")
    if (input.kind !== undefined) assertMemoryKind(input.kind)
    if (input.status !== undefined) assertMemoryStatus(input.status)

    let updated!: MemoryEntry
    this.#inTransaction(() => {
      const existing = this.#getEntryRowById(input.mateId, input.id)
      if (existing === undefined) {
        throw new MemoryStoreNotFoundError(
          `Memory entry '${input.id}' not found.`,
        )
      }
      if (
        input.expectedRevision !== undefined &&
        existing.revision !== input.expectedRevision
      ) {
        throw new MemoryStoreConflictError(
          `Memory entry '${input.id}' revision conflict: expected ${input.expectedRevision}, actual ${existing.revision}.`,
          { expected: input.expectedRevision, actual: existing.revision },
        )
      }

      const nextKind = input.kind ?? existing.kind
      const nextTitle =
        input.title !== undefined
          ? sanitizeMemorySingleLine(input.title)
          : existing.title
      if (nextTitle === "") {
        throw new MemoryStoreValidationError(
          "Memory entry title must not be empty.",
        )
      }
      const nextBody =
        input.body !== undefined
          ? sanitizeMemoryText(input.body)
          : existing.body
      const nextSummary =
        input.summary !== undefined
          ? truncateCodePoints(sanitizeMemorySingleLine(input.summary), 150)
          : input.body !== undefined || input.title !== undefined
            ? deriveMemorySummary(nextBody, nextTitle)
            : existing.summary
      const nextPinned = input.pinned ?? existing.pinned === 1
      const nextStatus = input.status ?? existing.status
      const nextUserModified =
        input.userModified ?? existing.user_modified === 1
      const nextRevision = existing.revision + 1
      const nowMs = this.#now()

      const markdown = serializeMemoryEntryFile({
        id: existing.id,
        scope: existing.scope,
        ...(existing.project_key === ""
          ? {}
          : { projectKey: existing.project_key }),
        kind: nextKind,
        title: nextTitle,
        origin: existing.origin,
        userModified: nextUserModified,
        pinned: nextPinned,
        revision: nextRevision,
        createdAtMs: existing.created_at_ms,
        updatedAtMs: nowMs,
        body: nextBody,
      })
      const contentSha256 = sha256Hex(markdown)
      const contentFingerprint = computeMemoryFingerprint(
        `${nextTitle}\n${nextBody}`,
      )

      const beforeEntry = rowToMemoryEntry(existing)
      this.#ftsDelete(
        existing.rowid,
        existing.title,
        existing.summary,
        existing.body,
      )
      this.#database
        .prepare(`
          UPDATE memory_entries
          SET kind = ?, title = ?, summary = ?, body = ?,
              user_modified = ?, status = ?, pinned = ?, revision = ?,
              content_fingerprint = ?, content_sha256 = ?, updated_at_ms = ?
          WHERE mate_id = ? AND id = ?
        `)
        .run(
          nextKind,
          nextTitle,
          nextSummary,
          nextBody,
          nextUserModified ? 1 : 0,
          nextStatus,
          nextPinned ? 1 : 0,
          nextRevision,
          contentFingerprint,
          contentSha256,
          nowMs,
          input.mateId,
          input.id,
        )
      this.#ftsInsert(existing.rowid, nextTitle, nextSummary, nextBody)

      const reloaded = this.#getEntryRowById(input.mateId, input.id)
      if (reloaded === undefined) {
        throw new Error(`Failed to reload updated memory entry '${input.id}'.`)
      }
      updated = rowToMemoryEntry(reloaded)

      this.#recordRevision({
        mateId: input.mateId,
        source: "update",
        summary: `Updated memory '${nextTitle}'`,
        entryId: existing.id,
        action: "update",
        beforeState: beforeEntry,
        afterState: updated,
        expectedAfterRevision: nextRevision,
        nowMs,
      })

      this.#enqueueOutbox({
        mateId: input.mateId,
        operation: "write_entry",
        relativePath: existing.relative_path,
        expectedPriorSha256:
          existing.written_sha256 === "" ? null : existing.written_sha256,
        payloadText: markdown,
        payloadSha256: contentSha256,
        nowMs,
      })

      if (existing.status === "active" || nextStatus === "active") {
        this.#enqueueScopeIndex(
          input.mateId,
          existing.scope,
          existing.project_key,
          nowMs,
        )
      }
    })

    const memoryRoot = input.memoryRoot ?? this.#defaultMemoryRoot
    if (memoryRoot !== undefined) {
      this.flushOutbox(input.mateId, memoryRoot)
    }
    return updated
  }

  archiveEntry(input: ArchiveMemoryEntryInput): MemoryEntry {
    return this.#transitionStatus(input, "archived", "archive")
  }

  restoreEntry(input: ArchiveMemoryEntryInput): MemoryEntry {
    return this.#transitionStatus(input, "active", "restore")
  }

  forgetEntry(input: ForgetMemoryEntryInput): MemoryTombstone {
    requireNonEmpty(input.mateId, "mateId")
    requireNonEmpty(input.id, "id")
    const reason = input.reason ?? "user_forget"
    assertMemoryForgetReason(reason)

    let tombstone!: MemoryTombstone
    this.#inTransaction(() => {
      const existing = this.#getEntryRowById(input.mateId, input.id)
      if (existing === undefined) {
        throw new MemoryStoreNotFoundError(
          `Memory entry '${input.id}' not found.`,
        )
      }
      if (
        input.expectedRevision !== undefined &&
        existing.revision !== input.expectedRevision
      ) {
        throw new MemoryStoreConflictError(
          `Memory entry '${input.id}' revision conflict: expected ${input.expectedRevision}, actual ${existing.revision}.`,
          { expected: input.expectedRevision, actual: existing.revision },
        )
      }

      const nowMs = this.#now()
      this.#ftsDelete(
        existing.rowid,
        existing.title,
        existing.summary,
        existing.body,
      )
      this.#database
        .prepare("DELETE FROM memory_entries WHERE mate_id = ? AND id = ?")
        .run(input.mateId, input.id)

      // Purge recoverable body/content from historical revision snapshots.
      this.#database
        .prepare(`
          UPDATE memory_revision_items
          SET before_state_json = NULL, after_state_json = NULL
          WHERE entry_id = ?
        `)
        .run(existing.id)

      this.#database
        .prepare(`
          UPDATE memory_evidence
          SET revoked_at_ms = ?
          WHERE entry_id = ? AND revoked_at_ms IS NULL
        `)
        .run(nowMs, existing.id)

      this.#recordRevision({
        mateId: input.mateId,
        source: reason,
        summary: `Forgot memory '${existing.id}'`,
        entryId: existing.id,
        action: "forget",
        beforeState: undefined,
        afterState: undefined,
        expectedAfterRevision: undefined,
        nowMs,
      })

      const tombstoneId = `tomb_${randomUUID()}`
      this.#database
        .prepare(`
          INSERT INTO memory_tombstones (
            id, mate_id, entry_id, external_identity,
            content_fingerprint, reason, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          tombstoneId,
          input.mateId,
          existing.id,
          existing.external_identity,
          existing.content_fingerprint,
          reason,
          nowMs,
        )

      tombstone = {
        id: tombstoneId,
        mateId: input.mateId,
        entryId: existing.id,
        ...(existing.external_identity === null
          ? {}
          : { externalIdentity: existing.external_identity }),
        contentFingerprint: existing.content_fingerprint,
        reason,
        createdAtMs: nowMs,
      }

      this.#enqueueOutbox({
        mateId: input.mateId,
        operation: "delete_entry",
        relativePath: existing.relative_path,
        expectedPriorSha256:
          existing.written_sha256 === "" ? null : existing.written_sha256,
        payloadText: null,
        payloadSha256: null,
        nowMs,
      })

      this.#enqueueScopeIndex(
        input.mateId,
        existing.scope,
        existing.project_key,
        nowMs,
      )
    })

    const memoryRoot = input.memoryRoot ?? this.#defaultMemoryRoot
    if (memoryRoot !== undefined) {
      this.flushOutbox(input.mateId, memoryRoot)
    }
    return tombstone
  }

  getEntry(mateId: string, id: string): MemoryEntry | undefined {
    const row = this.#getEntryRowById(mateId, id)
    return row === undefined ? undefined : rowToMemoryEntry(row)
  }

  readEntry(input: ReadMemoryEntryInput): MemoryEntry | undefined {
    requireNonEmpty(input.mateId, "mateId")
    if (input.id === undefined && input.relativePath === undefined) {
      throw new MemoryStoreValidationError(
        "readEntry requires either id or relativePath.",
      )
    }
    let result: MemoryEntry | undefined
    this.#inTransaction(() => {
      const row =
        input.id !== undefined
          ? this.#getEntryRowById(input.mateId, input.id)
          : this.#getEntryRowByPath(input.mateId, input.relativePath ?? "")
      if (row === undefined) {
        result = undefined
        return
      }
      const nowMs = this.#now()
      this.#database
        .prepare(`
          UPDATE memory_entries
          SET read_count = read_count + 1, last_read_at_ms = ?
          WHERE mate_id = ? AND id = ?
        `)
        .run(nowMs, input.mateId, row.id)
      result = rowToMemoryEntry({
        ...row,
        read_count: row.read_count + 1,
        last_read_at_ms: nowMs,
      })
    })
    return result
  }

  listEntries(input: ListMemoryEntriesInput): readonly MemoryEntry[] {
    requireNonEmpty(input.mateId, "mateId")
    const filter = buildScopeAndStatusFilter({
      scope: input.scope,
      projectKey: input.projectKey,
      status: input.status,
      alias: "",
    })
    if (filter.impossible) return []

    const params: SQLInputValue[] = [input.mateId, ...filter.params]
    let sql = `
      SELECT rowid, * FROM memory_entries
      WHERE mate_id = ?${filter.sql}
      ORDER BY pinned DESC, updated_at_ms DESC, id ASC
    `
    if (input.limit !== undefined) {
      if (!Number.isSafeInteger(input.limit) || input.limit < 0) {
        throw new MemoryStoreValidationError(
          "limit must be a non-negative integer.",
        )
      }
      sql += " LIMIT ?"
      params.push(input.limit)
    }
    const rows = this.#database.prepare(sql).all(...params) as MemoryEntryRow[]
    return rows.map(rowToMemoryEntry)
  }

  listTombstones(mateId: string, limit?: number): readonly MemoryTombstone[] {
    requireNonEmpty(mateId, "mateId")
    const params: SQLInputValue[] = [mateId]
    let sql = `
      SELECT * FROM memory_tombstones
      WHERE mate_id = ?
      ORDER BY created_at_ms DESC, id ASC
    `
    if (limit !== undefined) {
      if (!Number.isSafeInteger(limit) || limit < 0) {
        throw new MemoryStoreValidationError(
          "limit must be a non-negative integer.",
        )
      }
      sql += " LIMIT ?"
      params.push(limit)
    }
    const rows = this.#database
      .prepare(sql)
      .all(...params) as MemoryTombstoneRow[]
    return rows.map(rowToMemoryTombstone)
  }

  searchEntries(input: SearchMemoryEntriesInput): readonly MemoryEntry[] {
    requireNonEmpty(input.mateId, "mateId")
    const normalizedQuery = input.query.normalize("NFC")
    if (normalizedQuery.trim() === "") return []

    const limit = input.limit
    if (limit !== undefined) {
      if (!Number.isSafeInteger(limit) || limit < 0) {
        throw new MemoryStoreValidationError(
          "limit must be a non-negative integer.",
        )
      }
      if (limit === 0) return []
    }

    const filter = buildScopeAndStatusFilter({
      scope: input.scope,
      projectKey: input.projectKey,
      status: input.status,
      alias: "e.",
    })
    if (filter.impossible) return []

    const codePointCount = [...normalizedQuery].length
    let candidateRows: MemoryEntryRow[] | undefined

    if (codePointCount >= 3) {
      try {
        const ftsMatch = `"${normalizedQuery.replaceAll('"', '""')}"`
        candidateRows = this.#database
          .prepare(`
            SELECT e.rowid, e.*
            FROM memory_fts f
            JOIN memory_entries e ON e.rowid = f.rowid
            WHERE memory_fts MATCH ?
              AND e.mate_id = ?${filter.sql}
            ORDER BY e.pinned DESC, e.updated_at_ms DESC, e.id ASC
          `)
          .all(ftsMatch, input.mateId, ...filter.params) as MemoryEntryRow[]
      } catch {
        // Graceful fallback to literal scan if FTS query fails.
        candidateRows = undefined
      }
    }

    if (candidateRows === undefined) {
      candidateRows = this.#database
        .prepare(`
          SELECT e.rowid, e.*
          FROM memory_entries e
          WHERE e.mate_id = ?${filter.sql}
          ORDER BY e.pinned DESC, e.updated_at_ms DESC, e.id ASC
        `)
        .all(input.mateId, ...filter.params) as MemoryEntryRow[]
    }

    const matched: MemoryEntry[] = []
    for (const row of candidateRows) {
      if (
        hasLiteralMatch(row.title, normalizedQuery) ||
        hasLiteralMatch(row.summary, normalizedQuery) ||
        hasLiteralMatch(row.body, normalizedQuery)
      ) {
        matched.push(rowToMemoryEntry(row))
        if (limit !== undefined && matched.length >= limit) break
      }
    }
    return matched
  }

  flushOutbox(mateId: string, memoryRoot: string): MemoryOutboxFlushResult {
    return this.#replayOutbox(mateId, memoryRoot)
  }

  recoverPendingOutbox(
    mateId: string,
    memoryRoot: string,
  ): MemoryOutboxFlushResult {
    return this.#replayOutbox(mateId, memoryRoot)
  }

  syncFromDisk(
    mateId: string,
    memoryRoot: string,
    projectKey?: string,
  ): MemorySyncResult {
    requireNonEmpty(mateId, "mateId")
    if (
      projectKey !== undefined &&
      projectKey !== "" &&
      !isValidProjectKey(projectKey)
    ) {
      throw new MemoryStoreValidationError(
        `Invalid projectKey '${projectKey}'.`,
      )
    }

    // Flush any non-conflicting pending writes first so pre-flush disk state
    // isn't misclassified as a hand edit; conflicting edits are preserved on disk.
    this.recoverPendingOutbox(mateId, memoryRoot)

    const scanTargets: Array<
      Readonly<{ scope: MemoryScope; projectKey: string; dirRel: string }>
    > = [{ scope: "global", projectKey: "", dirRel: "global" }]
    if (projectKey !== undefined && projectKey !== "") {
      scanTargets.push({
        scope: "project",
        projectKey,
        dirRel: `projects/${projectKey}`,
      })
    }

    let synced = 0
    let userModifiedDetected = 0
    const dirtyScopes = new Map<
      string,
      Readonly<{ scope: MemoryScope; projectKey: string }>
    >()

    for (const target of scanTargets) {
      const files = listManagedMarkdownFiles(memoryRoot, target.dirRel)
      for (const file of files) {
        const diskSha = sha256Hex(file.rawBytes)
        const existing = this.#getEntryRowByPath(mateId, file.relativePath)

        if (existing !== undefined && existing.written_sha256 === diskSha) {
          continue
        }

        let parsed: ReturnType<typeof parseMemoryEntryFile>
        try {
          if (file.rawBytes.length > MEMORY_ENTRY_MAX_BYTES) continue
          parsed = parseMemoryEntryFile(file.rawBytes.toString("utf8"))
        } catch {
          // Ignore unreadable or malformed external markdown files.
          continue
        }

        if (parsed.scope !== target.scope) continue
        if (
          target.scope === "project" &&
          parsed.projectKey !== target.projectKey
        ) {
          continue
        }

        const nowMs = this.#now()
        if (existing !== undefined) {
          const nextTitle = parsed.title
          const nextBody = parsed.body
          const nextSummary = deriveMemorySummary(nextBody, nextTitle)
          const nextRevision = Math.max(existing.revision, parsed.revision) + 1
          const nextFingerprint = computeMemoryFingerprint(
            `${nextTitle}\n${nextBody}`,
          )
          const beforeEntry = rowToMemoryEntry(existing)

          this.#inTransaction(() => {
            this.#ftsDelete(
              existing.rowid,
              existing.title,
              existing.summary,
              existing.body,
            )
            // Preserve origin, external_identity, import_source_json, source_thread_id.
            this.#database
              .prepare(`
                UPDATE memory_entries
                SET kind = ?, title = ?, summary = ?, body = ?,
                    user_modified = 1, pinned = ?, revision = ?,
                    content_fingerprint = ?, content_sha256 = ?, written_sha256 = ?,
                    file_mtime_ms = ?, file_size_bytes = ?, updated_at_ms = ?
                WHERE mate_id = ? AND id = ?
              `)
              .run(
                parsed.kind,
                nextTitle,
                nextSummary,
                nextBody,
                parsed.pinned ? 1 : 0,
                nextRevision,
                nextFingerprint,
                diskSha,
                diskSha,
                file.mtimeMs,
                file.rawBytes.length,
                nowMs,
                mateId,
                existing.id,
              )
            this.#ftsInsert(existing.rowid, nextTitle, nextSummary, nextBody)
            const reloaded = this.#getEntryRowById(mateId, existing.id)
            if (reloaded !== undefined) {
              this.#recordRevision({
                mateId,
                source: "sync_from_disk",
                summary: `Detected user edit on '${file.relativePath}'`,
                entryId: existing.id,
                action: "sync_user_edit",
                beforeState: beforeEntry,
                afterState: rowToMemoryEntry(reloaded),
                expectedAfterRevision: nextRevision,
                nowMs,
              })
            }
          })

          synced += 1
          userModifiedDetected += 1
          dirtyScopes.set(`${target.scope}:${target.projectKey}`, {
            scope: target.scope,
            projectKey: target.projectKey,
          })
        } else {
          // New hand-authored file dropped into a managed memory directory.
          const collidingById = this.#database
            .prepare("SELECT 1 FROM memory_entries WHERE id = ?")
            .get(parsed.id)
          const entryId =
            collidingById === undefined ? parsed.id : createMemoryEntryId()
          const summary = deriveMemorySummary(parsed.body, parsed.title)
          const fingerprint = computeMemoryFingerprint(
            `${parsed.title}\n${parsed.body}`,
          )

          this.#inTransaction(() => {
            const insert = this.#database
              .prepare(`
                INSERT INTO memory_entries (
                  id, mate_id, scope, project_key, relative_path,
                  kind, title, summary, body, origin, user_modified,
                  status, pinned, revision,
                  import_source_json, source_thread_id, external_identity,
                  content_fingerprint, content_sha256, written_sha256,
                  file_mtime_ms, file_size_bytes, read_count, last_read_at_ms,
                  created_at_ms, updated_at_ms
                ) VALUES (
                  ?, ?, ?, ?, ?,
                  ?, ?, ?, ?, ?, 1,
                  'active', ?, ?,
                  NULL, NULL, NULL,
                  ?, ?, ?,
                  ?, ?, 0, NULL,
                  ?, ?
                )
              `)
              .run(
                entryId,
                mateId,
                target.scope,
                target.projectKey,
                file.relativePath,
                parsed.kind,
                parsed.title,
                summary,
                parsed.body,
                parsed.origin,
                parsed.pinned ? 1 : 0,
                parsed.revision,
                fingerprint,
                diskSha,
                diskSha,
                file.mtimeMs,
                file.rawBytes.length,
                parsed.createdAtMs,
                nowMs,
              )
            this.#ftsInsert(
              Number(insert.lastInsertRowid),
              parsed.title,
              summary,
              parsed.body,
            )
            const reloaded = this.#getEntryRowById(mateId, entryId)
            if (reloaded !== undefined) {
              this.#recordRevision({
                mateId,
                source: "sync_from_disk",
                summary: `Imported hand-authored file '${file.relativePath}'`,
                entryId,
                action: "sync_user_edit",
                beforeState: undefined,
                afterState: rowToMemoryEntry(reloaded),
                expectedAfterRevision: parsed.revision,
                nowMs,
              })
            }
          })

          synced += 1
          userModifiedDetected += 1
          dirtyScopes.set(`${target.scope}:${target.projectKey}`, {
            scope: target.scope,
            projectKey: target.projectKey,
          })
        }
      }
    }

    if (dirtyScopes.size > 0) {
      const nowMs = this.#now()
      this.#inTransaction(() => {
        for (const dirty of dirtyScopes.values()) {
          this.#enqueueScopeIndex(mateId, dirty.scope, dirty.projectKey, nowMs)
        }
      })
      this.flushOutbox(mateId, memoryRoot)
    }

    return { synced, userModifiedDetected }
  }

  getRenderedIndexes(
    mateId: string,
    projectKey?: string,
  ): RenderedMemoryIndexes {
    requireNonEmpty(mateId, "mateId")
    const globalEntries = this.#listActiveIndexEntries(mateId, "global", "")
    const global = renderMemoryIndex({
      scope: "global",
      title: "Global Memory",
      entries: globalEntries,
    })
    if (projectKey === undefined || projectKey === "") {
      return { global }
    }
    const projectEntries = this.#listActiveIndexEntries(
      mateId,
      "project",
      projectKey,
    )
    const project = renderMemoryIndex({
      scope: "project",
      title: "Project Memory",
      entries: projectEntries,
    })
    return { global, project }
  }

  getStats(mateId: string, projectKey?: string): MemoryIndexStats {
    requireNonEmpty(mateId, "mateId")
    const rendered = this.getRenderedIndexes(mateId, projectKey)
    const hasProject = projectKey !== undefined && projectKey !== ""

    const globalCount = this.#countEntries(mateId, "global", "", "active")
    const projectCount = hasProject
      ? this.#countEntries(mateId, "project", projectKey, "active")
      : 0

    const observationCount =
      this.#countEntries(mateId, "global", "", "observation") +
      (hasProject
        ? this.#countEntries(mateId, "project", projectKey, "observation")
        : 0)

    const archivedCount =
      this.#countEntries(mateId, "global", "", "archived") +
      (hasProject
        ? this.#countEntries(mateId, "project", projectKey, "archived")
        : 0)

    const forgottenRow = this.#database
      .prepare(
        "SELECT COUNT(*) AS count FROM memory_tombstones WHERE mate_id = ?",
      )
      .get(mateId) as Readonly<{ count: number }> | undefined

    return {
      globalBytes: rendered.global.byteCount,
      globalMaxBytes: MEMORY_INDEX_MAX_BYTES,
      projectBytes: rendered.project?.byteCount ?? 0,
      projectMaxBytes: MEMORY_INDEX_MAX_BYTES,
      activeCount: globalCount + projectCount,
      globalCount,
      projectCount,
      observationCount,
      archivedCount,
      forgottenCount: forgottenRow?.count ?? 0,
    }
  }

  getPolicyRevision(mateId: string, projectKey?: string): string {
    requireNonEmpty(mateId, "mateId")
    const hasProject = projectKey !== undefined && projectKey !== ""
    const entries = (hasProject
      ? this.#database
          .prepare(`
              SELECT id, status, pinned, revision, updated_at_ms, content_sha256
              FROM memory_entries
              WHERE mate_id = ?
                AND (scope = 'global' OR (scope = 'project' AND project_key = ?))
              ORDER BY id ASC
            `)
          .all(mateId, projectKey)
      : this.#database
          .prepare(`
              SELECT id, status, pinned, revision, updated_at_ms, content_sha256
              FROM memory_entries
              WHERE mate_id = ? AND scope = 'global'
              ORDER BY id ASC
            `)
          .all(mateId)) as unknown as ReadonlyArray<
      Readonly<{
        id: string
        status: string
        pinned: number
        revision: number
        updated_at_ms: number
        content_sha256: string
      }>
    >

    const tombstones = this.#database
      .prepare(`
        SELECT id, entry_id, reason, created_at_ms
        FROM memory_tombstones
        WHERE mate_id = ?
        ORDER BY id ASC
      `)
      .all(mateId) as unknown as ReadonlyArray<
      Readonly<{
        id: string
        entry_id: string
        reason: string
        created_at_ms: number
      }>
    >

    const settings = this.#database
      .prepare(`
        SELECT thread_id, memory_mode, updated_at_ms
        FROM thread_memory_settings
        ORDER BY thread_id ASC
      `)
      .all() as unknown as ReadonlyArray<
      Readonly<{
        thread_id: string
        memory_mode: string
        updated_at_ms: number
      }>
    >

    const parts: string[] = [
      `mate:${mateId}`,
      `project:${projectKey ?? ""}`,
      "entries:",
      ...entries.map(
        (e) =>
          `${e.id}|${e.status}|${e.pinned}|${e.revision}|${e.updated_at_ms}|${e.content_sha256}`,
      ),
      "tombstones:",
      ...tombstones.map(
        (t) => `${t.id}|${t.entry_id}|${t.reason}|${t.created_at_ms}`,
      ),
      "settings:",
      ...settings.map(
        (s) => `${s.thread_id}|${s.memory_mode}|${s.updated_at_ms}`,
      ),
    ]
    return sha256Hex(parts.join("\n"))
  }

  getThreadMemoryMode(threadId: string): ThreadMemoryMode {
    requireNonEmpty(threadId, "threadId")
    const row = this.#database
      .prepare(
        "SELECT memory_mode FROM thread_memory_settings WHERE thread_id = ?",
      )
      .get(threadId) as Readonly<{ memory_mode: ThreadMemoryMode }> | undefined
    return row?.memory_mode ?? "enabled"
  }

  setThreadMemoryMode(
    threadId: string,
    mode: ThreadMemoryMode,
  ): ThreadMemoryMode {
    requireNonEmpty(threadId, "threadId")
    assertThreadMemoryMode(mode)
    const nowMs = this.#now()
    this.#database
      .prepare(`
        INSERT INTO thread_memory_settings (thread_id, memory_mode, updated_at_ms)
        VALUES (?, ?, ?)
        ON CONFLICT (thread_id) DO UPDATE SET
          memory_mode = excluded.memory_mode,
          updated_at_ms = excluded.updated_at_ms
      `)
      .run(threadId, mode, nowMs)
    return mode
  }

  deleteThreadMemoryMode(threadId: string): void {
    requireNonEmpty(threadId, "threadId")
    this.#database
      .prepare("DELETE FROM thread_memory_settings WHERE thread_id = ?")
      .run(threadId)
  }

  #transitionStatus(
    input: ArchiveMemoryEntryInput,
    targetStatus: MemoryStatus,
    action: "archive" | "restore",
  ): MemoryEntry {
    requireNonEmpty(input.mateId, "mateId")
    requireNonEmpty(input.id, "id")
    let updated!: MemoryEntry
    this.#inTransaction(() => {
      const existing = this.#getEntryRowById(input.mateId, input.id)
      if (existing === undefined) {
        throw new MemoryStoreNotFoundError(
          `Memory entry '${input.id}' not found.`,
        )
      }
      if (
        input.expectedRevision !== undefined &&
        existing.revision !== input.expectedRevision
      ) {
        throw new MemoryStoreConflictError(
          `Memory entry '${input.id}' revision conflict: expected ${input.expectedRevision}, actual ${existing.revision}.`,
          { expected: input.expectedRevision, actual: existing.revision },
        )
      }

      const nowMs = this.#now()
      const nextRevision = existing.revision + 1
      const beforeEntry = rowToMemoryEntry(existing)
      const markdown = serializeMemoryEntryFile({
        id: existing.id,
        scope: existing.scope,
        ...(existing.project_key === ""
          ? {}
          : { projectKey: existing.project_key }),
        kind: existing.kind,
        title: existing.title,
        origin: existing.origin,
        userModified: existing.user_modified === 1,
        pinned: existing.pinned === 1,
        revision: nextRevision,
        createdAtMs: existing.created_at_ms,
        updatedAtMs: nowMs,
        body: existing.body,
      })
      const contentSha256 = sha256Hex(markdown)

      this.#database
        .prepare(`
          UPDATE memory_entries
          SET status = ?, revision = ?, content_sha256 = ?, updated_at_ms = ?
          WHERE mate_id = ? AND id = ?
        `)
        .run(
          targetStatus,
          nextRevision,
          contentSha256,
          nowMs,
          input.mateId,
          input.id,
        )

      const reloaded = this.#getEntryRowById(input.mateId, input.id)
      if (reloaded === undefined) {
        throw new Error(`Failed to reload memory entry '${input.id}'.`)
      }
      updated = rowToMemoryEntry(reloaded)

      this.#recordRevision({
        mateId: input.mateId,
        source: action,
        summary: `${action === "archive" ? "Archived" : "Restored"} memory '${existing.title}'`,
        entryId: existing.id,
        action,
        beforeState: beforeEntry,
        afterState: updated,
        expectedAfterRevision: nextRevision,
        nowMs,
      })

      this.#enqueueOutbox({
        mateId: input.mateId,
        operation: "write_entry",
        relativePath: existing.relative_path,
        expectedPriorSha256:
          existing.written_sha256 === "" ? null : existing.written_sha256,
        payloadText: markdown,
        payloadSha256: contentSha256,
        nowMs,
      })

      this.#enqueueScopeIndex(
        input.mateId,
        existing.scope,
        existing.project_key,
        nowMs,
      )
    })

    const memoryRoot = input.memoryRoot ?? this.#defaultMemoryRoot
    if (memoryRoot !== undefined) {
      this.flushOutbox(input.mateId, memoryRoot)
    }
    return updated
  }

  #replayOutbox(mateId: string, memoryRoot: string): MemoryOutboxFlushResult {
    requireNonEmpty(mateId, "mateId")
    const rows = this.#database
      .prepare(`
        SELECT * FROM memory_outbox
        WHERE mate_id = ?
        ORDER BY id ASC
      `)
      .all(mateId) as MemoryOutboxRow[]

    let flushed = 0
    const conflicts: MemoryOutboxConflict[] = []

    for (const row of rows) {
      if (row.operation === "write_entry") {
        const payload = row.payload_text ?? ""
        const payloadSha = row.payload_sha256 ?? sha256Hex(payload)

        // Check if target already matches payloadSha (idempotent replay after crash).
        const existingBytes = readFileIfExistsSafe(
          memoryRoot,
          row.relative_path,
        )
        if (existingBytes !== undefined) {
          const actualSha = sha256Hex(existingBytes.bytes)
          if (actualSha === payloadSha) {
            this.#completeWriteEntryOutbox(
              row.id,
              mateId,
              row.relative_path,
              payloadSha,
              existingBytes.mtimeMs,
              existingBytes.bytes.length,
            )
            flushed += 1
            continue
          }
          if (
            row.expected_prior_sha256 === null ||
            actualSha !== row.expected_prior_sha256
          ) {
            conflicts.push({
              outboxId: row.id,
              operation: "write_entry",
              relativePath: row.relative_path,
              expectedPriorSha256: row.expected_prior_sha256,
              actualSha256: actualSha,
            })
            this.#deleteOutboxRow(row.id)
            continue
          }
        }

        try {
          const result = writeMemoryFileAtomic(
            memoryRoot,
            row.relative_path,
            payload,
            row.expected_prior_sha256,
          )
          this.#completeWriteEntryOutbox(
            row.id,
            mateId,
            row.relative_path,
            result.sha256,
            result.mtimeMs,
            result.byteCount,
          )
          flushed += 1
        } catch (error) {
          if (error instanceof MemoryStoreConflictError) {
            conflicts.push({
              outboxId: row.id,
              operation: "write_entry",
              relativePath: row.relative_path,
              expectedPriorSha256: row.expected_prior_sha256,
              actualSha256:
                typeof error.actual === "string" ? error.actual : "unknown",
            })
            this.#deleteOutboxRow(row.id)
            continue
          }
          throw error
        }
      } else if (row.operation === "delete_entry") {
        try {
          removeMemoryFileSafe(
            memoryRoot,
            row.relative_path,
            row.expected_prior_sha256 ?? undefined,
          )
          this.#deleteOutboxRow(row.id)
          flushed += 1
        } catch (error) {
          if (error instanceof MemoryStoreConflictError) {
            conflicts.push({
              outboxId: row.id,
              operation: "delete_entry",
              relativePath: row.relative_path,
              expectedPriorSha256: row.expected_prior_sha256,
              actualSha256:
                typeof error.actual === "string" ? error.actual : "unknown",
            })
            this.#deleteOutboxRow(row.id)
            continue
          }
          throw error
        }
      } else if (row.operation === "write_index") {
        writeMemoryFileAtomic(
          memoryRoot,
          row.relative_path,
          row.payload_text ?? "",
        )
        this.#deleteOutboxRow(row.id)
        flushed += 1
      }
    }

    return { flushed, conflicts }
  }

  #completeWriteEntryOutbox(
    outboxId: number,
    mateId: string,
    relativePath: string,
    writtenSha256: string,
    mtimeMs: number,
    byteCount: number,
  ): void {
    this.#inTransaction(() => {
      this.#database
        .prepare(`
          UPDATE memory_entries
          SET written_sha256 = ?, file_mtime_ms = ?, file_size_bytes = ?
          WHERE mate_id = ? AND relative_path = ?
        `)
        .run(writtenSha256, mtimeMs, byteCount, mateId, relativePath)
      this.#database
        .prepare("DELETE FROM memory_outbox WHERE id = ?")
        .run(outboxId)
    })
  }

  #deleteOutboxRow(outboxId: number): void {
    this.#database
      .prepare("DELETE FROM memory_outbox WHERE id = ?")
      .run(outboxId)
  }

  #enqueueOutbox(
    input: Readonly<{
      mateId: string
      operation: "write_entry" | "delete_entry" | "write_index"
      relativePath: string
      expectedPriorSha256: string | null
      payloadText: string | null
      payloadSha256: string | null
      nowMs: number
    }>,
  ): void {
    if (input.operation === "write_index") {
      this.#database
        .prepare(`
          DELETE FROM memory_outbox
          WHERE mate_id = ? AND operation = 'write_index' AND relative_path = ?
        `)
        .run(input.mateId, input.relativePath)
    } else if (input.operation === "write_entry") {
      // Coalesce superseded pending writes for the same entry while preserving
      // the disk baseline expected_prior_sha256.
      this.#database
        .prepare(`
          DELETE FROM memory_outbox
          WHERE mate_id = ? AND operation = 'write_entry' AND relative_path = ?
        `)
        .run(input.mateId, input.relativePath)
    }

    this.#database
      .prepare(`
        INSERT INTO memory_outbox (
          mate_id, operation, relative_path, expected_prior_sha256,
          payload_text, payload_sha256, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.mateId,
        input.operation,
        input.relativePath,
        input.expectedPriorSha256,
        input.payloadText,
        input.payloadSha256,
        input.nowMs,
      )
  }

  #enqueueScopeIndex(
    mateId: string,
    scope: MemoryScope,
    projectKey: string,
    nowMs: number,
  ): void {
    const entries = this.#listActiveIndexEntries(mateId, scope, projectKey)
    const rendered = renderMemoryIndex({
      scope,
      title: scope === "global" ? "Global Memory" : "Project Memory",
      entries,
    })
    const indexPath =
      scope === "global"
        ? "global/MEMORY.md"
        : `projects/${projectKey}/MEMORY.md`
    this.#enqueueOutbox({
      mateId,
      operation: "write_index",
      relativePath: indexPath,
      expectedPriorSha256: null,
      payloadText: rendered.text,
      payloadSha256: sha256Hex(rendered.text),
      nowMs,
    })
  }

  #listActiveIndexEntries(
    mateId: string,
    scope: MemoryScope,
    projectKey: string,
  ) {
    const rows = this.#database
      .prepare(`
        SELECT id, title, relative_path, summary, pinned, updated_at_ms
        FROM memory_entries
        WHERE mate_id = ? AND scope = ? AND project_key = ? AND status = 'active'
        ORDER BY pinned DESC, updated_at_ms DESC, id ASC
      `)
      .all(mateId, scope, projectKey) as unknown as ReadonlyArray<
      Readonly<{
        id: string
        title: string
        relative_path: string
        summary: string
        pinned: number
        updated_at_ms: number
      }>
    >
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      relativePath: row.relative_path,
      summary: row.summary,
      pinned: row.pinned === 1,
      updatedAtMs: row.updated_at_ms,
    }))
  }

  #countEntries(
    mateId: string,
    scope: MemoryScope,
    projectKey: string,
    status: MemoryStatus,
  ): number {
    const row = this.#database
      .prepare(`
        SELECT COUNT(*) AS count
        FROM memory_entries
        WHERE mate_id = ? AND scope = ? AND project_key = ? AND status = ?
      `)
      .get(mateId, scope, projectKey, status) as
      | Readonly<{ count: number }>
      | undefined
    return row?.count ?? 0
  }

  #getEntryRowById(mateId: string, id: string): MemoryEntryRow | undefined {
    return this.#database
      .prepare(
        "SELECT rowid, * FROM memory_entries WHERE mate_id = ? AND id = ?",
      )
      .get(mateId, id) as MemoryEntryRow | undefined
  }

  #getEntryRowByPath(
    mateId: string,
    relativePath: string,
  ): MemoryEntryRow | undefined {
    return this.#database
      .prepare(
        "SELECT rowid, * FROM memory_entries WHERE mate_id = ? AND relative_path = ?",
      )
      .get(mateId, relativePath) as MemoryEntryRow | undefined
  }

  #ftsInsert(
    rowid: number,
    title: string,
    summary: string,
    body: string,
  ): void {
    this.#database
      .prepare(
        "INSERT INTO memory_fts(rowid, title, summary, body) VALUES (?, ?, ?, ?)",
      )
      .run(rowid, title, summary, body)
  }

  #ftsDelete(
    rowid: number,
    title: string,
    summary: string,
    body: string,
  ): void {
    this.#database
      .prepare(
        "INSERT INTO memory_fts(memory_fts, rowid, title, summary, body) VALUES('delete', ?, ?, ?, ?)",
      )
      .run(rowid, title, summary, body)
  }

  #recordRevision(
    input: Readonly<{
      mateId: string
      source: string
      summary: string
      entryId: string
      action:
        | "create"
        | "update"
        | "archive"
        | "restore"
        | "forget"
        | "sync_user_edit"
      beforeState: MemoryEntry | undefined
      afterState: MemoryEntry | undefined
      expectedAfterRevision: number | undefined
      nowMs: number
    }>,
    batchRevision?: string,
  ): void {
    const revisionId = batchRevision ?? `mrev_${randomUUID()}`
    const itemId = `mrit_${randomUUID()}`
    if (batchRevision === undefined)
      this.#database
        .prepare(`
        INSERT INTO memory_revisions (id, mate_id, source, summary, created_at_ms)
        VALUES (?, ?, ?, ?, ?)
      `)
        .run(revisionId, input.mateId, input.source, input.summary, input.nowMs)
    this.#database
      .prepare(`
        INSERT INTO memory_revision_items (
          id, revision_id, entry_id, action,
          before_state_json, after_state_json,
          expected_after_revision, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        itemId,
        revisionId,
        input.entryId,
        input.action,
        input.beforeState === undefined
          ? null
          : JSON.stringify(input.beforeState),
        input.afterState === undefined
          ? null
          : JSON.stringify(input.afterState),
        input.expectedAfterRevision ?? null,
        input.nowMs,
      )
  }

  #inTransaction<T>(fn: () => T): T {
    const manageTransaction = !this.#database.isTransaction
    if (manageTransaction) this.#database.exec("BEGIN IMMEDIATE")
    try {
      const result = fn()
      if (manageTransaction) this.#database.exec("COMMIT")
      return result
    } catch (error) {
      if (manageTransaction && this.#database.isTransaction) {
        this.#database.exec("ROLLBACK")
      }
      throw error
    }
  }
}

function hasLiteralMatch(text: string, normalizedQuery: string): boolean {
  return literalMatches(text.normalize("NFC"), normalizedQuery, 1).length > 0
}

function rowToMemoryEntry(row: MemoryEntryRow): MemoryEntry {
  const importSource =
    row.import_source_json === null
      ? undefined
      : (JSON.parse(row.import_source_json) as MemoryImportSource)
  return {
    id: row.id,
    mateId: row.mate_id,
    scope: row.scope,
    ...(row.project_key === "" ? {} : { projectKey: row.project_key }),
    relativePath: row.relative_path,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    body: row.body,
    origin: row.origin,
    userModified: row.user_modified === 1,
    status: row.status,
    pinned: row.pinned === 1,
    revision: row.revision,
    ...(importSource === undefined ? {} : { importSource }),
    ...(row.source_thread_id === null
      ? {}
      : { sourceThreadId: row.source_thread_id }),
    ...(row.external_identity === null
      ? {}
      : { externalIdentity: row.external_identity }),
    contentFingerprint: row.content_fingerprint,
    readCount: row.read_count,
    ...(row.last_read_at_ms === null
      ? {}
      : { lastReadAtMs: row.last_read_at_ms }),
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  }
}

function rowToMemoryTombstone(row: MemoryTombstoneRow): MemoryTombstone {
  return {
    id: row.id,
    mateId: row.mate_id,
    entryId: row.entry_id,
    ...(row.external_identity === null
      ? {}
      : { externalIdentity: row.external_identity }),
    contentFingerprint: row.content_fingerprint,
    reason: row.reason,
    createdAtMs: row.created_at_ms,
  }
}

function buildScopeAndStatusFilter(
  input: Readonly<{
    scope: "all" | MemoryScope | undefined
    projectKey: string | undefined
    status: MemoryStatus | readonly MemoryStatus[] | undefined
    alias: string
  }>,
): Readonly<{ impossible: boolean; sql: string; params: SQLInputValue[] }> {
  const clauses: string[] = []
  const params: SQLInputValue[] = []
  const col = (name: string) => `${input.alias}${name}`
  const hasProject =
    input.projectKey !== undefined && input.projectKey.trim() !== ""

  if (input.scope === "global") {
    clauses.push(`${col("scope")} = 'global'`)
  } else if (input.scope === "project") {
    if (!hasProject) {
      return { impossible: true, sql: "", params: [] }
    }
    clauses.push(`${col("scope")} = 'project' AND ${col("project_key")} = ?`)
    params.push(input.projectKey ?? "")
  } else if (hasProject) {
    clauses.push(
      `(${col("scope")} = 'global' OR (${col("scope")} = 'project' AND ${col("project_key")} = ?))`,
    )
    params.push(input.projectKey ?? "")
  } else {
    clauses.push(`${col("scope")} = 'global'`)
  }

  if (input.status !== undefined) {
    const statuses = Array.isArray(input.status) ? input.status : [input.status]
    if (statuses.length === 0) {
      return { impossible: true, sql: "", params: [] }
    }
    for (const status of statuses) assertMemoryStatus(status)
    const placeholders = statuses.map(() => "?").join(", ")
    clauses.push(`${col("status")} IN (${placeholders})`)
    params.push(...statuses)
  }

  return {
    impossible: false,
    sql: clauses.length === 0 ? "" : ` AND ${clauses.join(" AND ")}`,
    params,
  }
}

function normalizeProjectKeyForScope(
  scope: MemoryScope,
  projectKey: string | undefined,
): string {
  if (scope === "global") {
    if (projectKey !== undefined && projectKey !== "") {
      throw new MemoryStoreValidationError(
        "Global memory entries must not specify projectKey.",
      )
    }
    return ""
  }
  if (projectKey === undefined || !isValidProjectKey(projectKey)) {
    throw new MemoryStoreValidationError(
      "Project memory entries require a valid projectKey.",
    )
  }
  return projectKey
}

function defaultEntryRelativePath(
  scope: MemoryScope,
  projectKey: string,
  id: string,
): string {
  return scope === "global"
    ? `global/${id}.md`
    : `projects/${projectKey}/${id}.md`
}

function normalizeManagedRelativePath(
  scope: MemoryScope,
  projectKey: string,
  relativePath: string,
): string {
  const expectedPrefix =
    scope === "global" ? "global/" : `projects/${projectKey}/`
  if (
    !relativePath.startsWith(expectedPrefix) ||
    !relativePath.endsWith(".md") ||
    relativePath === `${expectedPrefix}MEMORY.md` ||
    relativePath.includes("..") ||
    relativePath.includes("\\") ||
    relativePath.includes("\0")
  ) {
    throw new MemoryStoreValidationError(
      `Invalid managed memory relative path '${relativePath}'.`,
    )
  }
  const remainder = relativePath.slice(expectedPrefix.length)
  if (
    remainder === "" ||
    remainder.includes("/") ||
    remainder.startsWith(".")
  ) {
    throw new MemoryStoreValidationError(
      `Managed memory filename must be a single non-hidden .md file: '${relativePath}'.`,
    )
  }
  return relativePath
}

function readFileIfExistsSafe(
  memoryRoot: string,
  relativePath: string,
): Readonly<{ bytes: Buffer; mtimeMs: number }> | undefined {
  const absolutePath = resolveSafeMemoryPath(memoryRoot, relativePath)
  try {
    const stat = lstatSync(absolutePath)
    if (stat.isSymbolicLink()) {
      throw new MemoryStoreValidationError(
        `Symlink is not allowed in memory path: '${relativePath}'.`,
      )
    }
    if (!stat.isFile()) {
      throw new MemoryStoreValidationError(
        `Expected regular file at memory path: '${relativePath}'.`,
      )
    }
    return {
      bytes: readFileSync(absolutePath),
      mtimeMs: Math.trunc(stat.mtimeMs),
    }
  } catch (error) {
    if (isEnoent(error)) return undefined
    throw error
  }
}

function listManagedMarkdownFiles(
  memoryRoot: string,
  dirRel: string,
): ReadonlyArray<
  Readonly<{ relativePath: string; rawBytes: Buffer; mtimeMs: number }>
> {
  const dirAbs = resolveSafeMemoryPath(memoryRoot, dirRel)
  let entries: string[]
  try {
    const dirStat = lstatSync(dirAbs)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return []
    entries = readdirSync(dirAbs).sort()
  } catch (error) {
    if (isEnoent(error)) return []
    throw error
  }

  const files: Array<
    Readonly<{ relativePath: string; rawBytes: Buffer; mtimeMs: number }>
  > = []
  for (const name of entries) {
    if (name === "MEMORY.md" || name.startsWith(".") || !name.endsWith(".md")) {
      continue
    }
    const relativePath = `${dirRel}/${name}`
    let absolutePath: string
    try {
      absolutePath = resolveSafeMemoryPath(memoryRoot, relativePath)
    } catch {
      // Skip symlinks or unsafe entries cleanly during sync.
      continue
    }
    try {
      const stat = lstatSync(absolutePath)
      if (stat.isSymbolicLink() || !stat.isFile()) continue
      files.push({
        relativePath,
        rawBytes: readFileSync(absolutePath),
        mtimeMs: Math.trunc(stat.mtimeMs),
      })
    } catch {
      // Skip files that disappeared mid-scan.
    }
  }
  return files
}

function requireNonEmpty(value: string, name: string): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new MemoryStoreValidationError(`${name} must not be empty.`)
  }
}

function assertMemoryScope(value: string): asserts value is MemoryScope {
  if (!(memoryScopes as readonly string[]).includes(value)) {
    throw new MemoryStoreValidationError(`Invalid memory scope '${value}'.`)
  }
}

function assertMemoryKind(value: string): asserts value is MemoryKind {
  if (!(memoryKinds as readonly string[]).includes(value)) {
    throw new MemoryStoreValidationError(`Invalid memory kind '${value}'.`)
  }
}

function assertMemoryOrigin(value: string): asserts value is MemoryOrigin {
  if (!(memoryOrigins as readonly string[]).includes(value)) {
    throw new MemoryStoreValidationError(`Invalid memory origin '${value}'.`)
  }
}

function assertMemoryStatus(value: string): asserts value is MemoryStatus {
  if (!(memoryStatuses as readonly string[]).includes(value)) {
    throw new MemoryStoreValidationError(`Invalid memory status '${value}'.`)
  }
}

function assertMemoryForgetReason(
  value: string,
): asserts value is MemoryForgetReason {
  if (!(memoryForgetReasons as readonly string[]).includes(value)) {
    throw new MemoryStoreValidationError(
      `Invalid memory forget reason '${value}'.`,
    )
  }
}

function assertThreadMemoryMode(
  value: string,
): asserts value is ThreadMemoryMode {
  if (!(threadMemoryModes as readonly string[]).includes(value)) {
    throw new MemoryStoreValidationError(
      `Invalid thread memory mode '${value}'.`,
    )
  }
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  )
}
