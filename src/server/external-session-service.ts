import { randomUUID } from "node:crypto"
import type {
  EngineSessionChange,
  EngineSessionSummary,
} from "../protocol/engine.ts"
import {
  externalChangeCursor,
  externalSessionActivity,
  recordExternalChange,
  updateExternalActivity,
  readExternalChanges,
} from "./external-session-changes.ts"
import { initializeExternalSessionTables } from "./external-session-schema.ts"
import {
  ExternalSessionCreation,
  type ExternalSessionCreate,
} from "./external-session-creation.ts"
import { EngineSessionStateError } from "./engines/engine.ts"
import type { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import type { PreparedAttachments } from "../core/rollout-assets.ts"
import { connectStateStore } from "../kernel/sqlite.ts"
import type { UserAttachment } from "../protocol/asset-types.ts"
import type { InputContent } from "../protocol/user-input.ts"
import type {
  EngineAdapter,
  EngineBinding,
  EngineEvent,
  EngineInput,
  EnginePermissionResponse,
  EngineSendResult,
} from "./engines/engine.ts"

export type ExternalAppSession = Readonly<{
  id: string
  title?: string
  projectId?: string
  selectedModel?: string
  binding: EngineBinding
  createdAt: number
  updatedAt: number
}>
export type ObservedEngineEvent = Readonly<{
  seq: number
  createdAt: number
  event:
    | EngineEvent
    | Readonly<{
        type: "input.submitted"
        requestId: string
        turnId: string
        text: string
        content?: InputContent
      }>
    | Readonly<{
        type: "permission.resolved"
        requestId: string
        turnId?: string
        optionId: string
      }>
}>
export type ExternalRequest = Readonly<{
  requestId: string
  input: EngineInput
  status: "pending" | "accepted" | "rejected" | "terminal" | "unknown"
  turnId?: string
  reason?: string
}>
export type ExternalSessionRead = Readonly<{
  session: ExternalAppSession
  cursor: number
  events: readonly ObservedEngineEvent[]
  requests: readonly ExternalRequest[]
  history: "observed"
}>
type HistoryBinding = Readonly<{
  id: string
  cwd: string | null
  placement: string | null
}>

type PrepareEngineAttachments = (
  sessionId: string,
  requestId: string,
  attachments: readonly UserAttachment[],
) => Promise<PreparedAttachments>

// This is an app display/index store for external engines, never their context
// database. Native Yakitori sessions continue to use their canonical rollout.
export class ExternalSessionService {
  readonly #changed:
    | ((sessionId: string, listChanged?: true) => void)
    | undefined
  readonly #removed: ((binding: EngineBinding) => void) | undefined
  readonly #publish: ((change: EngineSessionChange) => void) | undefined
  readonly #engine: EngineAdapter
  readonly #closeDatabase: () => void
  readonly #database: DatabaseSync
  readonly #prepareAttachments: PrepareEngineAttachments | undefined
  readonly #bound = new Map<string, Promise<EngineBinding>>()
  readonly #unsubscribe = new Map<string, () => void>()
  readonly #listeners = new Map<
    string,
    Set<(event: ObservedEngineEvent) => void>
  >()
  readonly #openingHistory = new Map<
    string,
    { cwd: string; operation: Promise<ExternalAppSession> }
  >()
  readonly #sending = new Map<string, Promise<EngineSendResult>>()
  readonly #operations = new Set<Promise<unknown>>()
  readonly #operationsBySession = new Map<string, Set<Promise<unknown>>>()
  readonly #deleting = new Map<string, Promise<boolean>>()
  readonly #creations: ExternalSessionCreation<ExternalAppSession>
  readonly #discardAssets: ((id: string) => Promise<void>) | undefined
  #closing = false
  #closed = false
  #closeTask: Promise<void> | undefined

  constructor(options: {
    engine: EngineAdapter
    database: DatabaseSync | string
    publish?: (change: EngineSessionChange) => void
    changed?: (sessionId: string, listChanged?: true) => void
    removed?: (binding: EngineBinding) => void
    prepareAttachments?: PrepareEngineAttachments
    discardAssets?: (id: string) => Promise<void>
  }) {
    this.#removed = options.removed
    this.#publish = options.publish
    this.#changed = options.changed
    this.#engine = options.engine
    this.#prepareAttachments = options.prepareAttachments
    const { database, close } = connectStateStore(
      options.database,
      initializeExternalSessionTables,
    )
    this.#database = database
    this.#creations = new ExternalSessionCreation(database, options.engine.id)
    this.#discardAssets = options.discardAssets
    this.#closeDatabase = close
    try {
      // A process restart is not evidence that the external engine stopped. Keep
      // unfinished submissions explicitly unknown rather than automatically retry.
      for (const session of this.list()) {
        for (const request of this.#requests(session.id)) {
          if (request.status !== "pending" && request.status !== "accepted")
            continue
          this.#saveRequest(session.id, { ...request, status: "unknown" })
          if (request.turnId !== undefined)
            this.#append(session.id, {
              type: "turn.status",
              turnId: request.turnId,
              status: "disconnected",
              message: "Application restarted before observing completion.",
            })
        }
      }
      // End any background observation that survived a crash before EOF.
      const backgrounds = this.#database
        .prepare(
          "SELECT id FROM external_sessions WHERE engine_id = ? AND json_extract(data, '$.observingBackground') = 1",
        )
        .all(this.#engine.id)
      for (const row of backgrounds)
        this.#append(String(row.id), { type: "observation.ended" })
    } catch (error) {
      this.#closeDatabase()
      throw error
    }
  }

  cursor(id: string): number {
    return externalChangeCursor(this.#database, id)
  }
  changes(id: string, afterSeq: number) {
    return readExternalChanges(this.#database, id, afterSeq)
  }
  summary(id: string): EngineSessionSummary {
    const { binding, ...metadata } = this.#require(id)
    const title = this.#presentation(id)?.title
    return {
      ...metadata,
      ...(typeof title === "string" ? { title } : {}),
      engineId: binding.engineId,
      cwd: binding.cwd,
      revision: this.cursor(id),
      activity: externalSessionActivity(this.#database, id),
    }
  }
  catalogChanged(id: string): void {
    const change = this.#recordCatalogChange(id)
    this.#publish?.(change)
  }

  #recordCatalogChange(id: string): EngineSessionChange {
    return recordExternalChange(
      this.#database,
      id,
      undefined,
      undefined,
      this.summary(id),
    )
  }

  create(input: ExternalSessionCreate): Promise<ExternalAppSession> {
    return this.#run(() =>
      this.#creations.create(
        input,
        (id) => this.#session(id),
        (id) => this.#create(id, input),
      ),
    )
  }

  historyBindings(engineSessionId: string): readonly HistoryBinding[] {
    return this.#database
      .prepare(
        "SELECT id,cwd,placement FROM external_sessions WHERE engine_id=? AND engine_session_id=? LIMIT 2",
      )
      .all(this.#engine.id, engineSessionId) as HistoryBinding[]
  }

  #existingHistory(
    engineSessionId: string,
    cwd: string,
  ): ExternalAppSession | undefined {
    const rows = this.historyBindings(engineSessionId)
    if (rows.length > 1)
      throw new EngineSessionStateError(
        "Multiple local conversations already use this engine history.",
      )
    const row = rows[0]
    if (!row) return undefined
    if (row.placement !== null)
      throw new EngineSessionStateError(
        "Open this side conversation from its parent.",
      )
    if (row.cwd !== cwd)
      throw new EngineSessionStateError(
        "The local binding uses a different working directory from this engine history.",
      )
    this.#checkAccepting(row.id)
    return this.#require(row.id)
  }

  openHistory(input: {
    engineSessionId: string
    cwd: string
    title?: string
  }): Promise<ExternalAppSession> {
    return this.#run(async () => {
      const local = this.#existingHistory(input.engineSessionId, input.cwd)
      if (local) return local
      const pending = this.#openingHistory.get(input.engineSessionId)
      if (pending) {
        if (pending.cwd !== input.cwd)
          throw new EngineSessionStateError(
            "This history is already opening in a different working directory.",
          )
        return pending.operation
      }
      const acquiring = this.#create(
        `session_${randomUUID()}`,
        input,
        input.engineSessionId,
      )
      this.#openingHistory.set(input.engineSessionId, {
        cwd: input.cwd,
        operation: acquiring,
      })
      try {
        return await acquiring
      } finally {
        this.#openingHistory.delete(input.engineSessionId)
      }
    })
  }

  async #create(
    id: string,
    input: ExternalSessionCreate,
    engineSessionId?: string,
  ): Promise<ExternalAppSession> {
    const target = {
      appSessionId: id,
      cwd: input.cwd,
      ...(input.projectId ? { projectId: input.projectId } : {}),
    }
    const binding =
      engineSessionId === undefined
        ? await this.#engine.bind(target)
        : await this.#engine.attachSession?.({ ...target, engineSessionId })
    if (!binding)
      throw new EngineSessionStateError(
        "This engine cannot open historical sessions.",
      )
    let unsubscribe: (() => void) | undefined
    let state: "loading" | "committed" | "released" = "loading"
    try {
      if (
        binding.engineId !== this.#engine.id ||
        binding.appSessionId !== id ||
        binding.cwd !== input.cwd ||
        (engineSessionId !== undefined &&
          binding.engineSessionId !== engineSessionId)
      )
        throw new Error("Engine returned an invalid session binding.")
      this.#checkAccepting()
      let catalog: EngineSessionChange
      this.#database.exec("BEGIN IMMEDIATE")
      try {
        // Recheck ownership after loading. Another database connection may
        // have committed this remote id while the engine was answering.
        if (engineSessionId !== undefined) {
          const local = this.#existingHistory(engineSessionId, input.cwd)
          if (local) return local
        }
        const now = Date.now()
        const session: ExternalAppSession & { engineTitle?: string } = {
          id,
          binding,
          createdAt: now,
          updatedAt: now,
          ...(input.projectId === undefined
            ? {}
            : { projectId: input.projectId }),
          ...(input.title === undefined
            ? {}
            : engineSessionId === undefined
              ? { title: input.title }
              : { engineTitle: input.title }),
        }
        this.#database
          .prepare(
            "INSERT INTO external_sessions (id,engine_id,data) VALUES(?,?,?)",
          )
          .run(id, this.#engine.id, JSON.stringify(session))
        // subscribe drains load's buffered history synchronously. The first
        // visible directory row and the replay it advertises commit together.
        unsubscribe = this.#engine.subscribe(binding, (event) => {
          if (state === "committed") this.#append(id, event)
          else if (state === "loading") this.#writeEvent(id, event)
        })
        catalog = recordExternalChange(
          this.#database,
          id,
          undefined,
          undefined,
          this.summary(id),
        )
        this.#database.exec("COMMIT")
        state = "committed"
      } finally {
        if (this.#database.isTransaction) this.#database.exec("ROLLBACK")
      }
      this.#unsubscribe.set(id, unsubscribe)
      this.#publish?.(catalog)
      this.#changed?.(id, true)
      return this.#require(id)
    } finally {
      if (state !== "committed") {
        state = "released"
        unsubscribe?.()
        await this.#engine.releaseBinding?.(binding)
      }
    }
  }

  list(): ExternalAppSession[] {
    this.#checkOpen()
    return this.#database
      .prepare("SELECT data FROM external_sessions WHERE engine_id = ?")
      .all(this.#engine.id)
      .map((row) => storedSession(String(row.data)))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  read(id: string): ExternalSessionRead | undefined {
    this.#checkOpen()
    const session = this.#session(id)
    if (session === undefined) return undefined
    const events = this.#database
      .prepare(
        "SELECT data FROM external_events WHERE session_id = ? ORDER BY seq",
      )
      .all(id)
      .map((row) => JSON.parse(String(row.data)) as ObservedEngineEvent)
    return {
      session,
      cursor: this.cursor(id),
      events,
      requests: this.#requests(id),
      history: "observed",
    }
  }

  hasSession(id: string): boolean {
    this.#checkOpen()
    return this.#session(id) !== undefined
  }

  send(id: string, input: EngineInput): Promise<EngineSendResult> {
    return this.#run(() => this.#admit(id, input), id)
  }

  async #admit(id: string, input: EngineInput): Promise<EngineSendResult> {
    this.#require(id)
    const row = this.#database
      .prepare(
        "SELECT data FROM external_requests WHERE session_id=? AND request_id=?",
      )
      .get(id, input.requestId)
    const existing = row
      ? (JSON.parse(String(row.data)) as ExternalRequest)
      : undefined
    if (existing !== undefined) {
      if (!isDeepStrictEqual(existing.input, input))
        return { status: "rejected", reason: "request_conflict" }
      const active = this.#sending.get(`${id}\0${input.requestId}`)
      if (active !== undefined) return active
      if (
        (existing.status === "accepted" || existing.status === "terminal") &&
        existing.turnId !== undefined
      )
        return { status: "accepted", turnId: existing.turnId, replayed: true }
      return {
        status: "rejected",
        reason:
          existing.status === "rejected"
            ? (existing.reason ?? "rejected")
            : "outcome_unknown",
      }
    }
    // Persist the intent before crossing the process boundary. Any exception
    // after this fence leaves an unknown outcome which cannot be blindly sent.
    if (
      !this.#saveRequest(id, {
        requestId: input.requestId,
        input,
        status: "pending",
      })
    )
      return {
        status: "rejected",
        reason: "Restore this conversation before sending a message.",
      }
    const sending = this.#send(id, input)
    this.#sending.set(`${id}\0${input.requestId}`, sending)
    try {
      return await sending
    } finally {
      this.#sending.delete(`${id}\0${input.requestId}`)
    }
  }

  async #send(id: string, input: EngineInput): Promise<EngineSendResult> {
    let prepared: PreparedAttachments | undefined
    let dispatched = false
    try {
      const binding = await this.#bind(id)
      this.#checkAccepting(id)
      let content = input.content
      if (content !== undefined && content.attachments.length > 0) {
        try {
          prepared = await this.#prepareAttachments?.(
            id,
            input.requestId,
            content.attachments,
          )
          if (prepared === undefined)
            throw new Error("Engine attachments are unavailable.")
        } catch (error) {
          const reason =
            error instanceof Error
              ? error.message
              : "Could not prepare engine attachments."
          this.#saveRequest(id, {
            requestId: input.requestId,
            input,
            status: "rejected",
            reason,
          })
          return { status: "rejected", reason }
        }
        content = { ...content, attachments: prepared.attachments }
      }
      this.#checkAccepting(id)
      dispatched = true
      const result = await this.#engine.send(binding, {
        ...input,
        ...(content === undefined ? {} : { content }),
      })
      if (result.status === "rejected") {
        await prepared?.rollback()
        this.#saveRequest(id, {
          requestId: input.requestId,
          input,
          status: "rejected",
          reason: result.reason,
        })
        return result
      }
      const latest = this.#database
        .prepare(
          "SELECT json_extract(data, '$.event') AS event FROM external_events WHERE session_id=? AND json_valid(data) AND json_extract(data, '$.event.type')='turn.status' AND json_extract(data, '$.event.turnId')=? ORDER BY seq DESC LIMIT 1",
        )
        .get(id, result.turnId)
      const observed = latest
        ? (JSON.parse(String(latest.event)) as EngineEvent)
        : undefined
      const status =
        observed?.type === "turn.status" && observed.status === "disconnected"
          ? "unknown"
          : observed?.type === "turn.status" &&
              ["completed", "failed", "cancelled"].includes(observed.status)
            ? "terminal"
            : "accepted"
      this.#saveRequest(id, {
        requestId: input.requestId,
        input,
        status,
        turnId: result.turnId,
      })
      this.#append(id, {
        type: "input.submitted",
        requestId: input.requestId,
        turnId: result.turnId,
        text: input.text,
        ...(content === undefined ? {} : { content }),
      })
      return result
    } catch (error) {
      if (!dispatched) await prepared?.rollback()
      this.#saveRequest(id, {
        requestId: input.requestId,
        input,
        status: "unknown",
        reason: error instanceof Error ? error.message : "Engine send failed.",
      })
      throw error
    }
  }

  cancel(id: string, turnId: string, reason?: string) {
    return this.#run(async () => {
      const binding = await this.#bind(id)
      this.#checkAccepting(id)
      return this.#engine.cancel(binding, turnId, reason)
    }, id)
  }

  configure(id: string, configId: string, value: string): Promise<boolean> {
    return this.#run(async () => {
      const binding = await this.#bind(id)
      this.#checkAccepting(id)
      return (
        (await this.#engine.configure?.(binding, configId, value, (model) =>
          this.#saveSelectedModel(id, model),
        )) ?? false
      )
    }, id)
  }

  #saveSelectedModel(id: string, model: string): void {
    let change: EngineSessionChange | undefined
    this.#database.exec("BEGIN IMMEDIATE")
    try {
      const update = this.#database
        .prepare(
          "UPDATE external_sessions SET data=json_set(data,'$.selectedModel',?) WHERE id=? AND json_extract(data,'$.selectedModel') IS NOT ?",
        )
        .run(model, id, model)
      if (update.changes) change = this.#recordCatalogChange(id)
      this.#database.exec("COMMIT")
    } finally {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK")
    }
    if (change) this.#publish?.(change)
  }

  respondPermission(
    id: string,
    response: EnginePermissionResponse,
  ): Promise<boolean> {
    return this.#run(() => this.#respondPermission(id, response), id)
  }

  async #respondPermission(
    id: string,
    response: EnginePermissionResponse,
  ): Promise<boolean> {
    const binding = await this.#bind(id)
    this.#checkAccepting(id)
    const resolved = await this.#engine.respondPermission(binding, response)
    if (resolved)
      this.#append(id, {
        type: "permission.resolved",
        requestId: response.requestId,
        optionId: response.optionId,
        ...(response.turnId === undefined ? {} : { turnId: response.turnId }),
      })
    return resolved
  }

  subscribe(
    id: string,
    listener: (event: ObservedEngineEvent) => void,
  ): () => void {
    this.#checkAccepting()
    this.#require(id)
    const listeners = this.#listeners.get(id) ?? new Set()
    listeners.add(listener)
    this.#listeners.set(id, listeners)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) this.#listeners.delete(id)
    }
  }

  delete(id: string): Promise<boolean> {
    const pending = this.#deleting.get(id)
    if (pending) return pending
    const task = this.#run(async () => {
      const session = this.#session(id)
      if (!session) return false
      // Register the fence before disposal can notify listeners synchronously.
      await Promise.resolve()
      await this.#engine.releaseBinding?.(session.binding)
      await Promise.allSettled(this.#operationsBySession.get(id) ?? [])
      this.#database.exec("BEGIN IMMEDIATE")
      try {
        this.#database
          .prepare(
            "UPDATE external_creations SET params=NULL WHERE session_id=?",
          )
          .run(id)
        this.#database
          .prepare("DELETE FROM external_requests WHERE session_id=?")
          .run(id)
        this.#database
          .prepare("DELETE FROM external_events WHERE session_id=?")
          .run(id)
        this.#database
          .prepare("DELETE FROM external_sessions WHERE id=?")
          .run(id)
        this.#database.exec("COMMIT")
      } finally {
        if (this.#database.isTransaction) this.#database.exec("ROLLBACK")
      }
      this.#unsubscribe.get(id)?.()
      this.#unsubscribe.delete(id)
      this.#listeners.delete(id)
      this.#removed?.(session.binding)
      this.#changed?.(id, true)
      await this.#discardAssets?.(id)
      return true
    }).finally(() => this.#deleting.delete(id))
    this.#deleting.set(id, task)
    return task
  }

  close(): Promise<void> {
    if (this.#closed) return Promise.resolve()
    this.#closing = true
    this.#closeTask ??= this.#close()
    return this.#closeTask
  }

  async #close(): Promise<void> {
    // Keep the journal writable while shutdown events and in-flight operations
    // settle. The admission fence prevents their awaits from reconnecting.
    // Adapter close must settle active requests before the journal is closed.
    try {
      await this.#engine.close()
    } finally {
      await Promise.allSettled(this.#operations)
      for (const unsubscribe of this.#unsubscribe.values()) unsubscribe()
      this.#listeners.clear()
      this.#closeDatabase()
      this.#closed = true
    }
  }

  async #bind(id: string): Promise<EngineBinding> {
    const session = this.#require(id)
    const existing = this.#bound.get(id)
    if (existing !== undefined) return existing
    const pending = (async () => {
      const binding = await this.#engine.bind({
        ...(session.projectId ? { projectId: session.projectId } : {}),
        ...(session.selectedModel
          ? { selectedModel: session.selectedModel }
          : {}),
        appSessionId: id,
        engineSessionId: session.binding.engineSessionId,
        cwd: session.binding.cwd,
      })
      if (
        binding.engineSessionId !== session.binding.engineSessionId ||
        binding.engineId !== session.binding.engineId ||
        binding.appSessionId !== id ||
        binding.cwd !== session.binding.cwd
      )
        throw new Error(
          "Engine reconnect changed the immutable session binding.",
        )
      try {
        this.#checkAccepting(id)
      } catch (error) {
        // An in-flight reconnect may have completed after delete released the
        // earlier process. Release the newly established connection as well.
        await this.#engine.releaseBinding?.(binding)
        throw error
      }
      this.#listen(binding)
      return binding
    })()
    this.#bound.set(id, pending)
    try {
      return await pending
    } finally {
      this.#bound.delete(id)
    }
  }

  #listen(binding: EngineBinding): void {
    this.#unsubscribe.get(binding.appSessionId)?.()
    this.#unsubscribe.set(
      binding.appSessionId,
      this.#engine.subscribe(binding, (event) => {
        this.#append(binding.appSessionId, event)
      }),
    )
  }

  #append(id: string, event: ObservedEngineEvent["event"]): void {
    this.#database.exec("BEGIN IMMEDIATE")
    let change: EngineSessionChange
    try {
      change = this.#writeEvent(id, event)
      this.#database.exec("COMMIT")
    } finally {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK")
    }
    this.#publish?.(change)
    if (!this.#publish) this.#changed?.(id, change.session ? true : undefined)
    if (change.event)
      for (const listener of this.#listeners.get(id) ?? [])
        listener(change.event)
  }

  #writeEvent(
    id: string,
    event: ObservedEngineEvent["event"],
  ): EngineSessionChange {
    const reportedTitle =
      event.type === "session.update" &&
      event.update.sessionUpdate === "session_info_update"
        ? event.update.title
        : undefined
    const titlePatch =
      typeof reportedTitle === "string" || reportedTitle === null
        ? reportedTitle
        : undefined
    const previousTitle =
      titlePatch === undefined ? undefined : this.#require(id).title
    const receipts: ExternalRequest[] = []
    const head = this.#database
      .prepare(
        "SELECT event_seq FROM external_session_heads WHERE session_id=?",
      )
      .get(id)
    const observed: ObservedEngineEvent = {
      seq: Number(head?.event_seq ?? 0) + 1,
      createdAt: Date.now(),
      event,
    }

    this.#database
      .prepare(
        "INSERT INTO external_events (session_id, seq, data) VALUES (?, ?, ?)",
      )
      .run(id, observed.seq, JSON.stringify(observed))
    if (event.type === "turn.status") {
      const status =
        event.status === "disconnected"
          ? "unknown"
          : ["completed", "failed", "cancelled"].includes(event.status)
            ? "terminal"
            : undefined
      if (status !== undefined) {
        const matching = this.#database
          .prepare(
            "SELECT data FROM external_requests WHERE session_id=? AND json_valid(data) AND json_extract(data,'$.turnId')=?",
          )
          .all(id, event.turnId)
        for (const row of matching) {
          const request = JSON.parse(String(row.data)) as ExternalRequest
          const updated: ExternalRequest = { ...request, status }
          this.#writeRequest(id, updated)
          receipts.push(updated)
        }
      }
    }
    this.#database
      .prepare(
        "UPDATE external_sessions SET data = json_patch(data, ?) WHERE id = ?",
      )
      .run(
        JSON.stringify({
          updatedAt: observed.createdAt,
          engineTitle: titlePatch,
          observingBackground:
            event.type === "turn.background"
              ? true
              : event.type === "observation.ended"
                ? null
                : undefined,
        }),
        id,
      )
    const activityChanged = updateExternalActivity(this.#database, id, event)
    const titleChanged =
      titlePatch !== undefined && this.#require(id).title !== previousTitle
    return recordExternalChange(
      this.#database,
      id,
      observed,
      receipts,
      activityChanged || titleChanged || event.type === "input.submitted"
        ? this.summary(id)
        : undefined,
    )
  }

  #requests(id: string): ExternalRequest[] {
    return this.#database
      .prepare(
        "SELECT data FROM external_requests WHERE session_id = ? ORDER BY rowid",
      )
      .all(id)
      .map((row) => JSON.parse(String(row.data)) as ExternalRequest)
  }

  #presentation(id: string) {
    if (
      !this.#database
        .prepare("SELECT 1 FROM sqlite_schema WHERE name='sidebar_entries'")
        .get()
    )
      return undefined
    return this.#database
      .prepare("SELECT title,archived FROM sidebar_entries WHERE thread_id=?")
      .get(id)
  }

  #saveRequest(id: string, request: ExternalRequest): boolean {
    this.#database.exec("BEGIN IMMEDIATE")
    let change: EngineSessionChange
    try {
      // The pending intent and the sidebar's archive guard serialize on this
      // database. Receipt replays never pass through new admission.
      if (
        request.status === "pending" &&
        this.#presentation(id)?.archived === 1
      )
        return false
      this.#writeRequest(id, request)
      change = recordExternalChange(this.#database, id, undefined, [request])
      this.#database.exec("COMMIT")
    } finally {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK")
    }
    this.#publish?.(change)
    return true
  }

  #writeRequest(id: string, request: ExternalRequest): void {
    this.#database
      .prepare(
        "INSERT INTO external_requests (session_id, request_id, data) VALUES (?, ?, ?) ON CONFLICT(session_id, request_id) DO UPDATE SET data = excluded.data",
      )
      .run(id, request.requestId, JSON.stringify(request))
  }

  #session(id: string): ExternalAppSession | undefined {
    const row = this.#database
      .prepare(
        "SELECT data FROM external_sessions WHERE id = ? AND engine_id = ?",
      )
      .get(id, this.#engine.id)
    return row === undefined ? undefined : storedSession(String(row.data))
  }

  #require(id: string): ExternalAppSession {
    this.#checkOpen()
    const session = this.#session(id)
    if (session === undefined)
      throw new Error(`External app session ${id} was not found.`)
    return session
  }

  async #run<T>(operation: () => Promise<T>, id?: string): Promise<T> {
    this.#checkAccepting(id)
    const task = operation()
    const pending = id
      ? (this.#operationsBySession.get(id) ?? new Set<Promise<unknown>>())
      : undefined
    if (pending && id) {
      pending.add(task)
      this.#operationsBySession.set(id, pending)
    }
    this.#operations.add(task)
    try {
      return await task
    } finally {
      this.#operations.delete(task)
      pending?.delete(task)
      if (id && !pending?.size) this.#operationsBySession.delete(id)
    }
  }

  #checkAccepting(id?: string): void {
    if (id && this.#deleting.has(id))
      throw new EngineSessionStateError("External session is being deleted.")
    if (this.#closing || this.#closed)
      throw new Error("External session service is closed.")
  }

  #checkOpen(): void {
    if (this.#closed) throw new Error("External session service is closed.")
  }
}

function storedSession(data: string): ExternalAppSession {
  const {
    engineTitle,
    observingBackground: _observingBackground,
    ...session
  } = JSON.parse(data) as ExternalAppSession & {
    observingBackground?: true
    engineTitle?: string
  }
  // A locally assigned title takes precedence over the engine's suggested title.
  return session.title === undefined && engineTitle !== undefined
    ? { ...session, title: engineTitle }
    : session
}

export function createExternalSessionService(
  options: ConstructorParameters<typeof ExternalSessionService>[0],
): ExternalSessionService {
  return new ExternalSessionService(options)
}

export function listStoredExternalEngineIds(
  database: DatabaseSync,
): readonly string[] {
  return database
    .prepare(
      "SELECT DISTINCT engine_id FROM external_sessions ORDER BY engine_id",
    )
    .all()
    .map((row) => String(row.engine_id))
}
