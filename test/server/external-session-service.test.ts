import { DatabaseSync } from "node:sqlite"
import { SessionDatabase } from "../../src/core/session-database.ts"
import { createUserInput } from "../../src/protocol/user-input.ts"
import { externalWorkbenchSession } from "../../src/protocol/workbench.ts"
import { threadMessageSubmissionId } from "../../src/runtime/thread-message-identity.ts"
import { externalSessionCatalog } from "../../src/server/external-session-catalog.ts"
import { createSessionStorage } from "../../src/server/session-sidebar-store.ts"
import { initializeAppStateDatabase } from "../../src/server/session-state-import.ts"
import { projectEngineSession } from "../../src/shared/acp-execution-view.ts"
import { formatInputContext } from "../../src/shared/input-context.ts"
import { openReadOnlySqliteDatabase } from "../../src/kernel/sqlite.ts"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type {
  EngineHistoryAccess,
  EngineSessionChange,
} from "../../src/protocol/engine.ts"
import { initializeExternalSessionTables } from "../../src/server/external-session-schema.ts"
import { refreshExternalSearch } from "../../src/server/external-session-search.ts"
import { EngineHistory } from "../../src/server/engine-history.ts"
import { createAcpEngine } from "../../src/server/engines/acp/adapter.ts"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  type EngineAdapter,
  type EngineBinding,
  type EngineEvent,
  type EngineInput,
  EngineTimeoutError,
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
    projectId?: string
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
    async bind(input) {
      const { recordIntent, ...target } = input
      if (!target.engineSessionId) recordIntent?.()
      bindings.push(target)
      return {
        appSessionId: input.appSessionId,
        cwd: input.cwd,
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

  it("publishes a historical binding and its entire replay atomically, releasing failed acquisitions", async () => {
    const database = await databasePath()
    const { engine, bindings } = testEngine()
    const released: string[] = []
    let emit: ((event: EngineEvent) => void) | undefined
    engine.attachSession = async (input) => ({ ...input, engineId: engine.id })
    engine.releaseBinding = async (binding) => {
      released.push(binding.appSessionId)
      emit?.({ type: "turn.background", turnId: "cleanup" })
    }
    engine.subscribe = (_binding, listen) => {
      emit = listen
      for (const text of ["one", "two"])
        listen({
          type: "session.update",
          replayed: true,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          },
        })
      return () => {}
    }
    using observer = new DatabaseSync(database)
    const visible: number[] = []
    const service = createExternalSessionService({
      database,
      engine,
      publish: ({ sessionId }) => {
        visible.push(
          observer
            .prepare("SELECT seq FROM external_events WHERE session_id=?")
            .all(sessionId).length,
        )
      },
    })
    const remote = {
      engineSessionId: "remote",
      cwd: "/project",
      title: "From list",
    }
    try {
      observer.exec(
        "CREATE TRIGGER fail_replay BEFORE INSERT ON external_events WHEN NEW.seq=2 BEGIN SELECT RAISE(ABORT, 'replay failure'); END",
      )
      await expect(service.openHistory(remote)).rejects.toThrow(
        "replay failure",
      )
      expect(service.list()).toEqual([])
      expect(observer.prepare("SELECT seq FROM external_events").all()).toEqual(
        [],
      )
      expect(visible).toEqual([])
      expect(released).toHaveLength(1)
      observer.exec("DROP TRIGGER fail_replay")
      const first = await service.openHistory(remote)
      expect(visible).toEqual([2])
      expect(service.read(first.id)).toMatchObject({
        events: [{ seq: 1 }, { seq: 2 }],
        session: { title: "From list" },
      })
      await expect(
        service.openHistory({ ...remote, cwd: "/another" }),
      ).rejects.toThrow("different working directory")
      expect(bindings).toEqual([])
    } finally {
      await service.close()
    }
  })

  it("commits one local conversation when independent service handles acquire the same remote history concurrently", async () => {
    const database = await databasePath()
    const ready = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const attached: string[] = []
    const detached: string[] = []
    function competingService() {
      const { engine } = testEngine()
      engine.attachSession = async (input) => {
        attached.push(input.appSessionId)
        if (attached.length === 2) ready.resolve()
        await release.promise
        return { ...input, engineId: engine.id }
      }
      engine.releaseBinding = async (binding) => {
        detached.push(binding.appSessionId)
      }
      return createExternalSessionService({ engine, database })
    }
    const first = competingService()
    const second = competingService()
    try {
      const input = { engineSessionId: "remote", cwd: "/project" }
      const a = first.openHistory(input)
      const b = second.openHistory(input)
      await ready.promise
      await expect(
        first.openHistory({ ...input, cwd: "/unrelated" }),
      ).rejects.toThrow("different working directory")
      release.resolve()
      const [one, two] = await Promise.all([a, b])
      expect(one.id).toBe(two.id)
      expect(first.list().map(({ id }) => id)).toEqual([one.id])
      expect(detached).toEqual(attached.filter((id) => id !== one.id))
    } finally {
      release.resolve()
      await first.close()
      await second.close()
    }
  })

  it("rejects missing workspaces for first takeover and invalidates catalog handles on local removal", async () => {
    const database = await databasePath()
    const { engine } = testEngine()
    let cwd = join(database, "missing")
    engine.listSessions = async () => ({
      historyAccess: "load",
      sessions: [{ engineSessionId: "opaque-external-session", cwd }],
    })
    const service = createExternalSessionService({
      database,
      engine,
      removed: (binding) => catalog.forget(binding.engineSessionId),
    })
    const catalog = new EngineHistory(engine, service)
    try {
      const entry = (await catalog.list()).sessions[0]
      if (!entry) throw new Error("Missing catalog entry")
      await expect(catalog.open(entry.historyId)).rejects.toThrow(
        "Restore the original working directory",
      )
      const local = await service.create({ cwd })
      expect(await catalog.open(entry.historyId)).toBe(local.id)
      // A handle can predate a locally created binding and never be opened or
      // annotated. Deleting the binding invalidates that old handle too.
      await service.delete(local.id)
      const unseen = (await catalog.list()).sessions[0]
      if (!unseen) throw new Error("Missing catalog entry")
      const second = await service.create({ cwd })
      await service.delete(second.id)
      await expect(catalog.open(unseen.historyId)).rejects.toThrow("Refresh")
      const old = (await catalog.list()).sessions[0]
      if (!old) throw new Error("Missing catalog entry")
      cwd = join(database, "moved")
      await catalog.list()
      await expect(catalog.open(old.historyId)).rejects.toThrow("Refresh")
    } finally {
      await service.close()
    }
  })

  it("uses each catalog handle's negotiated history access across unrelated engine handshakes", async () => {
    const fixture = testEngine()
    let access: EngineHistoryAccess = "list"
    let latestLoad = true
    const engine: EngineAdapter = {
      ...fixture.engine,
      get capabilities() {
        return {
          ...fixture.engine.capabilities,
          list: true,
          resume: false,
          load: latestLoad,
        }
      },
      async listSessions() {
        return {
          historyAccess: access,
          sessions: [
            { engineSessionId: "opaque-external-session", cwd: tmpdir() },
          ],
        }
      },
      async attachSession(input) {
        return { ...input, engineId: fixture.engine.id }
      },
    }
    const service = createExternalSessionService({
      engine,
      database: ":memory:",
    })
    const catalog = new EngineHistory(engine, service)
    try {
      const page = await catalog.list()
      expect(page.historyAccess).toBe("list")
      const row = page.sessions[0]
      if (!row) throw new Error("Missing catalog entry")
      await expect(catalog.open(row.historyId)).rejects.toThrow(
        "cannot load or resume",
      )
      const local = await service.create({ cwd: row.cwd })
      expect(await catalog.open(row.historyId)).toBe(local.id)
      await service.delete(local.id)

      access = "load"
      const next = await catalog.list()
      expect(next.historyAccess).toBe("load")
      latestLoad = false
      await expect(catalog.open(row.historyId)).rejects.toThrow("Refresh")
      const updated = next.sessions[0]
      if (!updated) throw new Error("Missing catalog entry")
      const imported = await catalog.open(updated.historyId)
      expect(service.read(imported)?.session.binding.engineSessionId).toBe(
        "opaque-external-session",
      )
    } finally {
      await service.close()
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
      expect(service.summary(id).activity?.status).toBe("background")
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
      expect(service.summary(id).activity?.status).toBe("running")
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
      expect(service.summary(id).activity?.status).toBe("background")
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
          projectId: "project-one",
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

  it("keeps sidebar recency at the last local user send through replay and restart", async () => {
    const path = await databasePath()
    const root = dirname(path)
    using db = new DatabaseSync(path)
    initializeAppStateDatabase(db, { rootDir: root, sessionStoreRoot: root })
    const fixture = testEngine()
    const live: EngineSessionChange[] = []
    let service = createExternalSessionService({
      engine: fixture.engine,
      database: db,
      publish: (change) => live.push(change),
    })
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000)
    try {
      const { id } = await service.create({ cwd: "/project" })
      clock.mockReturnValue(2000)
      fixture.emit({
        type: "input.submitted",
        requestId: "imported",
        turnId: "past",
        text: "Historical prompt",
      })
      expect(service.summary(id).sidebarAt).toBe(1000)
      clock.mockReturnValue(3000)
      await service.send(id, { requestId: "one", text: "hello" })
      expect(live.at(-1)?.session?.sidebarAt).toBe(3000)
      clock.mockReturnValue(4000)
      const message = await service.send(id, {
        requestId: threadMessageSubmissionId("other", id, "two"),
        text: "From another session",
      })
      expect(message.status).toBe("accepted")
      fixture.emit({
        type: "session.update",
        update: { sessionUpdate: "session_info_update", title: "New title" },
      })
      expect(live.at(-1)?.session).toMatchObject({
        sidebarAt: 3000,
        updatedAt: 4000,
      })
      clock.mockReturnValue(4500)
      const newer = await service.create({ cwd: "/project" })
      await service.close()
      clock.mockReturnValue(5000)
      service = createExternalSessionService({
        engine: testEngine().engine,
        database: path,
      })
      const catalog = externalSessionCatalog(db)
      expect(catalog.map((row) => row.id)).toEqual([newer.id, id])
      const row = catalog[1]
      if (!row) throw new Error("Missing external session")
      expect(externalWorkbenchSession(row)).toMatchObject({
        sidebarAt: "1970-01-01T00:00:03.000Z",
        updatedAt: "1970-01-01T00:00:05.000Z",
        revision: service.cursor(id),
      })
    } finally {
      clock.mockRestore()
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
        expect(service.summary(session.id).activity?.status).toBe("idle")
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

  it("never sends a guarded prompt into a desktop turn or after its steering target ends", async () => {
    const { engine, emit, sends } = testEngine()
    engine.canSteer = () => true
    const service = createExternalSessionService({ engine, database: ":memory:" })
    try {
      const { id } = await service.create({ cwd: "/project" })
      const turnId = "desktop"
      emit({ type: "turn.status", turnId, status: "running" })
      const input = { requestId: "channel", text: "Continue" }
      await expect(
        service.send(id, input, { expectedTurnId: undefined }),
      ).resolves.toMatchObject({ status: "rejected", reason: "session_busy" })
      const dispatch = engine.send
      engine.send = async (binding, prompt, beforeDispatch) => {
        emit({ type: "turn.status", turnId, status: "completed" })
        return beforeDispatch?.() ?? dispatch(binding, prompt)
      }
      await expect(
        service.send(id, input, { expectedTurnId: turnId }),
      ).resolves.toMatchObject({ status: "rejected", reason: "session_busy" })
      expect(service.summary(id).activity?.status).toBe("idle")
      expect(sends).toEqual([])
    } finally {
      await service.close()
    }
  })

  it("publishes and replays only queue edits after an older snapshot, including a restart pause", async () => {
    const database = await databasePath()
    const external = testEngine()
    const live: EngineSessionChange[] = []
    const publish = (change: EngineSessionChange) => live.push(change)
    let service = createExternalSessionService({
      database,
      engine: external.engine,
      publish,
    })
    try {
      const { id } = await service.create({ cwd: "/project" })
      external.emit({ type: "turn.status", turnId: "turn", status: "running" })
      const text = "unchanged draft ".repeat(1024)
      const first = await service.send(id, { requestId: "first", text })
      if (first.status !== "queued") throw new Error("Expected queued input")
      const snapshot = service.read(id)?.queue
      if (!snapshot) throw new Error("Expected queue snapshot")
      const cursor = service.cursor(id)
      // Simulate the last full snapshot written by a previous release.
      using writer = new DatabaseSync(database)
      writer
        .prepare(
          "UPDATE external_changes SET queue=? WHERE session_id=? AND seq=?",
        )
        .run(JSON.stringify(snapshot), id, cursor)
      const second = await service.send(id, { requestId: "next", text: "old" })
      if (second.status !== "queued") throw new Error("Expected queued input")
      const { queueId } = second
      const queueIds = [queueId, first.queueId]
      await service.queue(id, { action: "reorder", queueIds })
      await service.queue(id, { action: "update", queueId, text: "new" })
      await service.queue(id, { action: "cancel", queueId })
      await service.close()
      service = createExternalSessionService({
        database,
        engine: testEngine().engine,
        publish,
      })
      const [legacy, ...changes] = service.changes(id, cursor - 1).changes
      expect(legacy?.queue).toEqual(snapshot)
      expect(changes).toEqual(live.filter((change) => change.seq > cursor))
      expect(JSON.stringify(changes)).not.toContain(text)
      const item = {
        id: queueId,
        requestId: "next",
        createdAt: expect.any(Number),
      }
      expect(changes.map((change) => change.queueDelta)).toEqual([
        {
          op: "upsert",
          item: { ...item, text: "old" },
          index: 1,
          paused: false,
        },
        { op: "reorder", queueIds, paused: false },
        {
          op: "upsert",
          item: { ...item, text: "new" },
          index: 0,
          paused: false,
        },
        { op: "remove", queueId, paused: false },
        { op: "state", paused: true },
      ])
      const rows = writer
        .prepare(
          "SELECT queue FROM external_changes WHERE session_id=? AND seq>? ORDER BY seq",
        )
        .all(id, cursor)
      expect(rows.map(({ queue }) => JSON.parse(String(queue)))).toEqual(
        changes.map((change) => change.queueDelta),
      )
      expect(service.read(id)?.queue).toEqual({ ...snapshot, paused: true })
    } finally {
      await service.close()
    }
  })

  it("reports the edited prompt after a lost queue dispatch and retains its original retry identity across restart", async () => {
    const database = await databasePath()
    const external = testEngine()
    const live: EngineSessionChange[] = []
    let service = createExternalSessionService({
      database,
      engine: external.engine,
      publish: (change) => live.push(change),
    })
    try {
      const { id } = await service.create({ cwd: "/project" })
      const cursor = service.cursor(id)
      const original = { requestId: "one", text: "original" }
      const queued = await service.send(id, original, "queue")
      if (queued.status !== "queued") throw new Error("Missing queued input")
      const { queueId } = queued
      const content = createUserInput("edited")
      const edited = { requestId: "one", text: content.text, content }
      await service.queue(id, {
        action: "update",
        queueId,
        text: content.text,
        content,
      })
      external.failNext()
      await expect(
        service.queue(id, { action: "start", queueId }),
      ).rejects.toThrow("Connection lost")
      expect(external.sends).toEqual([edited])
      const receipts = live.flatMap((change) => change.receipts ?? [])
      expect(receipts).toEqual([
        { requestId: "one", status: "queued", queueId, input: original },
        { requestId: "one", status: "pending", input: edited },
        {
          requestId: "one",
          status: "unknown",
          reason: "Connection lost after write",
          input: edited,
        },
      ])
      await service.close()
      const next = testEngine()
      service = createExternalSessionService({ database, engine: next.engine })
      const saved = service.read(id)
      if (!saved) throw new Error("Missing session")
      expect(saved.queue).toBeUndefined()
      expect(
        projectEngineSession({ ...saved, session: service.summary(id) })
          .uncertain,
      ).toEqual([receipts.at(-1)])
      expect(service.changes(id, cursor).changes).toEqual(
        live.filter((change) => change.seq > cursor),
      )
      expect(await service.send(id, original)).toEqual({
        status: "rejected",
        reason: "outcome_unknown",
      })
      expect(await service.send(id, edited)).toEqual({
        status: "rejected",
        reason: "request_conflict",
      })
      expect(next.sends).toHaveLength(0)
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

  it("notifies only the live final reply and expires unanswered approvals when a turn fails", async () => {
    const external = testEngine()
    const notices: unknown[] = []
    const service = createExternalSessionService({
      engine: external.engine,
      database: ":memory:",
      completed: (event) => notices.push(event),
      attention: (event) => notices.push(event),
    })
    try {
      const { id } = await service.create({ cwd: "/project" })
      const target = { engineId: external.engine.id, sessionId: id }
      const emit = external.emit
      const turnId = "first"
      emit({ type: "turn.status", turnId, status: "running" })
      const delta = { type: "message.delta", turnId } as const
      emit({ ...delta, channel: "assistant", text: "Checking…" })
      emit({ ...delta, channel: "reasoning", text: "Private" })
      emit({ ...delta, channel: "assistant", text: "Result" })
      emit({
        type: "session.update",
        replayed: true,
        turnId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Old answer" },
        },
      })
      emit({
        type: "turn.status",
        turnId,
        status: "completed",
        stopReason: "max_tokens",
      })
      emit({ type: "turn.status", turnId, status: "completed" })
      emit({ type: "turn.status", turnId: "next", status: "running" })
      const request = { turnId: "next", requestId: "pending" }
      emit({
        ...request,
        type: "permission.requested",
        description: "Command: echo secret",
        options: [{ id: "deny", label: "Deny" }],
      })
      emit({
        type: "turn.status",
        turnId: "next",
        status: "failed",
        message: "Timeout",
      })
      expect(notices).toEqual([
        { ...target, turnId, reason: "truncated", preview: "Result" },
        {
          ...target,
          ...request,
          kind: "approval",
          action: "command_execution",
        },
        { ...target, ...request, kind: "resolved" },
        { ...target, turnId: "next", kind: "failed", preview: "Timeout" },
      ])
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

  it("withdraws an ACP approval while the engine is still finishing cancellation", async () => {
    const database = await databasePath()
    const cwd = dirname(database)
    const gate = join(cwd, "finish-cancel")
    const service = createExternalSessionService({
      database,
      engine: createAcpEngine({
        id: "fixture",
        command: process.execPath,
        args: [
          fileURLToPath(new URL("../fixtures/acp/agent.mjs", import.meta.url)),
        ],
        env: { ACP_CANCEL_GATE: gate },
      }),
    })
    try {
      const { id } = await service.create({ cwd })
      const turn = await service.send(id, {
        requestId: "request",
        text: "cancel-permission",
      })
      if (turn.status !== "accepted") throw new Error("Turn not accepted")
      await expect
        .poll(() => service.summary(id).activity?.status)
        .toBe("waiting_approval")
      await service.cancel(id, turn.turnId)
      expect(service.summary(id).activity).toEqual({
        status: "running",
        activeTurnId: turn.turnId,
        pendingApprovalCount: 0,
      })
      const snapshot = service.read(id)
      if (!snapshot) throw new Error("Missing session")
      const view = projectEngineSession({
        ...snapshot,
        session: { ...snapshot.session, cwd, engineId: "fixture" },
      })
      expect(view.permissions).toEqual([])
      expect(view.executionView.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "tool", state: "interrupted" }),
          expect.objectContaining({
            kind: "permission",
            state: "resolved",
            behavior: "aborted",
          }),
        ]),
      )
      await writeFile(gate, "")
      await expect.poll(() => service.summary(id).activity?.status).toBe("idle")
    } finally {
      await writeFile(gate, "")
      await service.close()
    }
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

it("hands off finished turns within the UTF-8 budget and keeps uncertain inputs private across restart", async () => {
  const external = testEngine()
  const file = await databasePath()
  let service = createExternalSessionService({
    engine: external.engine,
    database: file,
  })
  try {
    const parent = await service.create({ cwd: "/project" })
    await service.send(parent.id, { requestId: "bad", text: "Run the build" })
    external.emit({
      type: "turn.status",
      turnId: "turn-bad",
      status: "failed",
      message: "Build failed",
    })
    // Each item fits on its own. Together they exceed 64 KiB in UTF-8.
    const question = "问".repeat(21_000)
    await service.send(parent.id, { requestId: "completed", text: question })
    external.emit({
      type: "message.delta",
      turnId: "turn-completed",
      channel: "assistant",
      text: "烧".repeat(1_000),
    })
    external.emit({
      type: "turn.status",
      turnId: "turn-completed",
      status: "completed",
    })
    await service.send(parent.id, {
      requestId: "running",
      text: "running secret",
    })
    const child = await service.createSideChat(parent.id, "child")
    const seed = child.inheritedContext?.summary ?? ""
    expect(seed).toContain("Run the build")
    expect(seed).toContain("Build failed")
    expect(seed).toContain(question)
    expect(seed).not.toContain("烧")
    expect(seed).not.toContain("running secret")
    expect(Buffer.byteLength(seed)).toBeLessThanOrEqual(64 * 1024)
    expect(child.inheritedContext?.omittedItemIds).toHaveLength(1)
    await service.close()
    service = createExternalSessionService({
      engine: testEngine().engine,
      database: file,
    })
    expect((await service.createSideChat(parent.id, "child")).id).toBe(child.id)
    const later = await service.createSideChat(parent.id, "after-restart")
    expect(later.inheritedContext?.summary).toBe(seed)
    expect(later.inheritedContext?.omittedItemIds).toEqual(
      child.inheritedContext?.omittedItemIds,
    )
    await expect(service.delete(parent.id)).rejects.toThrow("Cannot confirm")
    expect(
      service
        .list()
        .map((session) => session.id)
        .sort(),
    ).toEqual([parent.id, child.id, later.id].sort())
  } finally {
    await service.close()
  }
})

it("shows the authored prompt once in the transcript and search after a promoted ACP conversation replays its quoted input", async () => {
  const external = testEngine()
  const database = new DatabaseSync(":memory:")
  initializeExternalSessionTables(database)
  const service = createExternalSessionService({
    engine: external.engine,
    database,
  })
  try {
    const parent = await service.create({ cwd: "/project" })
    const child = await service.createSideChat(parent.id, "child")
    const content = createUserInput(
      "Explain this",
      [],
      [],
      [
        {
          id: "quote",
          text: "quoted-context-only",
          source: { kind: "file", label: "README", path: "README.md" },
        },
      ],
    )
    const original = { requestId: "quoted", text: "old draft" }
    const queued = await service.send(child.id, original, "queue")
    if (queued.status !== "queued") throw new Error("Missing queued input")
    await service.queue(child.id, {
      action: "update",
      queueId: queued.queueId,
      text: content.text,
      content,
    })
    await service.queue(child.id, { action: "start", queueId: queued.queueId })
    const prefix = external.sends.at(-1)?.sidePromptPrefix
    if (!prefix) throw new Error("Expected side chat context on the wire")
    expect(prefix).not.toContain("quoted-context-only")
    expect(external.sends.at(-1)?.content?.references).toEqual(
      content.references,
    )
    external.emit({
      type: "message.delta",
      turnId: "turn-quoted",
      channel: "assistant",
      text: "An answer",
    })
    external.emit({
      type: "turn.status",
      turnId: "turn-quoted",
      status: "completed",
    })
    external.emit({
      type: "session.update",
      update: {
        sessionUpdate: "session_info_update",
        title: "Explanation of quoted text",
      },
    })
    expect(service.list(parent.id)[0]?.sideActivity?.title).toBe(
      "Explanation of quoted text",
    )
    service.promote(child.id)
    // An ACP load response need not provide stable remote message IDs and may
    // split our context and the authored text across multiple update frames.
    const serializedContext = formatInputContext(content.references ?? [])
    for (const [channel, text] of [
      ["user_message_chunk", prefix.slice(0, 28)],
      ["user_message_chunk", prefix.slice(28)],
      ["user_message_chunk", content.text],
      ["user_message_chunk", serializedContext],
      ["agent_message_chunk", "An answer"],
    ]) {
      external.emit({
        type: "session.update",
        replayed: true,
        update: { sessionUpdate: channel, content: { type: "text", text } },
      })
      refreshExternalSearch(database)
    }
    external.emit({
      type: "session.update",
      update: { sessionUpdate: "session_initialized", replayedUpdateCount: 5 },
    })
    const indexed = database
      .prepare(`SELECT text FROM external_search_messages
      WHERE session_id=? AND role LIKE 'user:%'`)
      .all(child.id)
    expect(indexed.map((row) => row.text)).toEqual([
      "Explain this",
      "Explain this",
    ])
    const saved = service.read(child.id)
    if (!saved) throw new Error("Missing promoted session")
    expect(saved.requests[0]).toMatchObject({
      status: "terminal",
      input: { text: "Explain this", content },
    })
    expect(await service.send(child.id, original)).toEqual({
      status: "accepted",
      turnId: "turn-quoted",
      replayed: true,
    })
    expect(external.sends).toHaveLength(1)
    const entries = projectEngineSession({
      ...saved,
      session: { ...service.summary(child.id), ...saved.session },
    }).executionView.entries
    expect(
      entries
        .filter((entry) => entry.kind === "user_input")
        .map((entry) => entry.content),
    ).toEqual([content])
    expect(
      entries
        .filter((entry) => entry.kind === "assistant")
        .map((entry) => entry.text),
    ).toEqual(["An answer"])
  } finally {
    await service.close()
    database.close()
  }
})

it("reconciles main-session excerpt replay without duplicating turns or polluting search", async () => {
  const database = new DatabaseSync(":memory:")
  initializeExternalSessionTables(database)
  const external = testEngine()
  const service = createExternalSessionService({
    engine: external.engine,
    database,
  })
  try {
    const session = await service.create({ cwd: "/project" })
    const content = createUserInput(
      "Explain this",
      [],
      [],
      [
        {
          id: "quote-main",
          text: "quoted-main-only",
          comment: "Check edge cases",
          source: { kind: "file", label: "README.md", path: "README.md" },
        },
      ],
    )
    const sent = await service.send(session.id, {
      requestId: "main-quoted",
      text: content.text,
      content,
    })
    if (sent.status !== "accepted") throw new Error("Expected accepted input")
    external.emit({
      type: "message.delta",
      turnId: sent.turnId,
      channel: "assistant",
      text: "Main answer",
    })
    external.emit({
      type: "turn.status",
      turnId: sent.turnId,
      status: "completed",
    })
    const serializedContext = formatInputContext(content.references ?? [])
    for (const [channel, text] of [
      ["user_message_chunk", content.text],
      ["user_message_chunk", serializedContext],
      ["agent_message_chunk", "Main answer"],
    ]) {
      external.emit({
        type: "session.update",
        replayed: true,
        update: { sessionUpdate: channel, content: { type: "text", text } },
      })
      refreshExternalSearch(database)
    }
    external.emit({
      type: "session.update",
      update: { sessionUpdate: "session_initialized", replayedUpdateCount: 3 },
    })
    const indexed = database
      .prepare(`SELECT text FROM external_search_messages
      WHERE session_id=? AND role LIKE 'user:%'`)
      .all(session.id)
    expect(indexed.map((row) => row.text)).toEqual([
      "Explain this",
      "Explain this",
    ])
    const saved = service.read(session.id)
    if (!saved) throw new Error("Missing saved main session")
    const entries = projectEngineSession({
      ...saved,
      session: { ...service.summary(session.id), ...saved.session },
    }).executionView.entries
    expect(
      entries
        .filter((entry) => entry.kind === "user_input")
        .map((entry) => ({
          text: entry.text,
          content: entry.content,
          contextAttachments: entry.contextAttachments,
        })),
    ).toEqual([
      {
        text: "Explain this",
        content,
        contextAttachments: content.references,
      },
    ])
  } finally {
    await service.close()
    database.close()
  }
})

it.each([
  "unanswered input",
  "partial replay",
])("inherits only answered ACP history when a native fork would include %s", async (tail) => {
  const external = testEngine()
  const bind = external.engine.bind
  external.engine.attachSession = bind
  external.engine.bind = async (input) => {
    const source = input.forkSource?.()
    const binding = await bind(input)
    return source ? { ...binding, forked: true } : binding
  }
  const service = createExternalSessionService({
    engine: external.engine,
    database: ":memory:",
  })
  try {
    const parent = await service.openHistory({
      cwd: "/project",
      engineSessionId: "history",
    })
    const replay = (channel: string, text: string) => {
      external.emit({
        type: "session.update",
        replayed: true,
        update: { sessionUpdate: channel, content: { type: "text", text } },
      })
    }
    replay("user_message_chunk", "Remember the code.")
    replay("agent_message_chunk", "The code is COPPER.")
    if (tail === "unanswered input")
      replay("user_message_chunk", "This unanswered draft should stay private.")
    external.emit({
      type: "session.update",
      update: { sessionUpdate: "session_initialized" },
    })
    if (tail === "partial replay")
      replay("agent_message_chunk", "Incomplete next replay.")
    const child = await service.createSideChat(parent.id, "receipt")
    expect(child.inheritedContext).toEqual({
      sourceSessionId: parent.id,
      throughSeq: 4,
      summary: "user: Remember the code.\n\nassistant: The code is COPPER.",
    })
  } finally {
    await service.close()
  }
})

it("acknowledges unknown receipts explicitly and auto-acknowledges interrupted turns on next accepted send", async () => {
  const database = await databasePath()
  const changes: EngineSessionChange[] = []
  const first = testEngine()
  const service = createExternalSessionService({
    engine: first.engine,
    database,
    publish: (change) => changes.push(change),
  })
  let sessionId: string
  try {
    const created = await service.create({ cwd: "/project" })
    sessionId = created.id
    await service.send(sessionId, {
      requestId: "req_1",
      text: "Interrupted turn",
    })
  } finally {
    await service.close()
  }

  // Reopen the store to mark the unfinished accepted turn as unknown (with turnId).
  const second = testEngine()
  const reopened = createExternalSessionService({
    engine: second.engine,
    database,
    publish: (change) => changes.push(change),
  })
  try {
    const before = reopened.read(sessionId)
    expect(before?.requests).toMatchObject([
      { requestId: "req_1", status: "unknown", turnId: "turn-req_1" },
    ])
    expect(before?.requests[0]?.acknowledged).toBeUndefined()

    // Sending a subsequent prompt automatically retires the prior interrupted turn's notice.
    await reopened.send(sessionId, {
      requestId: "req_2",
      text: "Follow up turn",
    })
    const afterFollowUp = reopened.read(sessionId)
    expect(afterFollowUp?.requests).toMatchObject([
      {
        requestId: "req_1",
        status: "unknown",
        turnId: "turn-req_1",
        acknowledged: true,
      },
      { requestId: "req_2", status: "accepted" },
    ])
    expect(reopened.acknowledgeRequest(sessionId, "req_1")).toBe(false)
  } finally {
    await reopened.close()
  }

  // Reopen again: req_2 became unknown; explicit acknowledgeRequest persists across restart.
  const third = testEngine()
  const reopenedAgain = createExternalSessionService({
    engine: third.engine,
    database,
    publish: (change) => changes.push(change),
  })
  try {
    const beforeAckCount = changes.length
    expect(reopenedAgain.acknowledgeRequest(sessionId, "req_2")).toBe(true)
    expect(changes.slice(beforeAckCount)).toMatchObject([
      {
        sessionId,
        receipts: [{ requestId: "req_2", status: "unknown", acknowledged: true }],
      },
    ])
    expect(
      reopenedAgain
        .read(sessionId)
        ?.requests.find((entry) => entry.requestId === "req_2"),
    ).toMatchObject({ status: "unknown", acknowledged: true })
  } finally {
    await reopenedAgain.close()
  }

  const fourth = testEngine()
  const verified = createExternalSessionService({
    engine: fourth.engine,
    database,
  })
  try {
    expect(
      verified
        .read(sessionId)
        ?.requests.every(
          (entry) => entry.status !== "unknown" || entry.acknowledged === true,
        ),
    ).toBe(true)
  } finally {
    await verified.close()
  }
})

it("clears uncommitted creation intent so a timed-out bind or initial configure can be retried with the same requestId", async () => {
  const database = await databasePath()
  const fixture = testEngine()
  let bindAttempts = 0
  let configureAttempts = 0
  const released: Array<{ appSessionId: string; destroy: boolean }> = []
  fixture.engine.bind = async (input) => {
    bindAttempts += 1
    if (!input.engineSessionId) input.recordIntent?.()
    if (bindAttempts === 1)
      throw new EngineTimeoutError(
        "ACP session/new timed out. Its outcome is unknown.",
      )
    return {
      appSessionId: input.appSessionId,
      cwd: input.cwd,
      engineId: fixture.engine.id,
      engineSessionId: `external-${bindAttempts}`,
    }
  }
  fixture.engine.configure = async () => {
    configureAttempts += 1
    if (configureAttempts === 1)
      throw new EngineTimeoutError(
        "ACP session/set_config_option timed out. Its outcome is unknown.",
      )
    return true
  }
  fixture.engine.releaseBinding = async (binding, destroy = false) => {
    released.push({ appSessionId: binding.appSessionId, destroy })
  }
  const service = createExternalSessionService({
    database,
    engine: fixture.engine,
  })
  try {
    await expect(
      service.create({ cwd: "/project", requestId: "req-bind-timeout" }),
    ).rejects.toThrow(EngineTimeoutError)
    expect(service.list()).toEqual([])

    const afterBindRetry = await service.create({
      cwd: "/project",
      requestId: "req-bind-timeout",
    })
    expect(afterBindRetry.binding.engineSessionId).toBe("external-2")

    await expect(
      service.create({
        cwd: "/project",
        requestId: "req-config-timeout",
        config: [{ configId: "thought_level", value: "deep", explicit: true }],
      }),
    ).rejects.toThrow(EngineTimeoutError)
    expect(released).toEqual([
      expect.objectContaining({ destroy: false }),
    ])
    expect(service.list().map((entry) => entry.id)).toEqual([afterBindRetry.id])

    const afterConfigRetry = await service.create({
      cwd: "/project",
      requestId: "req-config-timeout",
      config: [{ configId: "thought_level", value: "deep", explicit: true }],
    })
    expect(afterConfigRetry.binding.engineSessionId).toBe("external-4")
  } finally {
    await service.close()
  }
})
