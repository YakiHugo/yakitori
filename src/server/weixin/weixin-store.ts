// Isolated WeChat channel persistence under <rootDir>/weixin/.
// Credentials live in a 0600 JSON file; cursor, inbox, outbox and bound
// session history live in a dedicated SQLite database separate from
// sessions.sqlite so the channel can be moved or removed cleanly.
import { randomUUID } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type {
  WeixinCapabilityMode,
  WeixinPolicy,
  WeixinTarget,
} from "../../protocol/weixin.ts"
import type { WeixinMessageItem } from "./ilink-client.ts"

export type WeixinCredentials = Readonly<{
  accountId: string
  ownerUserId: string
  botToken: string
  baseUrl: string
  connectedAt: string
  localTokenHistory?: readonly string[]
}>

export type WeixinPersistedState = Readonly<{
  accountId: string | undefined
  ownerUserId: string | undefined
  enabled: boolean
  capabilityMode: WeixinCapabilityMode
  grantedAtMs: number | undefined
  boundSessionId: string | undefined
  getUpdatesBuf: string
  pausedUntilMs: number | undefined
  lastInboundAt: string | undefined
  lastOutboundAt: string | undefined
  lastError: string | undefined
}>

export type WeixinInboxStatus =
  | "received"
  | "dispatching"
  | "admitted"
  | "completed"
  | "interrupted"
  | "failed"
  | "rejected"

export type WeixinInboxRecord = NewWeixinInboxEntry &
  Readonly<{
    status: WeixinInboxStatus
    sessionId: string | undefined
    requestId: string | undefined
    turnId: string | undefined
    createdAt: string
    updatedAt: string
  }>

export type WeixinOutboxStatus =
  | "pending"
  | "sending"
  | "sent"
  | "unknown"
  | "failed"

export type WeixinOutboxRecord = Readonly<{
  id: string
  inboxKey: string | undefined
  runId?: string
  toUserId: string
  contextToken: string
  clientId: string
  chunkIndex: number
  bodyText: string
  status: WeixinOutboxStatus
  attempts: number
  lastError: string | undefined
  createdAt: string
  updatedAt: string
}>

export type NewWeixinInboxEntry = Readonly<{
  dedupKey: string
  accountId: string
  senderId: string
  messageId: string
  contextToken: string
  bodyText: string
  contentHash: string
  command?: string
  mediaItems?: readonly WeixinMessageItem[]
}>

export type NewWeixinOutboxEntry = Readonly<{
  inboxKey?: string
  toUserId: string
  contextToken: string
  clientId: string
  chunkIndex: number
  bodyText: string
}>

function ensurePrivateDirectory(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dirPath, 0o700)
  } catch {
    // Best effort on platforms/filesystems without POSIX chmod support.
  }
}

function writePrivateJsonAtomic(filePath: string, value: unknown): void {
  ensurePrivateDirectory(dirname(filePath))
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf-8",
    mode: 0o600,
  })
  try {
    chmodSync(tempPath, 0o600)
  } catch {
    // Best effort.
  }
  renameSync(tempPath, filePath)
}

function asCapabilityMode(value: unknown): WeixinCapabilityMode {
  return value === "read_only" ||
    value === "super_agent" ||
    value === "automation"
    ? value
    : "chat_only"
}

export class WeixinStore {
  readonly directory: string
  readonly credentialsPath: string
  readonly databasePath: string
  private readonly db: DatabaseSync
  private closed = false

  constructor(directory: string) {
    this.directory = directory
    this.credentialsPath = join(directory, "credentials.json")
    this.databasePath = join(directory, "weixin.sqlite")
    ensurePrivateDirectory(directory)
    this.db = new DatabaseSync(this.databasePath)
    this.db.exec("PRAGMA journal_mode = WAL;")
    this.db.exec("PRAGMA busy_timeout = 5000;")
    this.initializeSchema()
  }

  private initializeSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS weixin_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        account_id TEXT,
        owner_user_id TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        capability_mode TEXT NOT NULL DEFAULT 'chat_only',
        bound_session_id TEXT,
        get_updates_buf TEXT NOT NULL DEFAULT '',
        paused_until_ms INTEGER,
        last_inbound_at TEXT,
        last_outbound_at TEXT,
        last_error TEXT
      );

      INSERT OR IGNORE INTO weixin_state (id, enabled, capability_mode, get_updates_buf)
      VALUES (1, 1, 'chat_only', '');

      CREATE TABLE IF NOT EXISTS weixin_workspace (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        policy TEXT,
        project_id TEXT
      );
      INSERT OR IGNORE INTO weixin_workspace (id) VALUES (1);

      -- Only the current pairing may browse its own sessions. Keep the
      -- separate execution fences below even after unpairing.
      CREATE TABLE IF NOT EXISTS weixin_sessions (
        session_id TEXT PRIMARY KEY,
        project_id TEXT,
        target TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS weixin_recipients (
        source TEXT NOT NULL,
        recipient TEXT PRIMARY KEY
      );

      CREATE TABLE IF NOT EXISTS weixin_bound_sessions (
        session_id TEXT PRIMARY KEY,
        capability_mode TEXT NOT NULL DEFAULT 'chat_only',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS weixin_inbox (
        dedup_key TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        context_token TEXT NOT NULL,
        body_text TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        session_id TEXT,
        request_id TEXT,
        turn_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_weixin_inbox_status_created
        ON weixin_inbox (status, created_at);

      CREATE INDEX IF NOT EXISTS idx_weixin_inbox_turn
        ON weixin_inbox (session_id, turn_id);

      -- Preserve command provenance and media handles across a crash between
      -- cursor advance and dispatch. Discard CDN access keys after dispatch.
      CREATE TABLE IF NOT EXISTS weixin_pending_input (
        dedup_key TEXT PRIMARY KEY,
        command TEXT,
        media_json TEXT
      );
      CREATE TRIGGER IF NOT EXISTS weixin_release_input
      AFTER UPDATE OF status ON weixin_inbox
      WHEN NEW.status <> 'received'
      BEGIN
        DELETE FROM weixin_pending_input WHERE dedup_key = NEW.dedup_key;
      END;

      CREATE TABLE IF NOT EXISTS weixin_policy_change (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        changed_at_ms INTEGER NOT NULL
      );

      -- A crash between changing permissions and draining the inbox must
      -- never cause old requests to run under a more permissive policy.
      CREATE TRIGGER IF NOT EXISTS weixin_change_policy
      AFTER UPDATE OF capability_mode ON weixin_state
      WHEN NEW.capability_mode <> OLD.capability_mode
      BEGIN
        INSERT OR REPLACE INTO weixin_policy_change VALUES (1, CAST(unixepoch('subsec') * 1000 AS INTEGER));
        UPDATE weixin_inbox SET status = 'interrupted' WHERE status = 'received';
      END;

      CREATE TABLE IF NOT EXISTS weixin_outbox (
        id TEXT PRIMARY KEY,
        inbox_key TEXT,
        to_user_id TEXT NOT NULL,
        context_token TEXT NOT NULL,
        client_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        body_text TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_weixin_outbox_status_created
        ON weixin_outbox (status, created_at, chunk_index);
    `)
  }

  readCredentials(): WeixinCredentials | undefined {
    if (!existsSync(this.credentialsPath)) return undefined
    try {
      const parsed = JSON.parse(
        readFileSync(this.credentialsPath, "utf-8"),
      ) as Partial<WeixinCredentials>
      if (
        typeof parsed.accountId !== "string" ||
        !parsed.accountId.trim() ||
        typeof parsed.ownerUserId !== "string" ||
        !parsed.ownerUserId.trim() ||
        typeof parsed.botToken !== "string" ||
        !parsed.botToken.trim() ||
        typeof parsed.baseUrl !== "string" ||
        !parsed.baseUrl.trim()
      ) {
        return undefined
      }
      return {
        accountId: parsed.accountId.trim(),
        ownerUserId: parsed.ownerUserId.trim(),
        botToken: parsed.botToken.trim(),
        baseUrl: parsed.baseUrl.trim(),
        connectedAt:
          typeof parsed.connectedAt === "string"
            ? parsed.connectedAt
            : new Date().toISOString(),
        ...(Array.isArray(parsed.localTokenHistory)
          ? {
              localTokenHistory: parsed.localTokenHistory.filter(
                (item): item is string =>
                  typeof item === "string" && item.trim().length > 0,
              ),
            }
          : {}),
      }
    } catch {
      return undefined
    }
  }

  listLocalTokenHistory(): readonly string[] {
    const creds = this.readCredentials()
    if (!creds) return []
    const tokens = [
      creds.botToken,
      ...(creds.localTokenHistory ?? []).filter((t) => t !== creds.botToken),
    ]
    return tokens.slice(0, 10)
  }

  saveCredentials(credentials: {
    accountId: string
    ownerUserId: string
    botToken: string
    baseUrl: string
    connectedAt?: string
  }): WeixinCredentials {
    const previousHistory = this.listLocalTokenHistory()
    const history = [
      credentials.botToken,
      ...previousHistory.filter((t) => t !== credentials.botToken),
    ].slice(0, 10)
    const saved: WeixinCredentials = {
      accountId: credentials.accountId.trim(),
      ownerUserId: credentials.ownerUserId.trim(),
      botToken: credentials.botToken.trim(),
      baseUrl: credentials.baseUrl.trim(),
      connectedAt: credentials.connectedAt ?? new Date().toISOString(),
      localTokenHistory: history,
    }
    const current = this.readState()
    const accountChanged =
      current.accountId !== saved.accountId ||
      current.ownerUserId !== saved.ownerUserId
    // Revoke the previous grant before replacement credentials can be used,
    // even if the process exits between the file and database writes.
    if (accountChanged) this.clearAccount()
    writePrivateJsonAtomic(this.credentialsPath, saved)
    this.db
      .prepare(
        `UPDATE weixin_state
         SET account_id = ?,
             owner_user_id = ?,
             enabled = 1,
             get_updates_buf = ?,
             paused_until_ms = NULL,
             last_error = NULL
         WHERE id = 1`,
      )
      .run(
        saved.accountId,
        saved.ownerUserId,
        accountChanged ? "" : current.getUpdatesBuf,
      )
    return saved
  }

  clearAccount(): void {
    try {
      if (existsSync(this.credentialsPath)) {
        rmSync(this.credentialsPath, { force: true })
      }
    } catch {
      // Best effort cleanup.
    }
    this.db.exec("BEGIN IMMEDIATE")
    try {
      this.db
        .prepare(
          `UPDATE weixin_state
           SET account_id = NULL,
               owner_user_id = NULL,
               bound_session_id = NULL,
               capability_mode = 'chat_only',
               enabled = 0,
               get_updates_buf = '',
               last_inbound_at = NULL,
               last_outbound_at = NULL,
               paused_until_ms = NULL,
               last_error = NULL
           WHERE id = 1`,
        )
        .run()
      this.db.exec(
        "DELETE FROM weixin_sessions; DELETE FROM weixin_recipients; UPDATE weixin_workspace SET policy = NULL, project_id = NULL",
      )
      this.db
        .prepare(
          `UPDATE weixin_inbox SET status = 'interrupted', updated_at = ?
           WHERE status IN ('received', 'dispatching', 'admitted')`,
        )
        .run(new Date().toISOString())
      this.db
        .prepare(
          `UPDATE weixin_outbox
           SET status = 'failed', last_error = 'Account disconnected', updated_at = ?
           WHERE status IN ('pending', 'sending')`,
        )
        .run(new Date().toISOString())
      this.db.exec("COMMIT")
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  rememberRecipient(source: string, recipient: string) {
    this.db
      .prepare("INSERT OR IGNORE INTO weixin_recipients VALUES (?,?)")
      .run(source, recipient)
  }

  ownsRecipient(source: string, recipient: string) {
    return !!this.db
      .prepare("SELECT 1 FROM weixin_recipients WHERE source=? AND recipient=?")
      .get(source, recipient)
  }

  workspace() {
    const row = this.db
      .prepare("SELECT policy, project_id FROM weixin_workspace WHERE id = 1")
      .get()
    const saved =
      typeof row?.policy === "string"
        ? (JSON.parse(row.policy) as WeixinPolicy)
        : undefined
    return {
      policy: saved && {
        primary: saved.primary,
        allowedTargets: saved.allowedTargets ?? [],
        projects: saved.projects,
        allowDesktopSessions: saved.allowDesktopSessions,
        allowDelegation: saved.allowDelegation,
      },
      projectId:
        typeof row?.project_id === "string" ? row.project_id : undefined,
    }
  }

  setPolicy(
    policy: WeixinPolicy,
    projectId: string | undefined,
    boundSessionId: string | undefined,
  ): void {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      this.db
        .prepare("UPDATE weixin_workspace SET policy = ?, project_id = ?")
        .run(JSON.stringify(policy), projectId ?? null)
      this.db
        .prepare("UPDATE weixin_state SET bound_session_id = ? WHERE id = 1")
        .run(boundSessionId ?? null)
      // Keeping a conversation must not carry over old delegation grants or
      // let messages received before the change use newly granted permissions.
      this.db.exec(`DELETE FROM weixin_recipients;
        INSERT OR REPLACE INTO weixin_policy_change VALUES (1, CAST(unixepoch('subsec') * 1000 AS INTEGER));
        UPDATE weixin_inbox SET status = 'interrupted' WHERE status = 'received';
        COMMIT`)
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  selectProject(projectId: string): void {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      this.db
        .prepare("UPDATE weixin_workspace SET project_id = ?")
        .run(projectId)
      this.db.exec("UPDATE weixin_state SET bound_session_id = NULL; COMMIT")
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  rememberSession(
    id: string,
    projectId: string | undefined,
    target: WeixinTarget,
  ) {
    this.db
      .prepare("INSERT OR IGNORE INTO weixin_sessions VALUES (?, ?, ?)")
      .run(id, projectId ?? null, JSON.stringify(target))
  }

  sessionTarget(
    id: string,
    projectId: string | undefined,
  ): WeixinTarget | undefined {
    const row = this.db
      .prepare(
        "SELECT target FROM weixin_sessions WHERE session_id = ? AND project_id IS ?",
      )
      .get(id, projectId ?? null)
    return typeof row?.target === "string"
      ? (JSON.parse(row.target) as WeixinTarget)
      : undefined
  }

  readState(): WeixinPersistedState {
    const row = this.db
      .prepare(
        `SELECT account_id, owner_user_id, enabled, capability_mode,
                bound_session_id, get_updates_buf, paused_until_ms,
                last_inbound_at, last_outbound_at, last_error,
                (SELECT changed_at_ms FROM weixin_policy_change WHERE id = 1) AS granted_at_ms
         FROM weixin_state WHERE id = 1`,
      )
      .get() as Record<string, unknown> | undefined
    return {
      accountId:
        typeof row?.account_id === "string" ? row.account_id : undefined,
      ownerUserId:
        typeof row?.owner_user_id === "string" ? row.owner_user_id : undefined,
      enabled: row?.enabled === 1,
      capabilityMode: asCapabilityMode(row?.capability_mode),
      grantedAtMs:
        typeof row?.granted_at_ms === "number" ? row.granted_at_ms : undefined,
      boundSessionId:
        typeof row?.bound_session_id === "string"
          ? row.bound_session_id
          : undefined,
      getUpdatesBuf:
        typeof row?.get_updates_buf === "string" ? row.get_updates_buf : "",
      pausedUntilMs:
        typeof row?.paused_until_ms === "number"
          ? row.paused_until_ms
          : undefined,
      lastInboundAt:
        typeof row?.last_inbound_at === "string"
          ? row.last_inbound_at
          : undefined,
      lastOutboundAt:
        typeof row?.last_outbound_at === "string"
          ? row.last_outbound_at
          : undefined,
      lastError:
        typeof row?.last_error === "string" ? row.last_error : undefined,
    }
  }

  updateSettings(patch: {
    enabled?: boolean
    capabilityMode?: WeixinCapabilityMode
    boundSessionId?: string | null
    pausedUntilMs?: number | null
    lastInboundAt?: string
    lastOutboundAt?: string
    lastError?: string | null
  }): WeixinPersistedState {
    const current = this.readState()
    const nextEnabled = patch.enabled ?? current.enabled
    const nextCapability = patch.capabilityMode ?? current.capabilityMode
    const nextSessionId =
      patch.boundSessionId === undefined
        ? current.boundSessionId
        : (patch.boundSessionId ?? undefined)
    const nextPausedUntil =
      patch.pausedUntilMs === undefined
        ? current.pausedUntilMs
        : (patch.pausedUntilMs ?? undefined)
    const nextInboundAt = patch.lastInboundAt ?? current.lastInboundAt
    const nextOutboundAt = patch.lastOutboundAt ?? current.lastOutboundAt
    const nextLastError =
      patch.lastError === undefined
        ? current.lastError
        : (patch.lastError ?? undefined)

    this.db
      .prepare(
        `UPDATE weixin_state
         SET enabled = ?,
             capability_mode = ?,
             bound_session_id = ?,
             paused_until_ms = ?,
             last_inbound_at = ?,
             last_outbound_at = ?,
             last_error = ?
         WHERE id = 1`,
      )
      .run(
        nextEnabled ? 1 : 0,
        nextCapability,
        nextSessionId ?? null,
        nextPausedUntil ?? null,
        nextInboundAt ?? null,
        nextOutboundAt ?? null,
        nextLastError ?? null,
      )
    return this.readState()
  }

  recordBoundSession(
    sessionId: string,
    capabilityMode: WeixinCapabilityMode = this.readState().capabilityMode,
  ): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO weixin_bound_sessions (session_id, capability_mode, created_at)
         VALUES (?, ?, ?)`,
      )
      .run(sessionId, capabilityMode, new Date().toISOString())
  }

  readBoundSessionCapabilityMode(
    sessionId: string,
  ): WeixinCapabilityMode | undefined {
    const row = this.db
      .prepare(
        `SELECT capability_mode FROM weixin_bound_sessions WHERE session_id = ? LIMIT 1`,
      )
      .get(sessionId) as Record<string, unknown> | undefined
    if (row === undefined) return undefined
    return asCapabilityMode(row.capability_mode)
  }

  /**
   * Atomically advance the long-poll cursor and insert deduplicated inbound
   * messages in one SQLite transaction so crashes cannot advance the cursor
   * past unrecorded messages.
   */
  recordUpdatesBatch(
    nextCursor: string,
    entries: readonly NewWeixinInboxEntry[],
  ): WeixinInboxRecord[] {
    const now = new Date().toISOString()
    const inserted: WeixinInboxRecord[] = []
    this.db.exec("BEGIN IMMEDIATE")
    try {
      this.db
        .prepare(`UPDATE weixin_state SET get_updates_buf = ? WHERE id = 1`)
        .run(nextCursor)

      const insertStmt = this.db.prepare(`
        INSERT OR IGNORE INTO weixin_inbox (
          dedup_key, account_id, sender_id, message_id, context_token,
          body_text, content_hash, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
      `)
      for (const entry of entries) {
        const result = insertStmt.run(
          entry.dedupKey,
          entry.accountId,
          entry.senderId,
          entry.messageId,
          entry.contextToken,
          entry.bodyText,
          entry.contentHash,
          now,
          now,
        )
        if (!result.changes) continue
        const current: WeixinInboxRecord = {
          ...entry,
          status: "received",
          sessionId: undefined,
          requestId: undefined,
          turnId: undefined,
          createdAt: now,
          updatedAt: now,
        }
        // WeChat can deliver a photo album and its caption as separate
        // messages in one poll. Combine only newly inserted neighbors, with
        // at most one caption. Keep every original ID for redelivery dedup.
        const previous = inserted.at(-1)
        if (
          previous &&
          !previous.command &&
          !current.command &&
          previous.accountId === current.accountId &&
          previous.senderId === current.senderId &&
          ((!previous.bodyText && previous.mediaItems?.length) ||
            (!current.bodyText && current.mediaItems?.length))
        ) {
          const keep = previous.bodyText ? previous : current
          const absorbed = keep === current ? previous : current
          this.updateInbox(absorbed.dedupKey, { status: "completed" })
          inserted[inserted.length - 1] = {
            ...keep,
            mediaItems: [
              ...(previous.mediaItems ?? []),
              ...(current.mediaItems ?? []),
            ],
          }
        } else {
          inserted.push(current)
        }
      }
      for (const entry of inserted) {
        if (!entry.command && !entry.mediaItems?.length) continue
        this.db
          .prepare(
            `INSERT INTO weixin_pending_input (dedup_key, command, media_json)
             VALUES (?, ?, ?)`,
          )
          .run(
            entry.dedupKey,
            entry.command ?? null,
            entry.mediaItems?.length ? JSON.stringify(entry.mediaItems) : null,
          )
      }
      if (inserted.length > 0) {
        this.db
          .prepare(`UPDATE weixin_state SET last_inbound_at = ? WHERE id = 1`)
          .run(now)
      }
      this.db.exec("COMMIT")
      return inserted
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  latestContext(accountId: string, owner: string) {
    const row = this.db
      .prepare(
        "SELECT context_token FROM weixin_inbox WHERE account_id=? AND sender_id=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(accountId, owner)
    return row ? String(row.context_token) : undefined
  }

  listInboxByStatus(
    statuses: readonly WeixinInboxStatus[],
  ): WeixinInboxRecord[] {
    if (statuses.length === 0) return []
    const placeholders = statuses.map(() => "?").join(", ")
    const rows = this.db
      .prepare(
        `SELECT dedup_key, account_id, sender_id, message_id, context_token,
                body_text, content_hash, status, session_id, request_id,
                turn_id, created_at, updated_at, command, media_json
         FROM weixin_inbox LEFT JOIN weixin_pending_input USING (dedup_key)
         WHERE status IN (${placeholders})
         ORDER BY created_at, weixin_inbox.rowid`,
      )
      .all(...statuses) as Record<string, unknown>[]
    return rows.map(mapInboxRow)
  }

  findInboxByTurn(
    sessionId: string,
    turnId: string,
  ): WeixinInboxRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT dedup_key, account_id, sender_id, message_id, context_token,
                body_text, content_hash, status, session_id, request_id,
                turn_id, created_at, updated_at
         FROM weixin_inbox
         WHERE session_id = ? AND turn_id = ?
         LIMIT 1`,
      )
      .get(sessionId, turnId) as Record<string, unknown> | undefined
    return row ? mapInboxRow(row) : undefined
  }

  updateInbox(
    dedupKey: string,
    patch: {
      status: WeixinInboxStatus
      sessionId?: string
      requestId?: string
      turnId?: string
    },
  ): void {
    const now = new Date().toISOString()
    this.db
      .prepare(
        `UPDATE weixin_inbox
         SET status = ?,
             session_id = COALESCE(?, session_id),
             request_id = COALESCE(?, request_id),
             turn_id = COALESCE(?, turn_id),
             updated_at = ?
         WHERE dedup_key = ?`,
      )
      .run(
        patch.status,
        patch.sessionId ?? null,
        patch.requestId ?? null,
        patch.turnId ?? null,
        now,
        dedupKey,
      )
  }

  hasOutboxClient(clientId: string) {
    return !!this.db
      .prepare("SELECT 1 FROM weixin_outbox WHERE client_id=?")
      .get(clientId)
  }

  enqueueOutbox(
    entries: readonly NewWeixinOutboxEntry[],
  ): WeixinOutboxRecord[] {
    if (entries.length === 0) return []
    const now = new Date().toISOString()
    const created: WeixinOutboxRecord[] = []
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const stmt = this.db.prepare(`
        INSERT INTO weixin_outbox (
          id, inbox_key, to_user_id, context_token, client_id,
          chunk_index, body_text, status, attempts, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)
      `)
      for (const entry of entries) {
        const id = `wxout_${randomUUID()}`
        stmt.run(
          id,
          entry.inboxKey ?? null,
          entry.toUserId,
          entry.contextToken,
          entry.clientId,
          entry.chunkIndex,
          entry.bodyText,
          now,
          now,
        )
        created.push({
          id,
          inboxKey: entry.inboxKey,
          toUserId: entry.toUserId,
          contextToken: entry.contextToken,
          clientId: entry.clientId,
          chunkIndex: entry.chunkIndex,
          bodyText: entry.bodyText,
          status: "pending",
          attempts: 0,
          lastError: undefined,
          createdAt: now,
          updatedAt: now,
        })
      }
      this.db.exec("COMMIT")
      return created
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  /**
   * Mark outbox rows that were mid-HTTP during a crash as 'unknown' so we
   * do not blindly duplicate-send replies whose delivery status is uncertain.
   */
  markInFlightOutboxUnknown(): number {
    const result = this.db
      .prepare(
        `UPDATE weixin_outbox
         SET status = 'unknown', last_error = 'Interrupted while sending', updated_at = ?
         WHERE status = 'sending'`,
      )
      .run(new Date().toISOString())
    return Number(result.changes)
  }

  listPendingOutbox(): WeixinOutboxRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, inbox_key, to_user_id, context_token, client_id,
                chunk_index, body_text, status, attempts, last_error,
                created_at, updated_at,
                (SELECT turn_id FROM weixin_inbox WHERE dedup_key = inbox_key) AS run_id
         FROM weixin_outbox
         WHERE status = 'pending'
         ORDER BY created_at ASC, chunk_index ASC`,
      )
      .all() as Record<string, unknown>[]
    return rows.map(mapOutboxRow)
  }

  markOutboxSending(id: string): void {
    this.db
      .prepare(
        `UPDATE weixin_outbox
         SET status = 'sending', attempts = attempts + 1, updated_at = ?
         WHERE id = ?`,
      )
      .run(new Date().toISOString(), id)
  }

  markOutboxSent(id: string): void {
    const now = new Date().toISOString()
    this.db.exec("BEGIN IMMEDIATE")
    try {
      this.db
        .prepare(
          `UPDATE weixin_outbox
           SET status = 'sent', last_error = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(now, id)
      this.db
        .prepare(`UPDATE weixin_state SET last_outbound_at = ? WHERE id = 1`)
        .run(now)
      this.db.exec("COMMIT")
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  markOutboxOutcome(
    id: string,
    status: "pending" | "unknown" | "failed",
    errorMessage: string,
  ): void {
    this.db
      .prepare(
        `UPDATE weixin_outbox
         SET status = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(status, errorMessage, new Date().toISOString(), id)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}

function mapInboxRow(row: Record<string, unknown>): WeixinInboxRecord {
  return {
    dedupKey: String(row.dedup_key),
    accountId: String(row.account_id),
    senderId: String(row.sender_id),
    messageId: String(row.message_id),
    contextToken: String(row.context_token),
    bodyText: String(row.body_text),
    contentHash: String(row.content_hash),
    ...(typeof row.command === "string" ? { command: row.command } : {}),
    ...(typeof row.media_json === "string"
      ? { mediaItems: JSON.parse(row.media_json) as WeixinMessageItem[] }
      : {}),
    status: row.status as WeixinInboxStatus,
    sessionId: typeof row.session_id === "string" ? row.session_id : undefined,
    requestId: typeof row.request_id === "string" ? row.request_id : undefined,
    turnId: typeof row.turn_id === "string" ? row.turn_id : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

function mapOutboxRow(row: Record<string, unknown>): WeixinOutboxRecord {
  return {
    id: String(row.id),
    inboxKey: typeof row.inbox_key === "string" ? row.inbox_key : undefined,
    ...(typeof row.run_id === "string" ? { runId: row.run_id } : {}),
    toUserId: String(row.to_user_id),
    contextToken: String(row.context_token),
    clientId: String(row.client_id),
    chunkIndex: Number(row.chunk_index),
    bodyText: String(row.body_text),
    status: row.status as WeixinOutboxStatus,
    attempts: Number(row.attempts),
    lastError: typeof row.last_error === "string" ? row.last_error : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}
