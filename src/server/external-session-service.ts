import type { EngineInheritedContext } from "../protocol/engine.ts"
import { sidePromptPrefix } from "../shared/acp-side-chat.ts"
import { externalSideContext } from "./external-side-context.ts"
import { ExternalSessionCreation } from "./external-session-creation.ts"
import {
  type ExternalAppSession,
  type ExternalSessionRead,
  type ObservedEngineEvent,
  ExternalSessionJournal,
  externalSessionSummary,
  initializeExternalSessionTables,
} from "./external-session-journal.ts"
import type { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import type { PreparedAttachments } from "../core/rollout-assets.ts"
import { connectStateStore } from "../kernel/sqlite.ts"
import type { UserAttachment } from "../protocol/asset-types.ts"
import { EngineSessionStateError } from "./engines/engine.ts"
import type {
  EngineAdapter,
  EngineBinding,
  EngineInput,
  EnginePermissionResponse,
  EngineSendResult,
} from "./engines/engine.ts"

type PrepareEngineAttachments = (
  sessionId: string,
  requestId: string,
  attachments: readonly UserAttachment[],
) => Promise<PreparedAttachments>

type ExternalSessionOptions = {
  engine: EngineAdapter
  database: DatabaseSync | string
  changed?: (sessionId: string, listChanged?: true) => void
  prepareAttachments?: PrepareEngineAttachments
  discardAssets?: (sessionId: string) => Promise<void>
  completed?: (event: {
    sessionId: string
    turnId: string
    engineId: string
    parentSessionId: string
    title?: string
  }) => void
}

// This is an app display/index store for external engines, never their context
// database. Native Yakitori sessions continue to use their canonical rollout.
export class ExternalSessionService {
  readonly #changed: ExternalSessionOptions["changed"]
  readonly #creations: ExternalSessionCreation
  readonly #deleting = new Set<string>()
  readonly #pending = new Map<string, Set<Promise<unknown>>>()
  readonly #completed: ExternalSessionOptions["completed"]
  readonly #discardAssets: ExternalSessionOptions["discardAssets"]
  readonly #engine: EngineAdapter
  readonly #closeDatabase: () => void
  readonly #journal: ExternalSessionJournal
  readonly #prepareAttachments: PrepareEngineAttachments | undefined
  readonly #bound = new Map<string, Promise<EngineBinding>>()
  readonly #unsubscribe = new Map<string, () => void>()
  readonly #listeners = new Map<
    string,
    Set<(event: ObservedEngineEvent) => void>
  >()
  readonly #sending = new Map<string, Promise<EngineSendResult>>()
  readonly #operations = new Set<Promise<unknown>>()
  #closing = false
  #closed = false
  #closeTask: Promise<void> | undefined

  constructor(options: ExternalSessionOptions) {
    this.#completed = options.completed
    this.#discardAssets = options.discardAssets
    this.#changed = options.changed
    this.#engine = options.engine
    this.#prepareAttachments = options.prepareAttachments
    const { database, close } = connectStateStore(
      options.database,
      initializeExternalSessionTables,
    )
    this.#journal = new ExternalSessionJournal(database, options.engine.id)
    this.#creations = new ExternalSessionCreation(database, options.engine.id)
    this.#closeDatabase = close
    try {
      // A process restart is not evidence that the external engine stopped. Keep
      // unfinished submissions explicitly unknown rather than automatically retry.
      for (const session of this.list()) {
        for (const request of this.#journal.requests(session.id)) {
          if (request.status !== "pending" && request.status !== "accepted")
            continue
          this.#journal.saveRequest(session.id, {
            ...request,
            status: "unknown",
          })
          if (request.turnId !== undefined)
            this.#append(session.id, {
              type: "turn.status",
              turnId: request.turnId,
              status: "disconnected",
              message: "Application restarted before observing completion.",
            })
        }
      }
    } catch (error) {
      this.#closeDatabase()
      throw error
    }
  }

  create(input: {
    cwd: string
    title?: string
    projectId?: string
    requestId?: string
  }): Promise<ExternalAppSession> {
    return this.#run(() =>
      this.#creations.create(
        "",
        input.requestId,
        JSON.stringify([input.cwd, input.projectId, input.title]),
        (id) => this.#journal.session(id, true),
        (id, recordIntent) => this.#create(id, input, recordIntent),
      ),
    )
  }

  createSideChat(
    parentSessionId: string,
    requestId: string,
    throughSeq?: number,
  ): Promise<ExternalAppSession> {
    return this.#run(() => {
      const parent = this.#require(parentSessionId)
      if (parent.placement === "side")
        throw new EngineSessionStateError(
          "A side chat requires a main parent session.",
        )
      return this.#creations.create(
        parentSessionId,
        requestId,
        JSON.stringify(throughSeq ?? null),
        (id) => this.#journal.session(id, true),
        (id, recordIntent) => {
          const snapshot = this.read(parentSessionId)
          if (!snapshot) throw new Error("External parent session disappeared.")
          if (
            throughSeq !== undefined &&
            throughSeq > (snapshot.events.at(-1)?.seq ?? 0)
          )
            throw new EngineSessionStateError(
              "Invalid external parent history boundary.",
            )
          const inheritedContext = externalSideContext(
            { ...snapshot, session: externalSessionSummary(parent) },
            throughSeq,
          )
          return this.#create(
            id,
            {
              cwd: parent.binding.cwd,
              ...(parent.projectId ? { projectId: parent.projectId } : {}),
              inheritedContext,
              parentSessionId,
            },
            recordIntent,
          )
        },
      )
    }, parentSessionId)
  }

  async #create(
    id: string,
    input: {
      cwd: string
      title?: string
      projectId?: string
      inheritedContext?: EngineInheritedContext
      parentSessionId?: string
    },
    recordIntent: () => void,
  ): Promise<ExternalAppSession> {
    await this.#engine.connect()
    this.#checkAccepting()
    recordIntent()
    const binding = await this.#engine.bind({
      appSessionId: id,
      cwd: input.cwd,
    })
    if (
      binding.engineId !== this.#engine.id ||
      binding.appSessionId !== id ||
      binding.cwd !== input.cwd
    )
      throw new Error("Engine returned an invalid session binding.")
    this.#checkAccepting()
    const now = Date.now()
    const session: ExternalAppSession = {
      id,
      binding,
      createdAt: now,
      ...(input.parentSessionId !== undefined && input.inheritedContext
        ? {
            placement: "side",
            parentSessionId: input.parentSessionId,
            inheritedContext: input.inheritedContext,
            sideActivity: {
              id,
              rolloutId: id,
              updatedAt: new Date(now).toISOString(),
              running: false,
            },
          }
        : {}),
      updatedAt: now,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    }
    this.#journal.insert(session)
    this.#listen(binding)
    this.#changed?.(id, true)
    if (session.parentSessionId) this.#changed?.(session.parentSessionId, true)
    return session
  }

  list(parentSessionId?: string): ExternalAppSession[] {
    this.#checkOpen()
    return this.#journal.list(parentSessionId)
  }

  read(id: string): ExternalSessionRead | undefined {
    this.#checkOpen()
    return this.#journal.read(id)
  }

  hasSession(id: string): boolean {
    this.#checkOpen()
    return this.#journal.session(id) !== undefined
  }

  send(id: string, input: EngineInput): Promise<EngineSendResult> {
    return this.#run(() => this.#admit(id, input), id)
  }

  async #admit(id: string, input: EngineInput): Promise<EngineSendResult> {
    const session = this.#require(id)
    const requests = this.#journal.requests(id)
    const existing = requests.find(
      (request) => request.requestId === input.requestId,
    )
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
    if (
      session.placement === "side" &&
      requests.some((request) => request.status === "pending")
    )
      return {
        status: "rejected",
        reason: "External agent already has an active prompt",
      }
    // Persist the intent before crossing the process boundary. Any exception
    // after this fence leaves an unknown outcome which cannot be blindly sent.
    this.#journal.saveRequest(id, {
      requestId: input.requestId,
      input,
      status: "pending",
    })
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
    try {
      const binding = await this.#bind(id)
      this.#checkAccepting()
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
          this.#journal.saveRequest(id, {
            requestId: input.requestId,
            input,
            status: "rejected",
            reason,
          })
          return { status: "rejected", reason }
        }
        content = { ...content, attachments: prepared.attachments }
      }
      let promptPrefix: string | undefined
      let wireContent = content
      const session = this.#require(id)
      if (session.placement === "side") {
        const first = !this.#journal
          .requests(id)
          .some(
            (request) =>
              request.requestId !== input.requestId &&
              request.status !== "rejected",
          )
        const references = this.#engine.capabilities.prompt?.embeddedContext
          ? []
          : (content?.references ?? [])
        promptPrefix = sidePromptPrefix(
          input.requestId,
          first ? this.#journal.inheritedContext(id) : undefined,
          references,
        )
        if (references.length && content) {
          const { references: _references, ...authored } = content
          wireContent = authored
        }
      }
      const result = await this.#engine.send(binding, {
        ...input,
        ...(wireContent === undefined ? {} : { content: wireContent }),
        ...(promptPrefix ? { sidePromptPrefix: promptPrefix } : {}),
      })
      if (result.status === "rejected") {
        await prepared?.rollback()
        this.#journal.saveRequest(id, {
          requestId: input.requestId,
          input,
          status: "rejected",
          reason: result.reason,
        })
        return result
      }
      const observed = this.read(id)
        ?.events.slice()
        .reverse()
        .find(
          ({ event }) =>
            event.type === "turn.status" && event.turnId === result.turnId,
        )?.event
      const status =
        observed?.type === "turn.status" && observed.status === "disconnected"
          ? "unknown"
          : observed?.type === "turn.status" &&
              ["completed", "failed", "cancelled"].includes(observed.status)
            ? "terminal"
            : "accepted"
      this.#journal.saveRequest(id, {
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
      this.#journal.saveRequest(id, {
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
      this.#checkAccepting()
      return this.#engine.cancel(binding, turnId, reason)
    }, id)
  }

  configure(id: string, configId: string, value: string): Promise<boolean> {
    return this.#run(async () => {
      const binding = await this.#bind(id)
      this.#checkAccepting()
      return (await this.#engine.configure?.(binding, configId, value)) ?? false
    }, id)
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
    this.#checkAccepting()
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

  promote(id: string): ExternalAppSession {
    this.#checkAccepting()
    this.#checkMutation(id)
    const {
      placement,
      parentSessionId,
      sideActivity: _activity,
      ...session
    } = this.#require(id)
    if (placement !== "side" || !parentSessionId)
      throw new EngineSessionStateError("Session is not an attached side chat.")
    // Keep the frozen context so loading a promoted session can identify and
    // remove the engine's copy of the injected first prompt from its display.
    this.#journal.saveCatalog(session)
    this.#changed?.(id, true)
    this.#changed?.(parentSessionId, true)
    return session
  }

  delete(id: string): Promise<boolean> {
    return this.#run(async () => {
      const owner = this.#journal.session(id)
      if (!owner) return false
      this.#checkMutation(id)
      this.#deleting.add(id)
      try {
        // New sends, promotions and forks are fenced by the parent throughout.
        // A create already past session/new may still publish a child.
        await Promise.allSettled(this.#pending.get(id) ?? [])
        const targets = [...this.list(id), owner]
        for (const target of targets) {
          if (target.id !== id && this.#deleting.has(target.id))
            throw new EngineSessionStateError(
              "Side chat deletion is already in progress.",
            )
        }
        await Promise.all(
          targets.map((target) =>
            Promise.allSettled(this.#pending.get(target.id) ?? []),
          ),
        )
        const stopped = await Promise.allSettled(
          targets.map((target) => this.#stopForDeletion(target)),
        )
        for (const result of stopped)
          if (result.status === "rejected") throw result.reason
        this.#journal.deleteSessions(targets)
        for (const target of targets) {
          this.#unsubscribe.get(target.id)?.()
          this.#unsubscribe.delete(target.id)
          this.#listeners.delete(target.id)
          this.#engine.releaseBinding?.(target.binding)
          this.#changed?.(target.id, true)
        }
        if (owner.parentSessionId) this.#changed?.(owner.parentSessionId, true)
        await Promise.all(
          targets.map((target) => this.#discardAssets?.(target.id)),
        )
        return true
      } finally {
        this.#deleting.delete(id)
      }
    })
  }

  async #stopForDeletion(session: ExternalAppSession): Promise<void> {
    // A stalled peer must not keep the catalog mutation fence indefinitely.
    const waitForStopMs = 30_000
    const requests = this.#journal.requests(session.id)
    if (
      requests.some(
        (request) =>
          request.status === "unknown" || request.status === "pending",
      )
    ) {
      if (await this.#engine.tryCloseSession?.(session.binding, waitForStopMs))
        return
      throw new EngineSessionStateError(
        "Cannot confirm the external engine stopped. The engine must support session/close to delete this uncertain session.",
      )
    }
    for (const request of requests) {
      if (request.status !== "accepted" || !request.turnId) continue
      const terminal = Promise.withResolvers<string>()
      const unsubscribe = this.subscribe(session.id, ({ event }) => {
        if (
          event.type === "turn.status" &&
          event.turnId === request.turnId &&
          event.status !== "running" &&
          event.status !== "accepted"
        )
          terminal.resolve(event.status)
      })
      const timer = setTimeout(() => terminal.resolve("timeout"), waitForStopMs)
      try {
        const result = await this.#engine.cancel(
          session.binding,
          request.turnId,
        )
        if (
          result.status === "not_running" &&
          this.#journal
            .requests(session.id)
            .find((entry) => entry.requestId === request.requestId)?.status !==
            "terminal"
        )
          throw new EngineSessionStateError(
            "External engine did not confirm that the active turn stopped.",
          )
        if (result.status === "requested") {
          const outcome = await terminal.promise
          if (outcome === "disconnected" || outcome === "timeout")
            throw new EngineSessionStateError(
              "External engine did not confirm cancellation. Its observed history has been retained.",
            )
        }
      } finally {
        clearTimeout(timer)
        unsubscribe()
      }
    }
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
      await this.#engine.connect()
      this.#checkAccepting()
      const binding = await this.#engine.bind({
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
      this.#checkAccepting()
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
    const session = this.#require(id)
    const { observed, title, sideActivityChanged } = this.#journal.append(
      session,
      event,
    )
    const completed =
      event.type === "turn.status" && event.status === "completed"
    this.#changed?.(
      id,
      completed && !session.parentSessionId ? true : undefined,
    )
    if (session.parentSessionId && sideActivityChanged)
      this.#changed?.(session.parentSessionId, true)
    if (session.parentSessionId && completed)
      this.#completed?.({
        sessionId: id,
        turnId: event.turnId,
        engineId: this.#engine.id,
        parentSessionId: session.parentSessionId,
        ...(title ? { title } : {}),
      })
    for (const listener of this.#listeners.get(id) ?? []) listener(observed)
  }

  #require(id: string): ExternalAppSession {
    this.#checkOpen()
    const session = this.#journal.session(id)
    if (session === undefined)
      throw new Error(`External app session ${id} was not found.`)
    return session
  }

  async #run<T>(operation: () => Promise<T>, sessionId?: string): Promise<T> {
    this.#checkAccepting()
    if (sessionId) this.#checkMutation(sessionId)
    const task = operation()
    this.#operations.add(task)
    const pending = sessionId
      ? (this.#pending.get(sessionId) ?? new Set<Promise<unknown>>())
      : undefined
    if (pending && sessionId) {
      pending.add(task)
      this.#pending.set(sessionId, pending)
    }
    try {
      return await task
    } finally {
      this.#operations.delete(task)
      if (pending && sessionId) {
        pending.delete(task)
        if (!pending.size) this.#pending.delete(sessionId)
      }
    }
  }

  #checkMutation(id: string): void {
    if (
      this.#deleting.has(id) ||
      this.#deleting.has(this.#journal.session(id)?.parentSessionId ?? "")
    )
      throw new EngineSessionStateError("External session is being deleted.")
  }

  #checkAccepting(): void {
    if (this.#closing || this.#closed)
      throw new Error("External session service is closed.")
  }

  #checkOpen(): void {
    if (this.#closed) throw new Error("External session service is closed.")
  }
}

export function createExternalSessionService(
  options: ExternalSessionOptions,
): ExternalSessionService {
  return new ExternalSessionService(options)
}
