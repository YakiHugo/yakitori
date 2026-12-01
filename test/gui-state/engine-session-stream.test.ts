import { expect, it, vi } from "vitest"
import type { AppRpcClient } from "../../src/gui/lib/rpc-client.ts"
import { openEngineSessionStream } from "../../src/gui/store/engine-session-stream.ts"
import type {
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
  page.resolve({ changes: [change(4, "B"), change(5, "C")], watermark: 5 })
  await stream.refresh()
  deliver(change(4, "B"))
  expect(states.at(-1)?.events.map((e) => e.seq)).toEqual([1, 2, 3])
  expect(states[1]?.events.map((e) => e.seq)).toEqual([1])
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
