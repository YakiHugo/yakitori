import type {
  EventMetadata,
  JsonObject,
  ModelMessage,
  SessionConfigurationSnapshot,
} from "../kernel/events.ts"
import { createYakitoriError, YakitoriErrorCode } from "../kernel/errors.ts"
import {
  createItemId,
  createSessionId,
  createTurnId,
  isGeneratedSessionId,
} from "../kernel/ids.ts"
import { AgentThread } from "./agent-thread.ts"
import type { InheritedTokenAnchor } from "./context-manager.ts"
import type {
  GitInfo,
  ModelContextSettings,
  SideChatOrigin,
  StoredThread,
  ThreadMetadata,
} from "./rollout.ts"
import { Session, type SessionTaskRunner } from "./session.ts"
import { SessionStatus } from "./session-io.ts"
import {
  type CreateThreadMetadata,
  PersistContext,
  type RevertThreadResult,
  type ThreadStore,
  type ThreadStoreForkResult,
  type ThreadStoreListInput,
} from "./thread-store.ts"

export type InitialThreadContext = Readonly<{
  sourceThreadId: string
  messages: readonly ModelMessage[]
  worldStateBaseline?: JsonObject
  previousModel?: ModelContextSettings
  activeContextTokens?: number
  tokenAnchor?: InheritedTokenAnchor
}>

export type CreateThreadInput = Readonly<{
  threadId?: string
  title?: string
  workingDirectory?: string
  gitInfo?: GitInfo
  projectId?: string
  mateId?: string
  mateRevisionId?: string
  parentThreadId?: string
  conversationId?: string
  metadata?: EventMetadata
  initialConfiguration?: SessionConfigurationSnapshot
  initialContext?: InitialThreadContext
}>

export type CreateSideThreadInput = SideChatOrigin &
  Readonly<{
    threadId: string
    mateId?: string
    mateRevisionId?: string
  }>

export type ForkThreadInput = {
  readonly sourceThreadId: string
  readonly beforeTurnId: string
  readonly title?: string
  readonly metadata?: EventMetadata
}

export type ThreadManagerOptions = {
  readonly store: ThreadStore
  readonly createTurnProcessor: (
    stored: StoredThread,
  ) => SessionTaskRunner | Promise<SessionTaskRunner>
  readonly onPersistenceError?: (error: unknown, threadId: string) => void
  readonly onBackgroundError?: (
    error: unknown,
    threadId: string,
    operation: string,
  ) => void
  readonly maxResidentSubagentThreads?: number
}

export class ThreadManager {
  readonly #store: ThreadStore
  readonly #createTurnProcessor: (
    stored: StoredThread,
  ) => SessionTaskRunner | Promise<SessionTaskRunner>
  readonly #onPersistenceError?:
    | ((error: unknown, threadId: string) => void)
    | undefined
  readonly #onBackgroundError?:
    | ((error: unknown, threadId: string, operation: string) => void)
    | undefined
  readonly #threads = new Map<string, AgentThread>()
  readonly #threadStatusSubscriptions = new Map<string, () => void>()
  readonly #runningThreadIds = new Set<string>()
  readonly #runningTurnCountListeners = new Set<(count: number) => void>()
  readonly #threadInstalledListeners = new Set<
    (thread: AgentThread) => Promise<void>
  >()
  readonly #promotingThreads = new Set<string>()
  readonly #sideCreations = new Map<string, Promise<AgentThread>>()
  readonly #loads = new Map<string, Promise<AgentThread | undefined>>()
  readonly #starting = new Set<Promise<unknown>>()
  readonly #closingThreads = new Set<string>()
  readonly #revertingThreads = new Set<string>()
  readonly #lastUsed = new Map<string, number>()
  readonly #maxResidentSubagentThreads: number
  #useSequence = 0
  #residencyMaintenance: Promise<void> = Promise.resolve()
  readonly #discarding = new Set<string>()
  #closing = false
  #shutdownPromise: Promise<void> | undefined

  constructor(options: ThreadManagerOptions) {
    this.#store = options.store
    this.#createTurnProcessor = options.createTurnProcessor
    this.#onPersistenceError = options.onPersistenceError
    this.#onBackgroundError = options.onBackgroundError
    this.#maxResidentSubagentThreads =
      options.maxResidentSubagentThreads ?? Number.POSITIVE_INFINITY
    if (
      this.#maxResidentSubagentThreads !== Number.POSITIVE_INFINITY &&
      (!Number.isSafeInteger(this.#maxResidentSubagentThreads) ||
        this.#maxResidentSubagentThreads <= 0)
    ) {
      throw new Error("maxResidentSubagentThreads must be a positive integer.")
    }
  }

  get runningTurnCount(): number {
    // Status notifications are intentionally delivered in microtasks, so the
    // set below drives change notifications but cannot be the authoritative
    // value read by a signal handler in the same tick as Turn admission.
    return [...this.#threads.values()].filter(
      (thread) => thread.status === SessionStatus.Active,
    ).length
  }

  // Live "is it working" ids for status broadcasts; threads leave the set on
  // turn completion exactly as runningTurnCount transitions notify.
  get runningSessionIds(): readonly string[] {
    return [...this.#runningThreadIds]
  }

  get activeTurns(): readonly { sessionId: string; turnId: string }[] {
    return [...this.#threads.values()].flatMap((thread) => {
      if (thread.status !== SessionStatus.Active) return []
      const turnId = thread.activeTurnId
      return turnId ? [{ sessionId: thread.id, turnId }] : []
    })
  }

  get residentThreadCount(): number {
    return this.#threads.size
  }

  subscribeRunningTurnCount(listener: (count: number) => void): () => void {
    this.#runningTurnCountListeners.add(listener)
    return () => this.#runningTurnCountListeners.delete(listener)
  }

  subscribeThreadInstalled(
    listener: (thread: AgentThread) => Promise<void>,
  ): () => void {
    this.#threadInstalledListeners.add(listener)
    return () => this.#threadInstalledListeners.delete(listener)
  }

  getThread(threadId: string): AgentThread | undefined {
    const thread = this.#threads.get(threadId)
    if (thread === undefined || thread.status === "shutdown") return undefined
    this.#lastUsed.set(threadId, ++this.#useSequence)
    return thread
  }

  createThread(input: CreateThreadInput = {}): Promise<AgentThread> {
    this.#requireOpen()
    return this.#trackStarting(async () => {
      const now = new Date().toISOString()
      const threadId = input.threadId ?? createSessionId()
      const metadata: CreateThreadMetadata = {
        id: threadId,
        conversationId: input.conversationId ?? threadId,
        createdAt: now,
        updatedAt: now,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.workingDirectory === undefined
          ? {}
          : { workingDirectory: input.workingDirectory }),
        ...(input.gitInfo === undefined ? {} : { gitInfo: input.gitInfo }),
        ...(input.projectId === undefined
          ? {}
          : { projectId: input.projectId }),
        ...(input.mateId === undefined ? {} : { mateId: input.mateId }),
        ...(input.mateRevisionId === undefined
          ? {}
          : { mateRevisionId: input.mateRevisionId }),
        ...(input.parentThreadId === undefined
          ? {}
          : { parentThreadId: input.parentThreadId }),
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      }
      let stored = await this.#store.createThread(metadata)
      try {
        if (input.initialConfiguration !== undefined) {
          await this.#store.appendItems(threadId, [
            {
              type: "turn_context",
              context: {
                turnId: createTurnId(),
                configuration: input.initialConfiguration,
                selection: input.initialConfiguration.defaultTarget,
              },
            },
          ])
          await this.#store.persistThread(threadId, PersistContext.TurnStart)
          await this.#store.flushThread(threadId)
          stored =
            (await this.#store.readThread(threadId)) ??
            (() => {
              throw new Error("Thread disappeared while configuring.")
            })()
        }
        if (input.initialContext !== undefined) {
          const initialContext = input.initialContext
          const seedTurnId = createTurnId()
          const createdAt = new Date().toISOString()
          const messages = initialContext.messages.map((message) => ({
            type: "response_item" as const,
            item: {
              id: createItemId(),
              turnId: seedTurnId,
              createdAt,
              item: message,
              submissionMetadata: {
                metadata: {
                  inheritedFromThreadId: initialContext.sourceThreadId,
                },
              },
            },
          }))
          // The child owns new item IDs. Rebind the measured prefix to its
          // last included message before persisting the child's token count.
          const { messageIndex, ...measurement } =
            initialContext.tokenAnchor ?? {}
          const anchor =
            messageIndex === undefined
              ? undefined
              : messages[messageIndex]?.item
          await this.#store.appendItems(threadId, [
            ...(initialContext.previousModel === undefined
              ? []
              : [
                  {
                    type: "model_context" as const,
                    settings: initialContext.previousModel,
                  },
                ]),
            ...messages,
            ...(initialContext.worldStateBaseline === undefined
              ? []
              : [
                  {
                    type: "world_state" as const,
                    turnId: seedTurnId,
                    full: true,
                    state: initialContext.worldStateBaseline,
                  },
                ]),
            ...(initialContext.activeContextTokens === undefined
              ? []
              : [
                  {
                    type: "token_count" as const,
                    turnId: seedTurnId,
                    activeContextTokens: initialContext.activeContextTokens,
                    ...(anchor === undefined
                      ? {}
                      : { ...measurement, historyAnchorItemId: anchor.id }),
                  },
                ]),
          ])
          await this.#store.flushThread(threadId)
          stored =
            (await this.#store.readThread(threadId)) ??
            (() => {
              throw new Error(`Thread ${threadId} disappeared while seeding.`)
            })()
        }
        if (this.#closing) {
          throw new Error("ThreadManager shut down while creating a Thread.")
        }
        return await this.#installStored(stored)
      } catch (error) {
        await this.#store.discardThread(threadId)
        await this.#store.deleteThread(threadId)
        throw error
      }
    })
  }

  resumeThread(threadId: string): Promise<AgentThread | undefined> {
    this.#requireOpen()
    if (this.#promotingThreads.has(threadId))
      return Promise.reject(
        createYakitoriError({
          code: YakitoriErrorCode.InvalidState,
          message: "The conversation is being promoted.",
        }),
      )
    if (this.#revertingThreads.has(threadId))
      return Promise.reject(new Error(`Thread ${threadId} is being reverted.`))
    if (this.#discarding.has(threadId)) {
      return Promise.reject(new Error(`Thread ${threadId} is being discarded.`))
    }
    if (this.#closingThreads.has(threadId)) {
      return Promise.reject(new Error(`Thread ${threadId} is being closed.`))
    }
    const live = this.getThread(threadId)
    if (live !== undefined) return Promise.resolve(live)
    const loading = this.#loads.get(threadId)
    if (loading !== undefined) return loading
    const load = this.#trackStarting(async () => {
      const stored = await this.#store.resumeThread(threadId)
      if (stored === undefined) return undefined
      if (
        this.#closing ||
        this.#discarding.has(threadId) ||
        this.#closingThreads.has(threadId)
      ) {
        await this.#store.discardThread(threadId)
        if (this.#closing) {
          throw new Error("ThreadManager shut down while resuming a Thread.")
        }
        if (this.#closingThreads.has(threadId)) {
          throw new Error(`Thread ${threadId} was closed while resuming.`)
        }
        throw new Error(`Thread ${threadId} was discarded while resuming.`)
      }
      return this.#installStored(stored)
    }).finally(() => {
      if (this.#loads.get(threadId) === load) this.#loads.delete(threadId)
    })
    this.#loads.set(threadId, load)
    return load
  }

  createSideThread(input: CreateSideThreadInput): Promise<AgentThread> {
    this.#requireOpen()
    const { threadId, source, workingDirectory, projectId } = input
    if (!isGeneratedSessionId(threadId))
      throw createYakitoriError({
        code: YakitoriErrorCode.InvalidArgument,
        message: "A generated session ID is required for a side-chat draft.",
      })
    const previous = this.#sideCreations.get(threadId)
    if (previous) return previous.then(() => this.createSideThread(input))
    const operation = this.#trackStarting(async () => {
      const existing = await this.#store.readThreadMetadata(threadId)
      if (existing) {
        const origin = existing.sideChatOrigin
        if (
          !origin ||
          origin.workingDirectory !== workingDirectory ||
          origin.projectId !== projectId ||
          origin.source?.threadId !== source?.threadId ||
          origin.source?.rolloutId !== source?.rolloutId ||
          origin.source?.throughSeq !== source?.throughSeq
        )
          throw createYakitoriError({
            code: YakitoriErrorCode.InvalidState,
            message: "The draft ID already belongs to another conversation.",
          })
        const live = await this.resumeThread(threadId)
        if (!live)
          throw createYakitoriError({
            code: YakitoriErrorCode.NotFound,
            message: "The conversation was deleted.",
          })
        return live
      }
      const parent =
        source && (await this.#store.readThreadMetadata(source.threadId))
      if (source && !parent)
        throw createYakitoriError({
          code: YakitoriErrorCode.NotFound,
          message: "The source conversation no longer exists.",
        })
      const cwd = workingDirectory ?? parent?.workingDirectory
      const project = projectId ?? parent?.projectId
      const mate = input.mateId ?? parent?.mateId
      const revision = input.mateRevisionId ?? parent?.mateRevisionId
      const now = new Date().toISOString()
      const target: CreateThreadMetadata = {
        id: threadId,
        conversationId: threadId,
        createdAt: now,
        updatedAt: now,
        ...(cwd === undefined ? {} : { workingDirectory: cwd }),
        ...(project === undefined ? {} : { projectId: project }),
        ...(mate === undefined ? {} : { mateId: mate }),
        ...(revision === undefined ? {} : { mateRevisionId: revision }),
        ...(parent?.gitInfo === undefined ? {} : { gitInfo: parent.gitInfo }),
        ...(parent && source
          ? {
              placement: "side",
              parentThreadId:
                parent.placement === "side"
                  ? (parent.parentThreadId ?? parent.id)
                  : parent.id,
              inheritedThroughSeq: source.throughSeq,
            }
          : {}),
        sideChatOrigin: {
          ...(source === undefined ? {} : { source }),
          ...(workingDirectory === undefined ? {} : { workingDirectory }),
          ...(projectId === undefined ? {} : { projectId }),
        },
      }
      let stored: StoredThread
      if (source) {
        const prepared = await this.#store.prepareFork({
          sourceThreadId: source.threadId,
          boundary: {
            type: "completed_snapshot",
            rolloutId: source.rolloutId,
            throughSeq: source.throughSeq,
          },
        })
        try {
          stored = (await this.#store.createFork({ prepared, target })).thread
        } finally {
          await this.#store.releasePreparedFork(prepared)
        }
      } else stored = await this.#store.createThread(target)
      try {
        return await this.#installStored(stored)
      } catch (error) {
        await this.#store.discardThread(threadId)
        await this.#store.deleteThread(threadId)
        throw error
      }
    }).finally(() => this.#sideCreations.delete(threadId))
    this.#sideCreations.set(threadId, operation)
    return operation
  }

  async promoteSideThread(threadId: string): Promise<void> {
    this.#requireOpen()
    if (
      this.#closingThreads.has(threadId) ||
      this.#discarding.has(threadId) ||
      this.#revertingThreads.has(threadId)
    )
      throw createYakitoriError({
        code: YakitoriErrorCode.InvalidState,
        message: "The conversation is changing.",
      })
    if (this.#promotingThreads.has(threadId))
      throw createYakitoriError({
        code: YakitoriErrorCode.InvalidState,
        message: "The conversation is being promoted.",
      })
    this.#promotingThreads.add(threadId)
    try {
      await this.#loads.get(threadId)
      const metadata = await this.#store.readThreadMetadata(threadId)
      if (!metadata)
        throw createYakitoriError({
          code: YakitoriErrorCode.NotFound,
          message: "The conversation no longer exists.",
        })
      if (metadata.placement !== "side") {
        if (metadata.sideChatOrigin?.source) return
        throw createYakitoriError({
          code: YakitoriErrorCode.InvalidState,
          message: "Only a side conversation can be promoted.",
        })
      }
      const live = this.#threads.get(threadId)
      if (live) {
        if (!(await live.shutdownIfIdle()))
          throw createYakitoriError({
            code: YakitoriErrorCode.InvalidState,
            message:
              "Wait for the active turn before promoting this conversation.",
          })
        this.#removeInstalledThread(threadId, live)
      }
      await this.#store.promoteSideThread(threadId)
    } finally {
      this.#promotingThreads.delete(threadId)
    }
  }

  forkThread(input: ForkThreadInput): Promise<{
    readonly thread: AgentThread
    readonly result: ThreadStoreForkResult
  }> {
    this.#requireOpen()
    return this.#trackStarting(async () => {
      const source = await this.resumeThread(input.sourceThreadId)
      if (source === undefined) {
        throw new Error(`Thread ${input.sourceThreadId} was not found.`)
      }
      const sourceMetadata = source.snapshot().metadata
      const {
        placement: _placement,
        sideChatOrigin: _sideChatOrigin,
        rolloutId: _rolloutId,
        historyBase: _historyBase,
        previousRolloutId: _previousRolloutId,
        ...forkableMetadata
      } = sourceMetadata
      const now = new Date().toISOString()
      const target: CreateThreadMetadata = {
        ...forkableMetadata,
        id: createSessionId(),
        createdAt: now,
        updatedAt: now,
        parentThreadId: source.id,
        forkedFromTurnId: input.beforeTurnId,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      }
      const result = await source.withForkBarrier(async () => {
        const prepared = await this.#store.prepareFork({
          sourceThreadId: source.id,
          boundary: { type: "before_turn", turnId: input.beforeTurnId },
        })
        try {
          return await this.#store.createFork({ prepared, target })
        } catch (error) {
          await this.#store.releasePreparedFork(prepared)
          throw error
        }
      })
      if (this.#closing) {
        await this.#store.discardThread(target.id)
        await this.#store.deleteThread(target.id)
        throw new Error("ThreadManager shut down while forking a Thread.")
      }
      try {
        return { thread: await this.#installStored(result.thread), result }
      } catch (error) {
        await this.#store.discardThread(target.id).catch(() => undefined)
        await this.#store.deleteThread(target.id)
        throw error
      }
    })
  }

  revertThread(
    input: Readonly<{
      threadId: string
      beforeTurnId: string
      onHistoryReplaced?(result: RevertThreadResult): Promise<void>
    }>,
  ): Promise<{ thread: AgentThread; result: RevertThreadResult }> {
    this.#requireOpen()
    if (this.#promotingThreads.has(input.threadId))
      throw createYakitoriError({
        code: YakitoriErrorCode.InvalidState,
        message: "The conversation is being promoted.",
      })
    if (this.#revertingThreads.has(input.threadId))
      throw new Error(`Thread ${input.threadId} is already being reverted.`)
    this.#revertingThreads.add(input.threadId)
    return this.#trackStarting(async () => {
      try {
        await this.#loads.get(input.threadId)
        const metadata = await this.#store.readThreadMetadata(input.threadId)
        if (metadata === undefined)
          throw new Error(`Thread ${input.threadId} was not found.`)
        if (metadata.placement === "side" && metadata.inheritedThroughSeq) {
          const stored = await this.#store.readThread(input.threadId)
          if (
            stored?.rollout.some(
              ({ threadId, item }) =>
                threadId !== input.threadId &&
                item.type === "turn_started" &&
                item.turnId === input.beforeTurnId,
            )
          )
            throw createYakitoriError({
              code: YakitoriErrorCode.InvalidState,
              message: "Inherited turns are read-only in a side conversation.",
            })
        }
        await this.closeThread(input.threadId)
        const result = await this.#store.revertThread({
          threadId: input.threadId,
          beforeTurnId: input.beforeTurnId,
          expectedRolloutId: metadata.rolloutId,
        })
        try {
          await input.onHistoryReplaced?.(result)
          this.#requireOpen()
          return { thread: await this.#installStored(result.thread), result }
        } catch (error) {
          await this.#store.shutdownThread(input.threadId)
          throw error
        }
      } finally {
        this.#revertingThreads.delete(input.threadId)
      }
    })
  }

  listThreads(input?: ThreadStoreListInput) {
    return this.#store.listThreads(input)
  }

  readStoredThread(threadId: string): Promise<StoredThread | undefined> {
    return this.#store.readThread(threadId)
  }

  readThreadMetadata(threadId: string): Promise<ThreadMetadata | undefined> {
    return this.#store.readThreadMetadata(threadId)
  }

  async discardThread(threadId: string): Promise<void> {
    this.#discarding.add(threadId)
    try {
      await this.#loads.get(threadId)?.catch(() => undefined)
      const live = this.#threads.get(threadId)
      if (live !== undefined) {
        await live.shutdownAndWait()
        this.#removeInstalledThread(threadId, live)
      }
      await this.#store.deleteThread(threadId)
    } finally {
      this.#discarding.delete(threadId)
    }
  }

  async closeThread(threadId: string): Promise<boolean> {
    this.#closingThreads.add(threadId)
    try {
      await this.#loads.get(threadId)?.catch(() => undefined)
      const live = this.#threads.get(threadId)
      if (live === undefined)
        return (await this.#store.readThread(threadId)) !== undefined
      try {
        await live.shutdownAndWait()
      } finally {
        if (live.status === "shutdown")
          this.#removeInstalledThread(threadId, live)
      }
      return true
    } finally {
      this.#closingThreads.delete(threadId)
    }
  }

  beginShutdown(): void {
    this.#closing = true
  }

  shutdown(): Promise<void> {
    if (this.#shutdownPromise !== undefined) return this.#shutdownPromise
    this.beginShutdown()
    this.#shutdownPromise = this.#finishShutdown()
    return this.#shutdownPromise
  }

  async #finishShutdown(): Promise<void> {
    while (this.#starting.size > 0) {
      await Promise.allSettled([...this.#starting])
    }
    await this.#residencyMaintenance
    const threads = [...this.#threads.values()]
    await Promise.all(threads.map((thread) => thread.shutdownAndWait()))
    for (const thread of threads) this.#removeInstalledThread(thread.id, thread)
  }

  async #installStored(stored: StoredThread): Promise<AgentThread> {
    this.#requireOpen()
    const threadId = stored.metadata.id
    if (this.#discarding.has(threadId)) {
      throw new Error(`Thread ${threadId} is being discarded.`)
    }
    if (this.#closingThreads.has(threadId)) {
      throw new Error(`Thread ${threadId} is being closed.`)
    }
    const existing = this.getThread(threadId)
    if (existing !== undefined) return existing
    let processor: SessionTaskRunner
    try {
      processor = await this.#createTurnProcessor(stored)
    } catch (error) {
      try {
        await this.#store.discardThread(threadId)
      } catch (discardError) {
        this.#reportBackgroundError(
          discardError,
          threadId,
          "discard-failed-installation",
        )
      }
      throw error
    }
    if (
      this.#closing ||
      this.#discarding.has(threadId) ||
      this.#closingThreads.has(threadId)
    ) {
      await Promise.allSettled([
        processor.dispose?.(),
        this.#store.discardThread(threadId),
      ])
      this.#requireOpen()
      throw new Error(`Thread ${threadId} cannot be installed.`)
    }
    let thread: AgentThread
    try {
      const session = new Session({
        stored,
        store: this.#store,
        processor,
        ...(this.#onPersistenceError === undefined
          ? {}
          : {
              onPersistenceError: (error) =>
                this.#onPersistenceError?.(error, threadId),
            }),
      })
      thread = new AgentThread({
        id: session.id,
        endpoints: session.endpoints,
        local: session,
      })
    } catch (error) {
      const cleanup = await Promise.allSettled([
        processor.dispose?.(),
        this.#store.discardThread(threadId),
      ])
      const [disposed, discarded] = cleanup
      if (disposed?.status === "rejected") {
        this.#reportBackgroundError(
          disposed.reason,
          threadId,
          "dispose-failed-installation",
        )
      }
      if (discarded?.status === "rejected") {
        this.#reportBackgroundError(
          discarded.reason,
          threadId,
          "discard-failed-installation",
        )
      }
      throw error
    }
    try {
      // Host event consumers must attach before callers can admit work to a
      // created or resumed actor. Reading stored threads never installs one.
      for (const listener of this.#threadInstalledListeners) {
        await listener(thread)
      }
    } catch (error) {
      await thread.shutdownAndWait()
      throw error
    }
    this.#threads.set(threadId, thread)
    this.#lastUsed.set(threadId, ++this.#useSequence)
    this.#threadStatusSubscriptions.set(
      threadId,
      thread.subscribeStatus((status) => {
        if (this.#threads.get(threadId) !== thread) return
        this.#updateRunningThread(threadId, status === SessionStatus.Active)
        if (status === SessionStatus.Idle && isTerminalAgentThread(thread)) {
          this.#scheduleSubagentEviction(thread)
        }
      }),
    )
    this.#updateRunningThread(threadId, thread.status === SessionStatus.Active)
    void thread.termination.then(
      () => this.#removeInstalledThread(threadId, thread),
      (error: unknown) => {
        this.#removeInstalledThread(threadId, thread)
        this.#reportBackgroundError(error, threadId, "session-termination")
      },
    )
    this.#scheduleSubagentEviction(thread, threadId)
    return thread
  }

  #scheduleSubagentEviction(
    thread: AgentThread,
    protectedThreadId?: string,
  ): void {
    if (this.#closing) return
    const rootThreadId = subagentRootThreadId(thread)
    if (rootThreadId === undefined) return
    const maintenance = this.#residencyMaintenance.then(() =>
      this.#evictIdleSubagents(rootThreadId, protectedThreadId),
    )
    this.#residencyMaintenance = maintenance.catch((error) => {
      this.#reportBackgroundError(error, thread.id, "evict-idle-subagent")
    })
  }

  async #evictIdleSubagents(
    rootThreadId: string,
    protectedThreadId: string | undefined,
  ): Promise<void> {
    const attempted = new Set<AgentThread>()
    for (;;) {
      const subagents = [...this.#threads.values()].filter(
        (thread) => subagentRootThreadId(thread) === rootThreadId,
      )
      if (subagents.length <= this.#maxResidentSubagentThreads) return
      const candidate = subagents
        .filter(
          (thread) =>
            thread.id !== protectedThreadId &&
            !attempted.has(thread) &&
            !this.#closingThreads.has(thread.id) &&
            thread.status === SessionStatus.Idle &&
            isTerminalAgentThread(thread),
        )
        .sort(
          (left, right) =>
            (this.#lastUsed.get(left.id) ?? 0) -
            (this.#lastUsed.get(right.id) ?? 0),
        )[0]
      if (candidate === undefined) return
      attempted.add(candidate)
      this.#closingThreads.add(candidate.id)
      try {
        if (await candidate.shutdownIfIdle())
          this.#removeInstalledThread(candidate.id, candidate)
      } catch (error) {
        this.#reportBackgroundError(error, candidate.id, "evict-idle-subagent")
      } finally {
        this.#closingThreads.delete(candidate.id)
      }
    }
  }

  #removeInstalledThread(threadId: string, thread: AgentThread): void {
    if (this.#threads.get(threadId) !== thread) return
    this.#threads.delete(threadId)
    this.#lastUsed.delete(threadId)
    this.#threadStatusSubscriptions.get(threadId)?.()
    this.#threadStatusSubscriptions.delete(threadId)
    this.#updateRunningThread(threadId, false)
  }

  #updateRunningThread(threadId: string, running: boolean): void {
    const changed = running
      ? !this.#runningThreadIds.has(threadId)
      : this.#runningThreadIds.has(threadId)
    if (!changed) return
    if (running) this.#runningThreadIds.add(threadId)
    else this.#runningThreadIds.delete(threadId)
    const count = this.runningTurnCount
    for (const listener of this.#runningTurnCountListeners) {
      try {
        listener(count)
      } catch (error) {
        this.#reportBackgroundError(
          error,
          threadId,
          "running-turn-count-listener",
        )
      }
    }
  }

  #reportBackgroundError(
    error: unknown,
    threadId: string,
    operation: string,
  ): void {
    try {
      this.#onBackgroundError?.(error, threadId, operation)
    } catch {
      // Observability callbacks cannot break ThreadManager lifecycle.
    }
  }

  #trackStarting<T>(operation: () => Promise<T>): Promise<T> {
    const result = operation()
    this.#starting.add(result)
    void result.then(
      () => this.#starting.delete(result),
      () => this.#starting.delete(result),
    )
    return result
  }

  #requireOpen(): void {
    if (this.#closing) throw new Error("ThreadManager is shut down.")
  }
}

function subagentRootThreadId(thread: AgentThread): string | undefined {
  const agent = thread.snapshot().metadata.metadata?.agent
  if (
    !isRecord(agent) ||
    agent.kind !== "subagent" ||
    typeof agent.rootThreadId !== "string"
  ) {
    return undefined
  }
  return agent.rootThreadId
}

function isTerminalAgentThread(thread: AgentThread): boolean {
  return (
    thread.agentStatus === "interrupted" ||
    typeof thread.agentStatus === "object"
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
