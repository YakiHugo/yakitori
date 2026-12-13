import {
  createEventEnvelope,
  type EventEnvelope,
  type KernelEvent,
} from "../../../src/kernel/index.ts"
import type { AppSessionEventEnvelope } from "../../../src/protocol/events.ts"
import type { LiveSessionEvent } from "../../../src/runtime/live-events.ts"
import type { ApplicationResult } from "../../../src/server/application-result.ts"
import {
  createSessionEventHub,
  type SessionEventHub,
} from "../../../src/server/event-hub.ts"
import type {
  ApiErrorCode,
  ApiPendingPermission,
  ApiSessionDetail,
} from "../../../src/server/protocol.ts"
import {
  type ConnectionHandle,
  MessageProcessor,
  type MessageProcessorOptions,
} from "../../../src/server/rpc/message-processor.ts"
import type {
  JsonRpcErrorResponse,
  JsonRpcMessage,
  JsonRpcNotification,
  JsonRpcResponse,
} from "../../../src/server/rpc/messages.ts"
import type { ServerHandlers } from "../../../src/server/session-handler-contract.ts"
import { inputFixture } from "../../fixtures/user-input.ts"

// A malformed inbound frame can only be answered with a null id, which the
// typed envelope does not admit.
export type TestFrame =
  | JsonRpcMessage
  | Readonly<{ id: null; error: { code: number; message: string } }>

export type TestConnection = Readonly<{
  id: number
  frames: readonly TestFrame[]
  sendRequest(
    method: string,
    params?: unknown,
  ): Promise<JsonRpcResponse | JsonRpcErrorResponse>
  sendNotification(method: string, params?: unknown): void
  sendRaw(text: string): void
  waitForFrame(predicate: (frame: TestFrame) => boolean): Promise<TestFrame>
  notifications(method: string): JsonRpcNotification[]
}>

export function createTestProcessor(
  options: Partial<MessageProcessorOptions> & { handlers: ServerHandlers },
): { processor: MessageProcessor; eventHub: SessionEventHub } {
  const eventHub = createSessionEventHub()
  const processor = new MessageProcessor({ eventHub, ...options })
  return { processor, eventHub }
}

export function openTestConnection(
  processor: MessageProcessor,
): TestConnection {
  const handle: ConnectionHandle = processor.openConnection()
  const frames: TestFrame[] = []
  const waiters: {
    predicate: (frame: TestFrame) => boolean
    resolve: (frame: TestFrame) => void
  }[] = []
  handle.onMessage((text) => {
    const frame = JSON.parse(text) as TestFrame
    frames.push(frame)
    for (let index = waiters.length - 1; index >= 0; index--) {
      const waiter = waiters[index]
      if (waiter?.predicate(frame)) {
        waiters.splice(index, 1)
        waiter.resolve(frame)
      }
    }
  })
  let nextId = 0
  const connection: TestConnection = {
    id: handle.id,
    frames,
    sendRequest(method, params) {
      const id = ++nextId
      const response = connection.waitForFrame(
        (frame) => "id" in frame && frame.id === id && !("method" in frame),
      )
      handle.send(
        JSON.stringify(
          params === undefined ? { id, method } : { id, method, params },
        ),
      )
      return response as Promise<JsonRpcResponse | JsonRpcErrorResponse>
    },
    sendNotification(method, params) {
      handle.send(
        JSON.stringify(params === undefined ? { method } : { method, params }),
      )
    },
    sendRaw(text) {
      handle.send(text)
    },
    waitForFrame(predicate) {
      const existing = frames.find(predicate)
      if (existing !== undefined) return Promise.resolve(existing)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for a frame.")),
          2000,
        )
        waiters.push({
          predicate,
          resolve: (frame) => {
            clearTimeout(timer)
            resolve(frame)
          },
        })
      })
    },
    notifications(method) {
      return frames.filter(
        (frame): frame is JsonRpcNotification =>
          "method" in frame && !("id" in frame) && frame.method === method,
      )
    },
  }
  return connection
}

export async function initializeConnection(
  connection: TestConnection,
  capabilities?: {
    experimentalApi?: boolean
    optOutNotificationMethods?: string[]
  },
): Promise<JsonRpcResponse | JsonRpcErrorResponse> {
  return connection.sendRequest("initialize", {
    clientInfo: { name: "test-client", version: "0.0.0" },
    ...(capabilities === undefined ? {} : { capabilities }),
  })
}

export function createFakeHandlers(
  overrides: Partial<ServerHandlers> = {},
): ServerHandlers {
  const base: ServerHandlers = {
    listWorkbench: async () => okResult({ sessions: [] }),
    searchWorkbench: async () => okResult({ data: [] }),
    sideAnchor: async () => okResult({ rolloutId: "session_1", throughSeq: 0 }),
    forkSide: async () => okResult({ sessionId: "session_1" }),
    listSideChats: async () => okResult({ sideChats: [] }),
    promoteSession: async () => okResult({ sessionId: "session_1" }),
    resumeTurn: async () =>
      okResult({ requestId: "request_resume", turnId: "turn_resume" }),
    readSidebar: async () => okResult({ sections: [], entries: {} }),
    updateSidebar: async () => okResult({ sections: [], entries: {} }),
    readUsage: async () =>
      okResult({
        usage: {
          generatedAt: "2026-10-02T00:00:00.000Z",
          timeZone: "UTC",
          recentAccountIds: [],
          sources: [],
          modelsBySource: [],
          totalsBySource: [],
          dailyBySource: [],
          dailyBreakdown: [],
          hourlyBySource: [],
          projects: [],
          topSessions: [],
          costWindowsBySource: {},
          pricing: {
            updatedAt: "2026-10-02T00:00:00.000Z",
            source: "bundled",
            stale: false,
            unknownModels: [],
          },
        },
      }),
    refreshUsagePricing: async () =>
      okResult({
        pricing: {
          updatedAt: "2026-10-02T00:00:00.000Z",
          source: "remote",
          stale: false,
          unknownModels: [],
        },
      }),
    createSession: async () =>
      okResult({
        session: makeSessionDetail("session_created"),
        event: makeTurnStarted("session_created", 1, "turn_1"),
      }),
    listSessions: async () => okResult({ sessions: [] }),
    listAgents: async () => okResult({ agents: [] }),
    searchSessions: async () => okResult({ data: [] }),
    searchSessionOccurrences: async () => okResult({ data: [] }),
    readSession: async () =>
      okResult({ session: makeSessionDetail("session_1") }),
    readSessionSummary: async () => okResult(makeSessionDetail("session_1")),
    readInputStatus: async () =>
      okResult({ rolloutId: "session_1", seq: 0, events: [] }),
    listSkills: async () => okResult({ skills: [] }),
    deleteSession: async () => okResult({ sessionId: "session_1" }),
    closeSession: async () => okResult({ sessionId: "session_1" }),
    revertSession: async () =>
      okResult({
        session: makeSessionDetail("session_1"),
        historyEndSeqExclusive: 1,
        events: [],
      }),
    admitInput: async () =>
      okResult({
        requestId: "request_1",
        turnId: "turn_1",
        inputId: "input_1",
        content: inputFixture([]),
      }),
    admitQuestionAnswer: async () =>
      okResult({
        requestId: "request_1",
        turnId: "turn_1",
        inputId: "input_1",
        content: inputFixture([]),
      }),
    queueInput: async () =>
      okResult({
        requestId: "request_1",
        turnId: "turn_1",
        inputId: "input_1",
        content: inputFixture([]),
      }),
    listQueuedInputs: async () => okResult({ items: [] }),
    updateQueuedInput: async () =>
      okResult({
        item: {
          id: "input_1",
          sessionId: "session_1",
          input: {
            submissionId: "request_1",
            content: inputFixture([{ type: "text" as const, text: "queued" }]),
          },
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      }),
    reorderQueuedInputs: async () => okResult({ items: [] }),
    startQueuedInput: async () =>
      okResult({
        requestId: "request_1",
        turnId: "turn_1",
        inputId: "input_1",
        content: inputFixture([]),
      }),
    steerInput: async () =>
      okResult({
        requestId: "request_1",
        turnId: "turn_1",
        content: inputFixture([]),
      }),
    compactSession: async () =>
      okResult({
        requestId: "request_1",
        turnId: "turn_1",
      }),
    cancelInput: async () =>
      okResult({
        sessionId: "session_1",
        inputId: "input_1",
      }),
    cancelTurn: async () =>
      okResult({ sessionId: "session_1", turnId: "turn_1" }),
    resolvePermission: async () =>
      okResult({
        sessionId: "session_1",
        turnId: "turn_1",
        permissionRequestId: "perm_1",
        behavior: "allow" as const,
      }),
    readSessionEvents: async () => okResult({ events: [] }),
    listCompletedTurns: async () =>
      okResult({ view: "outline", rolloutId: "session_1", seq: 1, turns: [] }),
    readLiveSession: async (input) => {
      const snapshot = await (overrides.readSession ?? base.readSession)(input)
      if (!snapshot.ok) return snapshot
      const { session } = snapshot.value
      return okResult({ session, watermarkSeq: session.seq })
    },
    readDisplayActivity: async () => okResult({ events: [] }),
    readVisualization: async () => {
      throw new Error("Unexpected visualization request")
    },
    updateVisualization: async () => {
      throw new Error("Unexpected visualization update")
    },
  }
  return { ...base, ...overrides }
}

// Reimplements the durable paging contract (after..through with nextAfter)
// over a fixed event list.
export function pagedEventsHandler(
  events: readonly AppSessionEventEnvelope[],
): ServerHandlers["readSessionEvents"] {
  return async (input) => {
    const request = input as {
      after?: number
      through?: number
      limit?: number
    }
    const after = request.after ?? 0
    const through = request.through ?? Number.MAX_SAFE_INTEGER
    const limit = request.limit ?? 500
    const matching = events.filter(
      (event) => event.seq > after && event.seq <= through,
    )
    const page = matching.slice(0, limit)
    const last = page.at(-1)
    return okResult({
      events: page,
      ...(matching.length > page.length && last !== undefined
        ? { nextAfter: last.seq }
        : {}),
    })
  }
}

export function okResult<T>(body: T): ApplicationResult<T> {
  return { ok: true, value: body }
}

export function errorResult(
  code: ApiErrorCode,
  message: string,
): ApplicationResult<never> {
  return { ok: false, error: { code, message } }
}

export function makeSessionDetail(
  sessionId: string,
  overrides: Partial<ApiSessionDetail> = {},
): ApiSessionDetail {
  return {
    id: sessionId,
    rolloutId: `rollout_${sessionId}`,
    conversationId: "conversation_1",
    seq: 1,
    createdAt: "2026-09-04T00:00:00.000Z",
    updatedAt: "2026-09-04T00:00:00.000Z",
    pendingInputs: [],
    pendingPermissions: [],
    counts: {
      inputs: 0,
      pendingInputs: 0,
      turns: 0,
      items: 0,
      permissions: 0,
      tools: 0,
    },
    ...overrides,
  }
}

export function makePendingPermission(
  overrides: Partial<ApiPendingPermission> = {},
): ApiPendingPermission {
  return {
    permissionRequestId: "perm_1",
    turnId: "turn_1",
    toolCallId: "call_1",
    action: "exec",
    createdAt: "2026-09-04T00:00:00.000Z",
    ...overrides,
  }
}

export function makeKernelEvent(
  sessionId: string,
  seq: number,
  event: KernelEvent,
): EventEnvelope {
  return createEventEnvelope({ sessionId, seq, event })
}

export function makeTurnStarted(
  sessionId: string,
  seq: number,
  turnId: string,
): EventEnvelope {
  return makeKernelEvent(sessionId, seq, {
    type: "turn.started",
    data: { turnId, inputId: `input_${turnId}` },
  })
}

export function makeTurnCompleted(
  sessionId: string,
  seq: number,
  turnId: string,
): EventEnvelope {
  return makeKernelEvent(sessionId, seq, {
    type: "turn.completed",
    data: { turnId, outcome: { status: "completed" } },
  })
}

export function makeAssistantDelta(
  sessionId: string,
  turnId: string,
  delta: string,
): LiveSessionEvent {
  return {
    type: "assistant.delta",
    streamId: "stream_1",
    offset: 0,
    sessionId,
    turnId,
    itemId: "item_1",
    delta,
    createdAt: "2026-09-04T00:00:00.000Z",
  }
}

export function makePermissionRequested(
  sessionId: string,
  turnId: string,
  permissionRequestId: string,
): LiveSessionEvent {
  return {
    type: "permission.requested",
    permissionRequestId,
    sessionId,
    turnId,
    toolCallId: "call_1",
    action: "exec",
    createdAt: "2026-09-04T00:00:00.000Z",
  }
}

export function deferred<T>(): {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
} {
  let resolvePromise: ((value: T) => void) | undefined
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve
  })
  return {
    promise,
    resolve(value) {
      resolvePromise?.(value)
    },
  }
}

export function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

export async function waitForCondition(
  condition: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for a condition.")
    }
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}
