import { expect, it, vi } from "vitest"
import type { AppRpcClient } from "../../src/gui/lib/rpc-client.ts"
import { openEngineSessionStream } from "../../src/gui/store/engine-session-stream.ts"
import type {
  EngineQueueDelta,
  EngineSessionChange,
  EngineSessionSnapshot,
} from "../../src/protocol/engine.ts"
import { projectEngineSession } from "../../src/shared/acp-execution-view.ts"

it("merges the initial snapshot, buffered updates and gap recovery exactly once", async () => {
  const initial: EngineSessionSnapshot = {
    session: {
      id: "one",
      engineId: "fixture",
      cwd: "/tmp",
      createdAt: 1,
      updatedAt: 1,
      inheritedContext: {
        sourceSessionId: "original-parent",
        throughSeq: 8,
        summary: "Frozen context",
      },
    },
    history: "observed",
    events: [],
    requests: [],
    cursor: 2,
  }
  const change = (seq: number, text: string): EngineSessionChange => ({
    sessionId: "one",
    seq,
    event: {
      seq: seq - 2,
      createdAt: seq,
      event: {
        type: "session.update",
        turnId: "a",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        },
      },
    },
  })
  let deliver: (change: EngineSessionChange) => void = () => {}
  const read = Promise.withResolvers<EngineSessionSnapshot>()
  const page = Promise.withResolvers<{
    changes: EngineSessionChange[]
    watermark: number
  }>()
  const request = vi.fn(async (method: string) => {
    if (method === "engineSession/read") return read.promise
    if (method === "engineSession/changes") return page.promise
    return { cursor: 2 }
  })
  const states: EngineSessionSnapshot[] = []
  const fail = vi.fn()
  const stream = openEngineSessionStream(
    {
      request: request as AppRpcClient["request"],
      subscribeToEngineEvents(listener) {
        deliver = listener
        return () => {
          deliver = () => {}
        }
      },
    },
    "one",
    (snapshot, view) => {
      states.push(snapshot)
      expect(view).toEqual(projectEngineSession(snapshot))
    },
    fail,
  )
  const ready = stream.refresh()
  await vi.waitFor(() =>
    expect(request).toHaveBeenCalledWith("engineSession/read", {
      sessionId: "one",
    }),
  )
  deliver(change(3, "A"))
  read.resolve(initial)
  await ready
  deliver(change(5, "C"))
  await vi.waitFor(() =>
    expect(request).toHaveBeenCalledWith("engineSession/changes", {
      sessionId: "one",
      afterSeq: 3,
    }),
  )
  page.resolve({
    changes: [
      change(4, "B"),
      {
        ...change(5, "C"),
        session: {
          id: "one",
          engineId: "fixture",
          cwd: "/tmp",
          createdAt: 1,
          updatedAt: 5,
          latestCompletionSeq: 3,
        },
      },
    ],
    watermark: 5,
  })
  await stream.refresh()
  deliver(change(4, "B"))
  expect(states.at(-1)?.events.map((e) => e.seq)).toEqual([1, 2, 3])
  expect(states[1]?.events.map((e) => e.seq)).toEqual([1])
  expect(states.at(-1)?.session).toMatchObject({
    inheritedContext: {
      sourceSessionId: "original-parent",
      throughSeq: 8,
      summary: "Frozen context",
    },
    latestCompletionSeq: 3,
  })
  stream.close()
  deliver(change(6, "ignored"))
  expect(states.at(-1)?.cursor).toBe(5)
  expect(
    request.mock.calls.filter(([method]) => method === "engineSession/read"),
  ).toHaveLength(1)
  expect(fail).not.toHaveBeenCalled()
})

it("replaces a non-contiguous catch-up page once and keeps new events during recovery", async () => {
  const seed: EngineSessionSnapshot = {
    session: {
      id: "one",
      engineId: "x",
      cwd: "/tmp",
      createdAt: 0,
      updatedAt: 0,
    },
    cursor: 1,
    events: [],
    requests: [],
    history: "observed",
  }
  const reset = Promise.withResolvers<EngineSessionSnapshot>()
  let reads = 0
  let deliver: (change: EngineSessionChange) => void = () => {}
  const request = vi.fn(async (method: string) => {
    if (method === "engineSession/subscribe") return { cursor: 1 }
    if (method === "engineSession/read")
      return ++reads === 1 ? seed : reset.promise
    if (method === "engineSession/changes")
      return { changes: [{ sessionId: "one", seq: 3 }], watermark: 3 }
    return {}
  })
  const latest: number[] = []
  const fail = vi.fn()
  const stream = openEngineSessionStream(
    {
      request: request as AppRpcClient["request"],
      subscribeToEngineEvents(listener) {
        deliver = listener
        return () => {}
      },
    },
    "one",
    (s) => latest.push(s.cursor ?? 0),
    fail,
  )
  await stream.refresh()
  deliver({ sessionId: "one", seq: 3 })
  await vi.waitFor(() => expect(reads).toBe(2))
  deliver({ sessionId: "one", seq: 4 })
  reset.resolve({ ...seed, cursor: 3 })
  await stream.refresh()
  expect(latest).toEqual([1, 3, 4])
  expect(
    request.mock.calls.filter(([method]) => method === "engineSession/changes"),
  ).toHaveLength(1)
  expect(fail).not.toHaveBeenCalled()
  stream.close()
})

it("keeps a WebSocket session subscription until its last pane closes", async () => {
  const snapshot: EngineSessionSnapshot = {
    session: {
      id: "shared",
      engineId: "fixture",
      cwd: "/tmp",
      createdAt: 1,
      updatedAt: 1,
    },
    history: "observed",
    events: [],
    requests: [],
    cursor: 0,
  }
  let subscribed = false
  const listeners = new Set<(change: EngineSessionChange) => void>()
  const request = vi.fn(async (method: string) => {
    if (method === "engineSession/subscribe") {
      subscribed = true
      return { cursor: 0 }
    }
    if (method === "engineSession/read") return snapshot
    if (method === "engineSession/unsubscribe") subscribed = false
    return {}
  })
  const client = {
    request: request as AppRpcClient["request"],
    subscribeToEngineEvents(listener: (change: EngineSessionChange) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const cursors: (number | undefined)[] = []
  const fail = vi.fn()
  const a = openEngineSessionStream(client, "shared", () => {}, fail)
  const b = openEngineSessionStream(
    client,
    "shared",
    (current) => cursors.push(current.cursor),
    fail,
  )
  await Promise.all([a.refresh(), b.refresh()])
  a.close()
  if (subscribed)
    for (const listener of listeners) listener({ sessionId: "shared", seq: 1 })

  expect(cursors).toEqual([0, 1])
  b.close()
  expect(subscribed).toBe(false)
  expect(fail).not.toHaveBeenCalled()
})

const first = { id: "a", requestId: "request-a", text: "First", createdAt: 1 }
const second = { id: "b", requestId: "request-b", text: "Second", createdAt: 2 }
const edited = { ...first, text: "Edited" }
const failure = { queueId: first.id, reason: "Engine unavailable" }
const initial: EngineSessionSnapshot = {
  session: {
    id: "one",
    engineId: "acp",
    cwd: "/tmp",
    createdAt: 0,
    updatedAt: 0,
  },
  history: "observed",
  cursor: 0,
  events: [],
  requests: [],
}

function delta(seq: number, queueDelta: EngineQueueDelta): EngineSessionChange {
  return { seq, queueDelta, sessionId: "one" }
}

function queueStream(
  request: (method: string) => Promise<unknown>,
  seed = initial,
) {
  const states: EngineSessionSnapshot[] = []
  const fail = vi.fn()
  let deliver: (change: EngineSessionChange) => void = () => {}
  const stream = openEngineSessionStream(
    {
      request: request as AppRpcClient["request"],
      subscribeToEngineEvents(listener) {
        deliver = listener
        return () => {}
      },
    },
    "one",
    (snapshot) => states.push(snapshot),
    fail,
    seed,
  )
  return { stream, states, fail, deliver }
}

it("keeps earlier queue snapshots intact across edits, ordering and a failed dispatch", async () => {
  const { stream, states, fail, deliver } = queueStream(async () => ({
    cursor: 0,
  }))
  await stream.refresh()
  deliver(delta(1, { op: "upsert", item: first, index: 0, paused: false }))
  deliver(delta(2, { op: "upsert", item: second, index: 1, paused: false }))
  deliver(delta(3, { op: "remove", queueId: "a", paused: false }))
  deliver(
    delta(4, { op: "upsert", item: first, index: 0, paused: true, failure }),
  )
  deliver(
    delta(5, { op: "reorder", queueIds: ["b", "a"], paused: true, failure }),
  )
  deliver(delta(6, { op: "upsert", item: edited, index: 1, paused: true }))
  deliver(delta(7, { op: "state", paused: false }))
  deliver(delta(8, { op: "remove", queueId: "b", paused: false }))
  deliver(delta(9, { op: "remove", queueId: "a", paused: false }))
  expect(states.map(({ queue }) => queue)).toEqual([
    undefined,
    { items: [first], paused: false },
    { items: [first, second], paused: false },
    { items: [second], paused: false },
    { items: [first, second], paused: true, failure },
    { items: [second, first], paused: true, failure },
    { items: [second, edited], paused: true },
    { items: [second, edited], paused: false },
    { items: [edited], paused: false },
    undefined,
  ])
  expect(fail).not.toHaveBeenCalled()
  stream.close()
})

it("retries a failed queue snapshot on the next push without waiting for reconnect", async () => {
  const invalid = delta(1, { op: "remove", queueId: "missing", paused: false })
  let reads = 0
  const { stream, states, fail, deliver } = queueStream(async (method) => {
    if (method === "engineSession/subscribe") return { cursor: 0 }
    if (method === "engineSession/read") {
      if (++reads === 1) throw new Error("Busy")
      return { ...initial, cursor: 1 }
    }
    return reads
      ? { changes: [], watermark: 2 }
      : { changes: [invalid], watermark: 1 }
  })
  await stream.refresh()
  deliver(invalid)
  await stream.refresh()
  expect(fail).toHaveBeenCalledOnce()
  expect(reads).toBe(1)
  deliver(delta(2, { op: "upsert", item: first, index: 0, paused: true }))
  await vi.waitFor(() => expect(states.at(-1)?.cursor).toBe(2))
  expect(states.at(-1)?.queue).toEqual({ items: [first], paused: true })
  expect(reads).toBe(2)
  stream.close()
})

it("bounds recovery when a bad queue delta arrives again during the snapshot read", async () => {
  const invalid = delta(1, { op: "remove", queueId: "missing", paused: false })
  const reset = Promise.withResolvers<EngineSessionSnapshot>()
  let reads = 0
  const { stream, states, fail, deliver } = queueStream(async (method) => {
    if (method === "engineSession/changes")
      return { changes: [invalid], watermark: 1 }
    if (method === "engineSession/read") {
      reads++
      return reset.promise
    }
    return { cursor: 0 }
  })
  await stream.refresh()
  deliver(invalid)
  const recovery = stream.refresh()
  await vi.waitFor(() => expect(reads).toBe(1))
  deliver(invalid)
  reset.resolve(initial)
  await recovery
  expect(reads).toBe(1)
  expect(fail).toHaveBeenCalledOnce()
  expect(states.at(-1)?.cursor).toBe(0)
  deliver(delta(1, { op: "upsert", item: first, index: 0, paused: false }))
  expect(states.at(-1)?.queue?.items).toEqual([first])
  stream.close()
})

it("applies a buffered queue update once after reconnect across a full replacement and deltas", async () => {
  let cursor = 0
  const page = Promise.withResolvers<{
    changes: EngineSessionChange[]
    watermark: number
  }>()
  const { stream, states, fail, deliver } = queueStream(async (method) => {
    if (method === "engineSession/changes") return page.promise
    return { cursor }
  })
  await stream.refresh()
  cursor = 3
  const reconnect = stream.refresh(true)
  const remove = delta(4, { op: "remove", queueId: "b", paused: true, failure })
  deliver(remove)
  page.resolve({
    watermark: 3,
    changes: [
      { sessionId: "one", seq: 1, queue: { items: [first], paused: false } },
      delta(2, { op: "upsert", item: second, index: 0, paused: false }),
      delta(3, { op: "upsert", item: edited, index: 1, paused: false }),
    ],
  })
  await reconnect
  deliver(remove)
  expect(states.map(({ cursor }) => cursor)).toEqual([0, 4])
  expect(states.at(-1)?.queue).toEqual({
    items: [edited],
    paused: true,
    failure,
  })
  expect(fail).not.toHaveBeenCalled()
  stream.close()
})

it.each<EngineQueueDelta>([
  { op: "remove", queueId: "missing", paused: true },
  { op: "reorder", queueIds: ["a", "a"], paused: false },
  { op: "reorder", queueIds: ["a", "missing"], paused: false },
  { op: "upsert", item: edited, index: 2, paused: false },
  { op: "state", paused: true, failure: { ...failure, queueId: "missing" } },
])("recovers an inapplicable queue change ($op) without committing its receipt or cursor", async (invalid) => {
  const update: EngineSessionChange = {
    ...delta(1, invalid),
    receipts: [{ requestId: first.requestId, input: first, status: "pending" }],
  }
  const reset = Promise.withResolvers<EngineSessionSnapshot>()
  const request = vi.fn(async (method: string) => {
    if (method === "engineSession/changes")
      return { changes: [update], watermark: 1 }
    if (method === "engineSession/read") return reset.promise
    return { cursor: 0 }
  })
  const { stream, states, fail, deliver } = queueStream(request, {
    ...initial,
    queue: { items: [first, second], paused: false },
  })
  await stream.refresh()
  deliver(update)
  expect(states).toHaveLength(1)
  const recovery = stream.refresh()
  reset.resolve({
    ...initial,
    cursor: 1,
    queue: { items: [second], paused: true },
  })
  await recovery
  expect(states.map(({ cursor, requests }) => [cursor, requests])).toEqual([
    [0, []],
    [1, []],
  ])
  expect(states.at(-1)?.queue).toEqual({ items: [second], paused: true })
  expect(request).toHaveBeenCalledWith("engineSession/changes", {
    sessionId: "one",
    afterSeq: 0,
  })
  expect(fail).not.toHaveBeenCalled()
  stream.close()
})
