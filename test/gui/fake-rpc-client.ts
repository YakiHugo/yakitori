import type {
  EngineSessionChange,
  EngineSessionSummary,
} from "../../src/protocol/engine.ts"
import type { SessionSidebar } from "../../src/protocol/sidebar.ts"
import type {
  SessionStream,
  SessionStreamHandlers,
} from "../../src/gui/lib/rpc-client.ts"
import { ApiRequestError } from "../../src/gui/lib/rpc-client.ts"
import type { SessionStreamSnapshot } from "../../src/gui/lib/session-turn-history.ts"
import type { AppSessionEventEnvelope } from "../../src/protocol/events.ts"
import type { LiveSessionEvent } from "../../src/runtime/live-events.ts"
import type {
  GoalChangedNotification,
  McpStatusChangedNotification,
  ProjectChangedNotification,
  SessionAttentionNotification,
  SessionCompletedNotification,
  SessionPermissionRequestResult,
  SidebarChangedNotification,
} from "../../src/protocol/rpc-methods.ts"

// Test double for the GUI's RPC channel: subscriptions are driven explicitly
// (emit* mirrors the server's notifications), requests route through a
// per-test responder, and permission answers are recorded.

export class FakeSessionStream implements SessionStream {
  closed = false
  snapshot: SessionStreamSnapshot | undefined

  constructor(
    readonly sessionId: string,
    public after: number,
    private readonly handlers: SessionStreamHandlers,
  ) {}

  close(): void {
    this.closed = true
  }

  emitSnapshot(
    response: Omit<SessionStreamSnapshot, "completedTurns"> & {
      events?: readonly AppSessionEventEnvelope[]
      activityTurnIds?: readonly string[]
    },
  ): void {
    const { activityTurnIds, events, ...snapshot } = response
    const fixtureTurn = {
      completionSeq: snapshot.session.seq,
      completedAt: snapshot.session.updatedAt,
      outcome: "completed" as const,
    }
    this.snapshot = {
      ...snapshot,
      completedTurns: [
        ...(activityTurnIds ?? []).map((turnId) => ({
          ...fixtureTurn,
          turnId,
          events: [],
          activityCount: 1,
        })),
        ...(events === undefined
          ? []
          : [
              {
                ...fixtureTurn,
                turnId: "turn_fixture",
                events,
                activityCount: 0,
              },
            ]),
      ],
    }
    this.handlers.onSnapshot(this.snapshot)
  }

  emitEvent(event: AppSessionEventEnvelope): void {
    this.handlers.onEvent(event)
  }

  emitTransient(event: LiveSessionEvent): void {
    this.handlers.onTransient(event)
  }

  emitReady(): void {
    this.handlers.onReady()
  }

  emitHistoryReset(): void {
    this.after = 0
    this.handlers.onHistoryReset?.()
  }

  disconnect(error: unknown): void {
    this.handlers.onDisconnected?.(error)
  }

  failSubscription(error: unknown): void {
    this.handlers.onError?.(error)
  }
}

type FakeRequest = {
  readonly method: string
  readonly params: unknown
}

export class FakeRpcClient {
  readonly goalChangeListeners = new Set<
    (notification: GoalChangedNotification | undefined) => void
  >()
  subscribeToGoalChanges(
    listener: (notification: GoalChangedNotification | undefined) => void,
  ): () => void {
    this.goalChangeListeners.add(listener)
    return () => {
      this.goalChangeListeners.delete(listener)
    }
  }
  emitGoalChanged(notification: GoalChangedNotification | undefined): void {
    for (const listener of this.goalChangeListeners) listener(notification)
  }
  readonly completionListeners = new Set<
    (notification: SessionCompletedNotification) => void
  >()
  subscribeToCompletions(
    listener: (notification: SessionCompletedNotification) => void,
  ): () => void {
    this.completionListeners.add(listener)
    return () => {
      this.completionListeners.delete(listener)
    }
  }
  emitCompletion(notification: SessionCompletedNotification): void {
    for (const listener of this.completionListeners) listener(notification)
  }
  readonly attentionListeners = new Set<
    (notification: SessionAttentionNotification | undefined) => void
  >()
  subscribeToAttention(
    listener: (notification: SessionAttentionNotification | undefined) => void,
  ): () => void {
    this.attentionListeners.add(listener)
    return () => this.attentionListeners.delete(listener)
  }
  emitAttention(notification: SessionAttentionNotification | undefined): void {
    for (const listener of this.attentionListeners) listener(notification)
  }
  readonly engineEventListeners = new Set<
    (change: EngineSessionChange) => void
  >()
  subscribeToEngineEvents(listener: (change: EngineSessionChange) => void) {
    this.engineEventListeners.add(listener)
    return () => this.engineEventListeners.delete(listener)
  }
  emitEngineEvent(change: EngineSessionChange) {
    for (const listener of this.engineEventListeners) listener(change)
  }
  readonly engineSummaryListeners = new Set<
    (session: EngineSessionSummary) => void
  >()
  subscribeToEngineSummaries(
    listener: (session: EngineSessionSummary) => void,
  ) {
    this.engineSummaryListeners.add(listener)
    return () => this.engineSummaryListeners.delete(listener)
  }
  emitEngineSummary(summary: EngineSessionSummary) {
    for (const listener of this.engineSummaryListeners) listener(summary)
  }
  sidebarResponse: SessionSidebar = { sections: [], entries: {} }
  readonly mateChangeListeners = new Set<() => void>()
  subscribeToMateChanges(listener: () => void) {
    this.mateChangeListeners.add(listener)
    return () => this.mateChangeListeners.delete(listener)
  }
  readonly sidebarChangeListeners = new Set<
    (notification: SidebarChangedNotification) => void
  >()
  subscribeToSidebarChanges(
    listener: (notification: SidebarChangedNotification) => void,
  ) {
    this.sidebarChangeListeners.add(listener)
    return () => {
      this.sidebarChangeListeners.delete(listener)
    }
  }
  emitSidebarChanged(notification: SidebarChangedNotification): void {
    for (const listener of this.sidebarChangeListeners) listener(notification)
  }
  readonly streams: FakeSessionStream[] = []
  readonly requests: FakeRequest[] = []
  readonly answeredPermissions: {
    readonly permissionRequestId: string
    readonly result: SessionPermissionRequestResult
  }[] = []
  readonly projectChangeListeners: ((
    notification: ProjectChangedNotification,
  ) => void)[] = []

  // Per-test responder; the default mirrors a route that does not exist.
  respond: (method: string, params: unknown) => unknown = defaultResponder
  answerError: Error | undefined

  async request(method: string, params: unknown): Promise<unknown> {
    if (method === "sidebar/read") return this.sidebarResponse
    this.requests.push({ method, params })
    try {
      return await this.respond(method, params)
    } catch (error) {
      if (
        method === "session/input/status" &&
        error instanceof ApiRequestError &&
        error.code === "not_found"
      ) {
        const { sessionId } = params as { sessionId: string }
        const snapshot = this.streams.findLast(
          (stream) => stream.sessionId === sessionId && stream.snapshot,
        )?.snapshot
        if (snapshot)
          return {
            rolloutId: snapshot.session.rolloutId,
            seq: snapshot.session.seq,
            events: [],
          }
      }
      if (
        method === "session/queue/list" &&
        error instanceof ApiRequestError &&
        error.code === "not_found"
      )
        return { items: [] }
      throw error
    }
  }

  openSessionStream(
    sessionId: string,
    after: number,
    handlers: SessionStreamHandlers,
  ): FakeSessionStream {
    const stream = new FakeSessionStream(sessionId, after, handlers)
    this.streams.push(stream)
    return stream
  }

  answerPermission(
    permissionRequestId: string,
    result: SessionPermissionRequestResult,
  ): void {
    if (this.answerError !== undefined) throw this.answerError
    this.answeredPermissions.push({ permissionRequestId, result })
  }

  subscribeToProjectChanges(
    listener: (notification: ProjectChangedNotification) => void,
  ): () => void {
    this.projectChangeListeners.push(listener)
    return () => {
      const index = this.projectChangeListeners.indexOf(listener)
      if (index >= 0) this.projectChangeListeners.splice(index, 1)
    }
  }

  readonly providerChangeListeners = new Set<() => void>()
  subscribeToProviderChanges(listener: () => void): () => void {
    this.providerChangeListeners.add(listener)
    return () => {
      this.providerChangeListeners.delete(listener)
    }
  }
  emitProviderChanged(): void {
    for (const listener of this.providerChangeListeners) listener()
  }

  readonly mcpStatusChangedListeners = new Set<
    (notification: McpStatusChangedNotification) => void
  >()
  subscribeToMcpStatusChanges(
    listener: (notification: McpStatusChangedNotification) => void,
  ): () => void {
    this.mcpStatusChangedListeners.add(listener)
    return () => {
      this.mcpStatusChangedListeners.delete(listener)
    }
  }

  emitProjectChanged(notification: ProjectChangedNotification): void {
    for (const listener of [...this.projectChangeListeners]) {
      listener(notification)
    }
  }

  readonly sessionActivityListeners = new Set<
    (activeSessionIds: readonly string[] | undefined) => void
  >()
  subscribeToSessionActivity(
    listener: (activeSessionIds: readonly string[] | undefined) => void,
  ): () => void {
    this.sessionActivityListeners.add(listener)
    return () => {
      this.sessionActivityListeners.delete(listener)
    }
  }

  emitSessionActivity(activeSessionIds: readonly string[] | undefined): void {
    for (const listener of [...this.sessionActivityListeners]) {
      listener(activeSessionIds)
    }
  }

  readonly queueChangeListeners = new Set<(sessionId: string) => void>()
  subscribeToQueueChanges(listener: (sessionId: string) => void): () => void {
    this.queueChangeListeners.add(listener)
    return () => this.queueChangeListeners.delete(listener)
  }
  emitQueueChanged(sessionId: string): void {
    for (const listener of this.queueChangeListeners) listener(sessionId)
  }

  subscribeToElicitationChanges(
    _listener: (sessionId: string | undefined) => void,
  ): () => void {
    return () => {}
  }

  readonly sessionHistoryListeners = new Set<
    (sessionId: string | undefined) => void
  >()
  subscribeToSessionHistoryChanges(
    listener: (sessionId: string | undefined) => void,
  ): () => void {
    this.sessionHistoryListeners.add(listener)
    return () => this.sessionHistoryListeners.delete(listener)
  }
  emitHistoryReset(sessionId?: string): void {
    const streams = this.streams.filter(
      (stream) =>
        (sessionId === undefined || stream.sessionId === sessionId) &&
        !stream.closed,
    )
    for (const listener of this.sessionHistoryListeners) listener(sessionId)
    for (const stream of streams) if (!stream.closed) stream.emitHistoryReset()
  }

  close(): void {}

  requestsFor(method: string): FakeRequest[] {
    return this.requests.filter((request) => request.method === method)
  }
}

function defaultResponder(): never {
  throw new ApiRequestError("not found", "not_found" as never)
}
