// Isolated WeChat channel persistence under <rootDir>/weixin/.
// Credentials live in a 0600 JSON file; cursor, inbox, outbox and bound
// session history live in a dedicated SQLite database separate from
// sessions.sqlite so the channel can be moved or removed cleanly.
import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { WeixinCapabilityMode } from "../../protocol/weixin.ts"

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

export type WeixinInboxRecord = Readonly<{
  dedupKey: string
  accountId: string
  senderId: string
  messageId: string
  contextToken: string
  bodyText: string
  contentHash: string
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
  return value === "read_only" ? "read_only" : "chat_only"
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
    writePrivateJsonAtomic(this.credentialsPath, saved)

    const current = this.readState()
    const accountChanged = current.accountId !== saved.accountId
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
               enabled = 0,
               get_updates_buf = '',
               paused_until_ms = NULL,
               last_error = NULL
           WHERE id = 1`,
        )
        .run()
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

  readState(): WeixinPersistedState {
    const row = this.db
      .prepare(
        `SELECT account_id, owner_user_id, enabled, capability_mode,
                bound_session_id, get_updates_buf, paused_until_ms,
                last_inbound_at, last_outbound_at, last_error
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
    if (nextSessionId) {
      this.recordBoundSession(nextSessionId, nextCapability)
    }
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
        if (Number(result.changes) > 0) {
          inserted.push({
            dedupKey: entry.dedupKey,
            accountId: entry.accountId,
            senderId: entry.senderId,
            messageId: entry.messageId,
            contextToken: entry.contextToken,
            bodyText: entry.bodyText,
            contentHash: entry.contentHash,
            status: "received",
            sessionId: undefined,
            requestId: undefined,
            turnId: undefined,
            createdAt: now,
            updatedAt: now,
          })
        }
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

  listInboxByStatus(
    statuses: readonly WeixinInboxStatus[],
  ): WeixinInboxRecord[] {
    if (statuses.length === 0) return []
    const placeholders = statuses.map(() => "?").join(", ")
    const rows = this.db
      .prepare(
        `SELECT dedup_key, account_id, sender_id, message_id, context_token,
                body_text, content_hash, status, session_id, request_id,
                turn_id, created_at, updated_at
         FROM weixin_inbox
         WHERE status IN (${placeholders})
         ORDER BY created_at ASC`,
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

  enqueueOutbox(entries: readonly NewWeixinOutboxEntry[]): WeixinOutboxRecord[] {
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
                created_at, updated_at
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
