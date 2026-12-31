import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js"
import { expect, it, vi } from "vitest"
import { ThreadManager } from "../../src/core/thread-manager.ts"
import { createThreadCollaboration } from "../../src/runtime/thread-collaboration.ts"
import { createThreadCollaborationTools } from "../../src/runtime/tools/thread-collaboration.ts"
import {
  createAcpCollaboration,
  type CollaborationTurn,
} from "../../src/server/engines/acp/collaboration.ts"
import { MemoryThreadStore } from "../core/memory-thread-store.ts"

const requests = [
  { thread_id: "reviewer", turn_id: "turn", request_id: "check" },
]
const create = {
  name: "create_thread",
  arguments: {
    engine: "reviewer",
    model: "test",
    message: "Review",
    request_id: "new-review",
  },
}

async function openCollaboration(
  approve: CollaborationTurn["approve"] = async () => true,
) {
  const store = new MemoryThreadStore()
  const manager = new ThreadManager({
    store,
    createTurnProcessor() {
      throw new Error("Waiting should never start a turn.")
    },
  })
  let completed = false
  const subscribed = Promise.withResolvers<void>()
  const listeners = new Set<() => void>()
  const collaboration = createThreadCollaboration({
    store,
    navigation: store.sidebar,
    getThreadManager: () => manager,
    external: {
      hasSession: (id) => id === "reviewer",
      isSideSession: () => false,
      async send() {
        throw new Error("Waiting should never send an external message.")
      },
      subscribe(_id, changed) {
        listeners.add(changed)
        subscribed.resolve()
        return { close: () => listeners.delete(changed) }
      },
      result: (_source, request) => ({
        ...request,
        status: completed ? "completed" : "running",
        consumed: null,
      }),
    },
  })
  const host = createAcpCollaboration(
    collaboration,
    process.cwd(),
    new AbortController().signal,
  )
  const clients: Client[] = []
  async function connect() {
    const client = new Client({ name: "caller", version: "1" })
    const [caller, relay] = InMemoryTransport.createLinkedPair()
    await host.server().connect(relay)
    await client.connect(caller)
    clients.push(client)
    return client
  }
  const client = await connect()
  host.beginTurn({
    sessionId: "source",
    turnId: "caller-turn",
    approve,
  })
  return {
    client,
    collaboration,
    connect,
    finish: host.finishTurn,
    store,
    subscribed: subscribed.promise,
    async wait(timeout_ms?: number) {
      const result = CallToolResultSchema.parse(
        await client.callTool({
          name: "wait_threads",
          arguments: {
            requests,
            ...(timeout_ms === undefined ? {} : { timeout_ms }),
          },
        }),
      )
      const part = result.content[0]
      if (part?.type !== "text") throw new Error("Missing wait result")
      return JSON.parse(part.text)
    },
    complete() {
      completed = true
      for (const changed of listeners) changed()
    },
    async close() {
      await host.finishTurn()
      await Promise.all(clients.map((client) => client.close()))
      await manager.shutdown()
    },
  }
}

it("reads another session and polls receipts while an MCP wait remains active", async () => {
  const f = await openCollaboration()
  try {
    const now = new Date().toISOString()
    await f.store.createThread({
      id: "other",
      conversationId: "other",
      createdAt: now,
      updatedAt: now,
    })
    const waiting = f.wait(300_000)
    await f.subscribed
    const read = await f.client.callTool({
      name: "read_thread",
      arguments: { thread_id: "other" },
    })
    expect(read.content).toMatchObject([
      { type: "text", text: expect.stringContaining('"threadId":"other"') },
    ])
    expect(await f.wait(0)).toMatchObject({
      reason: "timeout",
      results: [{ status: "running" }],
    })
    f.complete()
    expect(await waiting).toMatchObject({ reason: "completed" })
  } finally {
    await f.close()
  }
})

it("cancelling one queued write unblocks later reads without cancelling an active wait", async () => {
  const approve = vi.fn(async () => true)
  const f = await openCollaboration(approve)
  try {
    const waiting = f.wait(300_000)
    await f.subscribed
    const abort = new AbortController()
    const queued = f.client.callTool(create, undefined, {
      signal: abort.signal,
    })
    const poll = f.wait(0)
    await f.client.listTools()
    abort.abort()
    await expect(queued).rejects.toThrow()
    expect(await poll).toMatchObject({ reason: "timeout" })
    f.complete()
    expect(await waiting).toMatchObject({ reason: "completed" })
    expect(approve).not.toHaveBeenCalled()
  } finally {
    await f.close()
  }
})

it("queues writes across relay connections without letting later reads skip approval order", async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const approvals: string[] = []
  const f = await openCollaboration(async (subject) => {
    approvals.push(subject.split(" ")[0] ?? "")
    if (approvals.length === 1) {
      entered.resolve()
      await release.promise
    }
    return false
  })
  try {
    const first = f.client.callTool(create)
    await entered.promise
    const other = await f.connect()
    const second = other.callTool({
      name: "send_message_to_thread",
      arguments: { thread_id: "reviewer", message: "Follow up" },
    })
    const read = other.callTool({ name: "list_threads" })
    // Round-trip an unscheduled request on the same in-memory transport.
    await other.listTools()
    expect(approvals).toEqual(["yakitori.create_thread"])
    release.resolve()
    const results = await Promise.all([first, second, read])
    expect(approvals).toEqual([
      "yakitori.create_thread",
      "yakitori.send_message_to_thread",
      "yakitori.list_threads",
    ])
    for (const result of results)
      expect(result.content).toMatchObject([
        { text: "Session operation not approved." },
      ])
  } finally {
    release.resolve()
    await f.close()
  }
})

it("returns a resumable MCP wait before the SDK deadline without shortening native waits", async () => {
  const f = await openCollaboration()
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
  try {
    const native = createThreadCollaborationTools().find(
      (tool) => tool.toolName.name === "wait_threads",
    )
    const local = native?.execute(
      { requests, timeout_ms: 300_000 },
      {
        workspaceRoot: process.cwd(),
        threadCollaboration: f.collaboration.bind("source"),
      },
    )
    const pending = Promise.allSettled([f.wait(300_000)])
    await vi.advanceTimersByTimeAsync(60_000)
    const [first] = await pending
    if (first.status === "rejected") throw first.reason
    expect(first.value).toMatchObject({
      reason: "continue",
      nextTimeoutMs: 255_000,
      results: [{ status: "running", requestId: "check" }],
    })
    const resumed = f.wait(first.value.nextTimeoutMs)
    await vi.advanceTimersByTimeAsync(0)
    f.complete()
    expect(await resumed).toMatchObject({
      reason: "completed",
      results: [{ status: "completed", requestId: "check" }],
    })
    expect(await local).toMatchObject({
      ok: true,
      output: { reason: "completed" },
    })
  } finally {
    vi.useRealTimers()
    await f.close()
  }
})

it("ending a turn aborts long waits, drops queued writes and drains every active read", async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const approvals: string[] = []
  const f = await openCollaboration(async (subject) => {
    approvals.push(subject)
    entered.resolve()
    await release.promise
    return true
  })
  try {
    const pending = f.wait(300_000)
    await f.subscribed
    const read = f.client.callTool({ name: "list_threads" })
    await entered.promise
    const queued = f.client.callTool(create)
    await f.client.listTools()
    let finished = false
    const finishing = f.finish().then(() => {
      finished = true
    })
    expect(await pending).toMatchObject({ reason: "aborted" })
    expect(await queued).toMatchObject({
      isError: true,
      content: [{ text: "Session operation cancelled." }],
    })
    expect(approvals).toHaveLength(1)
    expect(finished).toBe(false)
    release.resolve()
    expect(await read).toMatchObject({ isError: true })
    await finishing
  } finally {
    release.resolve()
    await f.close()
  }
})

it("ends an MCP wait at the requested budget and never slices invalid timeouts", async () => {
  const f = await openCollaboration()
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
  try {
    expect(await f.wait(300_001)).toMatchObject({ error: "invalid_input" })
    expect(await f.wait(0)).toMatchObject({ reason: "timeout" })
    const normal = f.wait()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(await normal).toMatchObject({ reason: "timeout" })
    const pending = f.wait(50_000)
    await vi.advanceTimersByTimeAsync(45_000)
    const first = await pending
    expect(first).toMatchObject({ reason: "continue", nextTimeoutMs: 5_000 })
    const last = f.wait(first.nextTimeoutMs)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await last).toMatchObject({ reason: "timeout" })
  } finally {
    vi.useRealTimers()
    await f.close()
  }
})
