import { projectEngineSession } from "../../src/shared/acp-execution-view.ts"
import { createUserInput } from "../../src/protocol/user-input.ts"
import { openReadOnlySqliteDatabase } from "../../src/kernel/sqlite.ts"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { createAcpEngine } from "../../src/server/engines/acp/adapter.ts"
import { afterEach, describe, expect, it } from "vitest"
import type {
  EngineAdapter,
  EngineBinding,
  EngineEvent,
  EngineInput,
} from "../../src/server/engines/engine.ts"
import {
  externalSessionSummary,
  listStoredExternalEngineIds,
} from "../../src/server/external-session-journal.ts"
import { createExternalSessionService } from "../../src/server/external-session-service.ts"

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
  it.each([
    "main",
    "side",
  ] as const)("keeps the last successful %s completion in the catalog after a failed reply and restart", async (placement) => {
    const path = await databasePath()
    const external = testEngine()
    const invalidated: string[] = []
    let service = createExternalSessionService({
      engine: external.engine,
      database: path,
      changed: (id, listChanged) => {
        if (listChanged) invalidated.push(id)
      },
    })
    try {
      const parent = await service.create({ cwd: "/project" })
      const session =
        placement === "main"
          ? parent
          : await service.createSideChat(parent.id, "side")
      await service.send(session.id, {
        requestId: "first",
        text: "First question",
      })
      invalidated.length = 0
      external.emit({
        type: "message.delta",
        turnId: "turn-first",
        channel: "assistant",
        text: "First answer",
      })
      expect(invalidated).toEqual([])
      external.emit({
        type: "turn.status",
        turnId: "turn-first",
        status: "completed",
      })
      expect(invalidated).toEqual([parent.id])
      await service.send(session.id, {
        requestId: "second",
        text: "Second question",
      })
      external.emit({
        type: "turn.status",
        turnId: "turn-second",
        status: "failed",
      })

      await service.close()
      service = createExternalSessionService({
        engine: testEngine().engine,
        database: path,
      })
      const persisted = service.list().find((row) => row.id === session.id)
      expect(persisted?.latestCompletionSeq).toBe(3)
      if (placement === "side")
        expect(persisted?.sideActivity).toMatchObject({
          latestCompletionSeq: 3,
          lastTurnStatus: "failed",
        })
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

it("keeps failed and uncertain execution out of inherited context, bounds UTF-8 and retains the family if cancellation cannot be confirmed", async () => {
  const external = testEngine()
  const file = await databasePath()
  let service = createExternalSessionService({
    engine: external.engine,
    database: file,
  })
  try {
    const parent = await service.create({ cwd: "/project" })
    await service.send(parent.id, { requestId: "bad", text: "failed secret" })
    external.emit({ type: "turn.status", turnId: "turn-bad", status: "failed" })
    await service.send(parent.id, { requestId: "completed", text: "Question" })
    external.emit({
      type: "message.delta",
      turnId: "turn-completed",
      channel: "assistant",
      text: "烧".repeat(8000),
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
    expect(seed).toMatch(/^assistant: 烧+$/u)
    expect(Buffer.byteLength(seed)).toBeLessThanOrEqual(18 * 1024)
    await service.close()
    service = createExternalSessionService({
      engine: testEngine().engine,
      database: file,
    })
    expect((await service.createSideChat(parent.id, "child")).id).toBe(child.id)
    await expect(service.delete(parent.id)).rejects.toThrow("Cannot confirm")
    expect(
      service
        .list()
        .map((session) => session.id)
        .sort(),
    ).toEqual([parent.id, child.id].sort())
  } finally {
    await service.close()
  }
})

it("shows the authored prompt once on ACP load after promotion, including quotes on a text-only agent", async () => {
  const external = testEngine()
  const service = createExternalSessionService({
    engine: external.engine,
    database: ":memory:",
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
          text: "Quoted text",
          source: { kind: "file", label: "README", path: "README.md" },
        },
      ],
    )
    await service.send(child.id, {
      requestId: "quoted",
      text: content.text,
      content,
    })
    const prefix = external.sends.at(-1)?.sidePromptPrefix
    if (!prefix) throw new Error("Expected side chat context on the wire")
    expect(prefix).toContain("Quoted text")
    expect(external.sends.at(-1)?.content?.references).toBeUndefined()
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
    for (const [channel, text] of [
      ["user_message_chunk", prefix],
      ["user_message_chunk", content.text],
      ["agent_message_chunk", "An answer"],
    ]) {
      external.emit({
        type: "session.update",
        replayed: true,
        update: { sessionUpdate: channel, content: { type: "text", text } },
      })
    }
    const saved = service.read(child.id)
    if (!saved) throw new Error("Missing promoted session")
    const entries = projectEngineSession({
      ...saved,
      session: externalSessionSummary(saved.session),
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
  }
})
