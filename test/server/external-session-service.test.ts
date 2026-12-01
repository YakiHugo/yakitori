import { DatabaseSync } from "node:sqlite"
import { SessionDatabase } from "../../src/core/session-database.ts"
import { createUserInput } from "../../src/protocol/user-input.ts"
import { createSessionStorage } from "../../src/server/session-sidebar-store.ts"
import { initializeAppStateDatabase } from "../../src/server/session-state-import.ts"
import { projectEngineSession } from "../../src/shared/acp-execution-view.ts"
import { openReadOnlySqliteDatabase } from "../../src/kernel/sqlite.ts"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { EngineSessionChange } from "../../src/protocol/engine.ts"
import { createAcpEngine } from "../../src/server/engines/acp/adapter.ts"
import { afterEach, describe, expect, it } from "vitest"
import type {
  EngineAdapter,
  EngineBinding,
  EngineEvent,
  EngineInput,
} from "../../src/server/engines/engine.ts"
import {
  createExternalSessionService,
  listStoredExternalEngineIds,
} from "../../src/server/external-session-service.ts"

const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true })
})
async function databasePath() {
  const directory = await mkdtemp(join(tmpdir(), "yakitori-engine-store-"))
  directories.push(directory)
  return join(directory, "sessions.sqlite")
}
function testEngine(id = "test-external") {
  let listener: ((event: EngineEvent) => void) | undefined
  const sends: EngineInput[] = []
  const bindings: {
    appSessionId: string
    engineSessionId?: string
    cwd: string
  }[] = []
  let fail = false
  const engine: EngineAdapter = {
    id,
    capabilities: {
      resume: true,
      load: true,
      list: false,
      fork: false,
      steer: false,
      queue: false,
      subagents: false,
    },
    async connect() {},
    async bind(input) {
      bindings.push(input)
      return {
        ...input,
        engineId: id,
        engineSessionId: input.engineSessionId ?? "opaque-external-session",
      }
    },
    async send(_binding: EngineBinding, input: EngineInput) {
      sends.push(input)
      if (fail) throw new Error("Connection lost after write")
      return { status: "accepted", turnId: `turn-${input.requestId}` }
    },
    async cancel() {
      return { status: "requested" }
    },
    async respondPermission() {
      return true
    },
    subscribe(_binding, handler) {
      listener = handler
      return () => {
        listener = undefined
      }
    },
    async close() {},
  }
  return {
    engine,
    sends,
    bindings,
    emit(event: EngineEvent) {
      listener?.(event)
    },
    failNext() {
      fail = true
    },
  }
}

describe("external app session persistence", () => {
  it("keeps the event sequence and change cursor contiguous after a failed write and reopen", async () => {
    const database = await databasePath()
    const fixture = testEngine()
    const service = createExternalSessionService({
      database,
      engine: fixture.engine,
    })
    const { id } = await service.create({ cwd: "/project" })
    using writer = new DatabaseSync(database)
    const event: EngineEvent = {
      type: "message.delta",
      channel: "assistant",
      turnId: "turn",
      text: "hello",
    }
    try {
      writer.exec(
        "CREATE TRIGGER reject_external_change BEFORE INSERT ON external_changes BEGIN SELECT RAISE(ABORT,'test change failure'); END",
      )
      expect(() => fixture.emit(event)).toThrow("test change failure")
      expect(() => service.catalogChanged(id)).toThrow("test change failure")
      expect(service.read(id)).toMatchObject({ cursor: 1, events: [] })
      writer.exec("DROP TRIGGER reject_external_change")
      fixture.emit(event)
      service.catalogChanged(id)
      expect(service.read(id)).toMatchObject({
        cursor: 3,
        events: [{ seq: 1 }],
      })
    } finally {
      await service.close()
    }
    const another = testEngine()
    const reopened = createExternalSessionService({
      database,
      engine: another.engine,
    })
    try {
      await reopened.configure(id, "mode", "fast")
      another.emit(event)
      expect(reopened.read(id)).toMatchObject({
        cursor: 4,
        events: [{ seq: 1 }, { seq: 2 }],
      })
      expect(reopened.changes(id, 1).changes.map((c) => c.seq)).toEqual([
        2, 3, 4,
      ])
    } finally {
      await reopened.close()
    }
  })

  it("seeds existing journal tails and preserves them across out-of-order external imports", async () => {
    const database = await databasePath()
    const fixture = testEngine()
    const service = createExternalSessionService({
      database,
      engine: fixture.engine,
    })
    const { id } = await service.create({ cwd: "/project" })
    const event: EngineEvent = {
      type: "message.delta",
      channel: "assistant",
      turnId: "turn",
      text: "import",
    }
    fixture.emit(event)
    await service.close()
    using writer = new DatabaseSync(database)
    // Simulate opening a populated pre-head database, then importing additional events via another handle.
    writer.exec(
      "DROP TRIGGER external_advance_change_head; DROP TRIGGER external_advance_event_head; DROP TABLE external_session_heads",
    )
    const another = testEngine()
    const reopened = createExternalSessionService({
      database,
      engine: another.engine,
    })
    try {
      expect(reopened.cursor(id)).toBe(2)
      for (const seq of [8, 6])
        writer
          .prepare("INSERT INTO external_events VALUES (?,?,?)")
          .run(id, seq, JSON.stringify({ seq, createdAt: 1, event }))
      await reopened.configure(id, "mode", "fast")
      another.emit(event)
      expect(reopened.read(id)?.events.map((entry) => entry.seq)).toEqual([
        1, 6, 8, 9,
      ])
      expect(reopened.changes(id, 2).changes).toMatchObject([
        { seq: 3, event: { seq: 9 } },
      ])
    } finally {
      await reopened.close()
    }
  })

  it("orders receipt-only transitions and activity changes on the durable session cursor", async () => {
    const database = await databasePath()
    const fixture = testEngine()
    const live: EngineSessionChange[] = []
    const service = createExternalSessionService({
      database,
      engine: fixture.engine,
      publish: (change) => live.push(change),
    })
    try {
      const { id } = await service.create({ cwd: "/project" })
      const cursor = service.cursor(id)
      fixture.emit({ type: "turn.background", turnId: "wake" })
      expect(service.summary(id).activity?.status).toBe("idle")
      fixture.emit({
        type: "session.update",
        turnId: "wake",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tool",
          status: "in_progress",
        },
      })
      expect(service.summary(id).activity?.status).toBe("background")
      fixture.emit({ type: "turn.status", turnId: "next", status: "running" })
      fixture.emit({
        type: "permission.requested",
        turnId: "wake",
        requestId: "approval",
        options: [],
        description: "Late permission",
      })
      expect(service.summary(id).activity).toEqual({
        status: "waiting_approval",
        activeTurnId: "next",
        pendingApprovalCount: 1,
      })
      fixture.emit({ type: "turn.status", turnId: "next", status: "completed" })
      expect(service.summary(id).activity).toEqual({
        status: "waiting_approval",
        pendingApprovalCount: 1,
      })
      await service.respondPermission(id, {
        requestId: "approval",
        optionId: "chosen",
        turnId: "wake",
      })
      expect(service.summary(id).activity?.status).toBe("background")
      fixture.emit({
        type: "session.update",
        turnId: "wake",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool",
          status: "completed",
        },
      })
      expect(service.summary(id).activity?.status).toBe("idle")
      fixture.failNext()
      await expect(
        service.send(id, { requestId: "lost", text: "one" }),
      ).rejects.toThrow("Connection lost")
      expect(
        live.slice(-2).map((change) => change.receipts?.[0]?.status),
      ).toEqual(["pending", "unknown"])
      const page = service.changes(id, cursor)
      expect(page.changes).toEqual(live.filter((change) => change.seq > cursor))
      expect(
        page.changes.every(
          (change, index) => change.seq === cursor + 1 + index,
        ),
      ).toBe(true)
      expect(page.watermark).toBe(service.read(id)?.cursor)
    } finally {
      await service.close()
    }
  })

  it("retains only observed display history and opaque binding across restart without replaying unfinished sends", async () => {
    const path = await databasePath()
    const first = testEngine()
    let service = createExternalSessionService({
      engine: first.engine,
      database: path,
    })
    const session = await service.create({
      cwd: "/project",
      title: "Review",
      projectId: "project-one",
    })
    await service.send(session.id, { requestId: "one", text: "hello" })
    first.emit({
      type: "message.delta",
      turnId: "turn-one",
      channel: "assistant",
      text: "partial",
    })
    expect(await service.cancel(session.id, "turn-one")).toEqual({
      status: "requested",
    })
    expect(service.read(session.id)?.requests[0]?.status).toBe("accepted")
    await service.close()
    const second = testEngine()
    service = createExternalSessionService({
      engine: second.engine,
      database: path,
    })
    try {
      expect(service.read(session.id)).toMatchObject({
        history: "observed",
        session: {
          title: "Review",
          projectId: "project-one",
          binding: { engineSessionId: "opaque-external-session" },
        },
        requests: [{ status: "unknown" }],
      })
      expect(service.read(session.id)?.events.at(-1)?.event).toMatchObject({
        type: "turn.status",
        status: "disconnected",
      })
      expect(
        await service.send(session.id, { requestId: "one", text: "hello" }),
      ).toEqual({ status: "rejected", reason: "outcome_unknown" })
      expect(second.sends).toHaveLength(0)
      await service.send(session.id, {
        requestId: "two",
        text: "continue explicitly",
      })
      expect(second.bindings).toEqual([
        {
          appSessionId: session.id,
          cwd: "/project",
          engineSessionId: "opaque-external-session",
        },
      ])
      expect(
        service.read(session.id)?.events.map((event) => event.seq),
      ).toEqual([1, 2, 3, 4])
      using reader = openReadOnlySqliteDatabase(path)
      expect(listStoredExternalEngineIds(reader)).toEqual(["test-external"])
    } finally {
      await service.close()
    }
  })

  it("persists engine title patches and keeps an explicit local title", async () => {
    const path = await databasePath()
    const external = testEngine()
    const changes: string[] = []
    let service = createExternalSessionService({
      engine: external.engine,
      database: path,
      changed: (id, listChanged) => {
        if (listChanged) changes.push(id)
      },
    })
    const untitled = await service.create({ cwd: "/project" })
    const report = (fields: Record<string, unknown>) =>
      external.emit({
        type: "session.update",
        update: { sessionUpdate: "session_info_update", ...fields },
      })
    try {
      changes.length = 0
      report({ title: "First title" })
      report({ updatedAt: "2026-11-15T10:00:00Z" })
      expect(service.list()[0]?.title).toBe("First title")
      report({ title: null })
      expect(service.read(untitled.id)?.session.title).toBeUndefined()
      report({ title: "Second title" })
      expect(changes).toEqual([untitled.id, untitled.id, untitled.id])
      const named = await service.create({ cwd: "/project", title: "My title" })
      report({ title: "Suggested title" })
      await service.close()
      service = createExternalSessionService({
        engine: testEngine().engine,
        database: path,
      })
      expect(service.read(untitled.id)?.session.title).toBe("Second title")
      expect(service.read(named.id)?.session.title).toBe("My title")
    } finally {
      await service.close()
    }
  })

  it("fences a lost observation stream once and retires background tools and approvals on restart", async () => {
    const path = await databasePath()
    const external = testEngine()
    let service = createExternalSessionService({
      engine: external.engine,
      database: path,
    })
    try {
      const session = await service.create({ cwd: "/project" })
      external.emit({ type: "turn.background", turnId: "background" })
      external.emit({
        type: "session.update",
        turnId: "background",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tool",
          status: "in_progress",
        },
      })
      external.emit({
        type: "permission.requested",
        turnId: "background",
        requestId: "permission",
        description: "Read file",
        options: [{ id: "allow", label: "Allow" }],
      })
      for (let i = 0; i < 2; i++) {
        await service.close()
        service = createExternalSessionService({
          engine: testEngine().engine,
          database: path,
        })
        const snapshot = service.read(session.id)
        if (!snapshot) throw new Error("Missing session")
        expect(
          snapshot.events.filter(
            ({ event }) => event.type === "observation.ended",
          ),
        ).toHaveLength(1)
        const view = projectEngineSession({
          ...snapshot,
          session: {
            ...snapshot.session,
            cwd: "/project",
            engineId: external.engine.id,
          },
        })
        expect(view.permissions).toEqual([])
        expect(view.executionView.entries).toMatchObject([
          { kind: "tool", state: "interrupted" },
          { kind: "permission", state: "resolved" },
        ])
      }
    } finally {
      await service.close()
    }
  })

  it("persists send uncertainty and rejects changed or duplicate requests without a second side effect", async () => {
    const external = testEngine()
    const service = createExternalSessionService({
      engine: external.engine,
      database: ":memory:",
    })
    try {
      const session = await service.create({ cwd: "/project" })
      external.failNext()
      await expect(
        service.send(session.id, { requestId: "one", text: "hello" }),
      ).rejects.toThrow("Connection lost")
      expect(service.read(session.id)?.requests[0]?.status).toBe("unknown")
      expect(
        await service.send(session.id, { requestId: "one", text: "hello" }),
      ).toEqual({ status: "rejected", reason: "outcome_unknown" })
      expect(
        await service.send(session.id, { requestId: "one", text: "changed" }),
      ).toEqual({ status: "rejected", reason: "request_conflict" })
      expect(external.sends).toHaveLength(1)
    } finally {
      await service.close()
    }
  })

  it("records real terminal and permission resolution events and deduplicates concurrent admission", async () => {
    const external = testEngine()
    const notifications: string[] = []
    const service = createExternalSessionService({
      engine: external.engine,
      database: ":memory:",
      changed: (id) => notifications.push(id),
    })
    try {
      const session = await service.create({ cwd: "/project" })
      const terminalSnapshots: string[] = []
      service.subscribe(session.id, ({ event }) => {
        if (event.type === "turn.status" && event.status === "completed")
          terminalSnapshots.push(
            service.read(session.id)?.requests[0]?.status ?? "missing",
          )
      })
      const input = { requestId: "one", text: "hello" }
      const [a, b] = await Promise.all([
        service.send(session.id, input),
        service.send(session.id, input),
      ])
      expect(a).toEqual(b)
      expect(external.sends).toHaveLength(1)
      external.emit({
        type: "permission.requested",
        turnId: "turn-one",
        requestId: "permission-one",
        description: "command",
        options: [{ id: "deny-once", label: "Deny" }],
      })
      await service.respondPermission(session.id, {
        requestId: "permission-one",
        turnId: "turn-one",
        optionId: "deny-once",
      })
      external.emit({
        type: "turn.status",
        turnId: "turn-one",
        status: "completed",
        stopReason: "end_turn",
      })
      expect(service.read(session.id)?.requests[0]?.status).toBe("terminal")
      expect(
        service.read(session.id)?.events.map(({ event }) => event.type),
      ).toEqual([
        "input.submitted",
        "permission.requested",
        "permission.resolved",
        "turn.status",
      ])
      expect(notifications).toHaveLength(5)
      expect(terminalSnapshots).toEqual(["terminal"])
      expect(
        await service.send(session.id, { text: "hello", requestId: "one" }),
      ).toEqual({
        status: "accepted",
        turnId: "turn-one",
        replayed: true,
      })
    } finally {
      await service.close()
    }
  })

  it("keeps engine ownership isolated in a shared database", async () => {
    const path = await databasePath()
    const first = createExternalSessionService({
      engine: testEngine("one").engine,
      database: path,
    })
    const second = createExternalSessionService({
      engine: testEngine("two").engine,
      database: path,
    })
    try {
      const session = await first.create({ cwd: "/project" })
      expect(second.list()).toEqual([])
      expect(second.read(session.id)).toBeUndefined()
      await expect(
        second.send(session.id, { requestId: "x", text: "wrong engine" }),
      ).rejects.toThrow("not found")
      using reader = openReadOnlySqliteDatabase(path)
      expect(listStoredExternalEngineIds(reader)).toEqual(["one"])
    } finally {
      await first.close()
      await second.close()
    }
  })
  it("releases its journal even when the external process reports a shutdown error", async () => {
    const external = testEngine()
    external.engine.close = async () => {
      throw new Error("Shutdown failed")
    }
    const service = createExternalSessionService({
      engine: external.engine,
      database: await databasePath(),
    })
    await service.create({ cwd: "/project" })
    await expect(service.close()).rejects.toThrow("Shutdown failed")
    expect(() => service.list()).toThrow("closed")
    await service.close()
  })

  it("does not reconnect or admit a pending send once service shutdown starts", async () => {
    const pids: number[] = []
    const fixture = fileURLToPath(
      new URL("../fixtures/acp/agent.mjs", import.meta.url),
    )
    const engine = createAcpEngine({
      id: "fixture",
      command: process.execPath,
      args: [
        "--input-type=module",
        "-e",
        `process.stderr.write(String(process.pid) + "\\n"); await import(${JSON.stringify(fixture)});`,
      ],
      onStderr: (text) => {
        for (const value of text.trim().split("\n")) {
          if (/^\d+$/.test(value)) pids.push(Number(value))
        }
      },
    })
    const service = createExternalSessionService({
      engine,
      database: ":memory:",
    })
    try {
      const session = await service.create({ cwd: "/tmp" })
      const sending = service.send(session.id, {
        requestId: "shutdown",
        text: "cancel",
      })
      const rejected = expect(sending).rejects.toThrow("closed")
      const closing = service.close()
      await expect(service.create({ cwd: "/tmp" })).rejects.toThrow("closed")
      await expect(
        service.send(session.id, { requestId: "late", text: "hello" }),
      ).rejects.toThrow("closed")
      await expect(service.cancel(session.id, "turn")).rejects.toThrow("closed")
      await expect(
        service.respondPermission(session.id, {
          requestId: "permission",
          optionId: "allow",
        }),
      ).rejects.toThrow("closed")
      await closing
      await rejected
      expect(pids).toHaveLength(1)
      const pid = pids[0]
      if (pid === undefined) throw new Error("Missing fixture process ID")
      expect(() => process.kill(pid, 0)).toThrow(
        expect.objectContaining({ code: "ESRCH" }),
      )
    } finally {
      await service.close()
      await engine.close()
    }
  })

  it("settles an in-flight creation before closing its journal", async () => {
    const external = testEngine()
    const originalBind = external.engine.bind
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const barrier = new Promise<void>((resolve) => {
      release = resolve
    })
    external.engine.bind = async (input) => {
      entered()
      await barrier
      return originalBind(input)
    }
    const service = createExternalSessionService({
      engine: external.engine,
      database: ":memory:",
    })
    const creating = service.create({ cwd: "/project" })
    const rejected = expect(creating).rejects.toThrow("closed")
    await started
    let closed = false
    const closing = service.close().then(() => {
      closed = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(closed).toBe(false)
    release()
    await closing
    await rejected
    expect(() => service.list()).toThrow("closed")
  })
})

it("holds archive admission while preparing attachments and never dispatches after deletion starts", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-pending-archive-"))
  directories.push(root)
  const owner = await SessionDatabase.open(root)
  initializeAppStateDatabase(owner.connection, {
    rootDir: root,
    sessionStoreRoot: root,
  })
  const { store, sidebar } = await createSessionStorage(owner)
  const fixture = testEngine()
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  let prepared = false
  const service = createExternalSessionService({
    engine: fixture.engine,
    database: owner.connection,
    async prepareAttachments(_id, _request, attachments) {
      prepared = true
      started.resolve()
      await finish.promise
      return {
        attachments,
        rollback: async () => {
          prepared = false
        },
      }
    },
  })
  try {
    const { id } = await service.create({ cwd: "/project" })
    const content = createUserInput("one", [
      {
        name: "image.png",
        mediaType: "image/png",
        sizeBytes: 1,
        file: { rolloutId: id, path: "image.png" },
      },
    ])
    const sending = service.send(id, { requestId: "one", text: "one", content })
    await started.promise
    await expect(
      sidebar.update({ type: "session", sessionId: id, archived: true }),
    ).rejects.toThrow("active turn")
    const deleting = service.delete(id)
    finish.resolve()
    await expect(sending).rejects.toThrow("deleted")
    expect(await deleting).toBe(true)
    expect(fixture.sends).toEqual([])
    expect(prepared).toBe(false)
  } finally {
    finish.resolve()
    await service.close()
    await store.close()
    await owner.close()
  }
})

it("releases a reconnect completed during deletion without sending its waiting configuration", async () => {
  const fixture = testEngine()
  const reconnect = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let connected = false
  let configured = false
  const service = createExternalSessionService({
    database: await databasePath(),
    engine: {
      ...fixture.engine,
      async bind(input) {
        if (input.engineSessionId) {
          reconnect.resolve()
          await resume.promise
        }
        connected = true
        return fixture.engine.bind(input)
      },
      async configure() {
        configured = true
        return true
      },
      async releaseBinding() {
        connected = false
      },
    },
  })
  try {
    const { id } = await service.create({ cwd: "/project" })
    const configuring = service.configure(id, "mode", "auto")
    await reconnect.promise
    const deleting = service.delete(id)
    resume.resolve()
    await expect(configuring).rejects.toThrow("deleted")
    expect(await deleting).toBe(true)
    expect(connected).toBe(false)
    expect(configured).toBe(false)
  } finally {
    resume.resolve()
    await service.close()
  }
})
