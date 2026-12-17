import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import type { ApiServerDiagnostics } from "../../../src/protocol/application.ts"
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  INVALID_REQUEST,
  METHOD_NOT_FOUND,
  PARSE_ERROR,
  SERVER_OVERLOADED,
} from "../../../src/server/rpc/messages.ts"
import { ServerRequestRejectedError } from "../../../src/server/rpc/pending-requests.ts"
import {
  createSqliteProjectStore,
  type Project,
  type ProjectStore,
} from "../../../src/server/sqlite-project-store.ts"
import type {
  ConfigValueWrite,
  UserConfigStore,
} from "../../../src/server/user-config.ts"
import {
  ConfigVersionConflictError,
  createUserConfigStore,
} from "../../../src/server/user-config.ts"
import {
  createFakeHandlers,
  createTestProcessor,
  deferred,
  errorResult,
  flush,
  initializeConnection,
  makeSessionDetail,
  okResult,
  openTestConnection,
  waitForCondition,
} from "./testkit.ts"

describe("initialize handshake", () => {
  it("rejects any request before initialize", async () => {
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
    })
    const connection = openTestConnection(processor)

    const response = await connection.sendRequest("workbench/list")

    expect(response).toMatchObject({
      error: { code: INVALID_REQUEST, message: "Not initialized" },
    })
  })

  it("returns the server identity and records capabilities", async () => {
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
    })
    const connection = openTestConnection(processor)

    const response = await initializeConnection(connection, {
      experimentalApi: true,
      optOutNotificationMethods: ["session/event"],
    })

    expect(response).toMatchObject({
      result: {
        userAgent: "yakitori",
        platformFamily: process.platform === "win32" ? "windows" : "unix",
        platformOs: process.platform,
      },
    })
    // The connection is usable afterwards.
    const list = await connection.sendRequest("workbench/list")
    expect(list).toMatchObject({ result: { sessions: [] } })
  })

  it("rejects a second initialize", async () => {
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)

    const response = await initializeConnection(connection)

    expect(response).toMatchObject({
      error: { code: INVALID_REQUEST, message: "Already initialized" },
    })
  })

  it("rejects invalid initialize params without marking the connection initialized", async () => {
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
    })
    const connection = openTestConnection(processor)

    const missingClientInfo = await connection.sendRequest("initialize", {
      capabilities: {},
    })
    expect(missingClientInfo).toMatchObject({
      error: { code: INVALID_PARAMS },
    })
    const badCapabilities = await connection.sendRequest("initialize", {
      clientInfo: { name: "test-client", version: "0.0.0" },
      capabilities: { optOutNotificationMethods: "session/event" },
    })
    expect(badCapabilities).toMatchObject({ error: { code: INVALID_PARAMS } })

    const retry = await initializeConnection(connection)
    expect(retry).toHaveProperty("result")
  })

  it("ignores client notifications", async () => {
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)
    const framesBefore = connection.frames.length

    connection.sendNotification("initialized")
    connection.sendNotification("unknown/notification", { value: 1 })
    await flush()

    expect(connection.frames.length).toBe(framesBefore)
  })
})

describe("method dispatch", () => {
  it("counts UTF-8 bytes at the RPC boundary without retaining untrusted names or content", async () => {
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
    })
    const observer = openTestConnection(processor)
    const sender = openTestConnection(processor)
    await initializeConnection(observer, {
      experimentalApi: true,
      optOutNotificationMethods: ["engineSession/event"],
    })
    await initializeConnection(sender)
    const read = async () => {
      const response = await observer.sendRequest("server/diagnostics", {})
      if (!("result" in response)) throw new Error(response.error.message)
      return response.result as ApiServerDiagnostics
    }
    const before = await read()
    const params = { text: "私密消息🍣" }
    const request = {
      id: "private-id",
      method: "unknown-private-method",
      params,
    }
    const raw = JSON.stringify(request, null, 2)
    sender.sendRaw(raw)
    const error = sender.frames.at(-1)
    const push = { method: "engineSession/event", params }
    processor.broadcastNotification(push.method, push.params)
    const after = await read()
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
    expect(after.rpc.methods["(unknown)"]).toMatchObject({
      requests: 1,
      responses: 1,
      requestBytes: Buffer.byteLength(raw),
      responseBytes: bytes(error),
      errors: 1,
      overloaded: 0,
    })
    expect(after.rpc.pushes).toEqual({
      [push.method]: { messages: 1, bytes: bytes(push) },
    })
    expect(after.rpc.received.messages - before.rpc.received.messages).toBe(1)
    expect(after.rpc.received.bytes - before.rpc.received.bytes).toBe(
      Buffer.byteLength(raw),
    )
    expect(after.rpc.sent.messages - before.rpc.sent.messages).toBe(2)
    expect(after.rpc.sent.bytes - before.rpc.sent.bytes).toBe(
      bytes(error) + bytes(push),
    )
    expect(JSON.stringify(after)).not.toMatch(
      /私密消息|private-id|unknown-private-method/,
    )
    await expect(
      sender.sendRequest("server/diagnostics", {}),
    ).resolves.toMatchObject({
      error: { code: INVALID_REQUEST },
    })
  })

  it("separates time waiting for exclusive session access from the full request time", async () => {
    const gate = deferred<void>()
    const entered = deferred<void>()
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers({
        readSession: async () => {
          entered.resolve()
          await gate.promise
          return okResult({ session: makeSessionDetail("session_1") })
        },
      }),
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection, { experimentalApi: true })
    const clock = vi.spyOn(performance, "now").mockReturnValue(10)
    try {
      const first = connection.sendRequest("session/read", {
        sessionId: "session_1",
      })
      await entered.promise
      clock.mockReturnValue(12)
      const next = connection.sendRequest("session/read", {
        sessionId: "session_1",
      })
      expect(
        await connection.sendRequest("server/diagnostics", {}),
      ).toMatchObject({
        result: {
          gauges: {
            rpc_queued_requests: 1,
            rpc_inflight_requests: 2,
            rpc_peak_inflight_requests: 2,
          },
        },
      })
      clock.mockReturnValue(20)
      gate.resolve()
      await Promise.all([first, next])
      expect(
        await connection.sendRequest("server/diagnostics", {}),
      ).toMatchObject({
        result: {
          gauges: { rpc_queued_requests: 0 },
          rpc: {
            methods: {
              "session/read": {
                requests: 2,
                responses: 2,
                meanWaitMs: 4,
                maxWaitMs: 8,
                meanMs: expect.closeTo(9, 1),
                p95Ms: expect.closeTo(10, 1),
                maxMs: expect.closeTo(10, 1),
              },
            },
          },
        },
      })
    } finally {
      gate.resolve()
      clock.mockRestore()
    }
  })

  it("excludes concurrent diagnostic reads from traffic and concurrency measurements", async () => {
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
      diagnostics: () => ({ resident_threads: 2, active_turns: 1 }),
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection, { experimentalApi: true })

    const [response, concurrent] = await Promise.all([
      connection.sendRequest("server/diagnostics", {}),
      connection.sendRequest("server/diagnostics", {}),
    ])

    expect(response).toMatchObject({
      result: {
        process: {
          id: process.pid,
          uptimeSeconds: expect.any(Number),
          residentMemoryBytes: expect.any(Number),
          heapUsedBytes: expect.any(Number),
        },
        gauges: {
          resident_threads: 2,
          active_turns: 1,
          rpc_connections: 1,
          rpc_inflight_requests: 0,
          rpc_peak_inflight_requests: 1,
          pending_server_requests: 0,
        },
      },
    })
    const later = await connection.sendRequest("server/diagnostics", {})
    for (const snapshot of [response, concurrent, later]) {
      if (!("result" in snapshot)) throw new Error(snapshot.error.message)
      const { rpc } = snapshot.result as ApiServerDiagnostics
      expect(Object.keys(rpc.methods)).toEqual(["initialize"])
      expect(rpc.received.messages).toBe(1)
      expect(rpc.sent.messages).toBe(1)
      expect(
        rpc.history.reduce((sum, sample) => sum + sample.requests, 0),
      ).toBe(1)
    }
  })

  it("maps handler validation failures to INVALID_PARAMS keeping the api code", async () => {
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers({
        readSession: async () =>
          errorResult("invalid_input", "sessionId must be a session id."),
      }),
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)

    const response = await connection.sendRequest("session/read", {
      sessionId: "nope",
    })

    expect(response).toMatchObject({
      error: {
        code: INVALID_PARAMS,
        message: "sessionId must be a session id.",
        data: { code: "invalid_input" },
      },
    })
  })

  it("rejects unknown methods with METHOD_NOT_FOUND", async () => {
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)

    const response = await connection.sendRequest("session/explode")

    expect(response).toMatchObject({
      error: {
        code: METHOD_NOT_FOUND,
        message: "Unknown method: session/explode",
      },
    })
  })

  it("answers malformed JSON with a null-id parse error", async () => {
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
    })
    const connection = openTestConnection(processor)

    connection.sendRaw("{ not json")
    const frame = await connection.waitForFrame(
      (candidate) => "error" in candidate,
    )

    expect(frame).toMatchObject({ id: null, error: { code: PARSE_ERROR } })
  })

  it("serves project, provider, and subscription methods from injected dependencies", async () => {
    const projectStore = createSqliteProjectStore(":memory:")
    const requestedSubscriptions: string[] = []
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
      projectStore,
      providers: async () => ({
        accounts: [],
        providers: [{ name: "fake", models: [] }],
        defaultProvider: "fake",
        defaultModel: "fake-model",
      }),
      subscriptionUsage: async (provider) => {
        requestedSubscriptions.push(provider)
        return {
          subscription: {
            provider,
            displayName: "Codex",
            availability: "available",
            usage: {
              status: "available",
              buckets: [{ name: "Daily", usedPercent: 25 }],
            },
          },
          fetchedAt: 123,
        }
      },
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)

    await expect(connection.sendRequest("project/list")).resolves.toMatchObject(
      { result: { projects: [] } },
    )
    await expect(
      connection.sendRequest("project/create", { roots: ["/workspace/a"] }),
    ).resolves.toMatchObject({
      result: { project: { name: "a", roots: ["/workspace/a"] } },
    })
    await expect(connection.sendRequest("project/list")).resolves.toMatchObject(
      { result: { projects: [{ name: "a", roots: ["/workspace/a"] }] } },
    )
    await expect(
      connection.sendRequest("provider/list"),
    ).resolves.toMatchObject({
      result: { defaultProvider: "fake" },
    })
    await expect(
      connection.sendRequest("subscription/read", { provider: "codex" }),
    ).resolves.toMatchObject({
      result: {
        subscription: { provider: "codex", usage: { status: "available" } },
        fetchedAt: 123,
      },
    })
    expect(requestedSubscriptions).toEqual(["codex"])
    await expect(
      connection.sendRequest("subscription/read", { provider: "" }),
    ).resolves.toMatchObject({ error: { code: INVALID_PARAMS } })
    expect(requestedSubscriptions).toEqual(["codex"])
    projectStore.close()
  })

  it("reports methods whose dependency is not configured as not found", async () => {
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)

    const response = await connection.sendRequest("project/list")

    expect(response).toMatchObject({ error: { code: METHOD_NOT_FOUND } })
  })

  it("reports configuration failures as actionable input errors without committing invalid values", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-rpc-config-"))
    const configPath = join(root, "config.toml")
    const content = 'provider = "codex"\nmodel = "original"\n'
    await writeFile(configPath, content)
    try {
      const { processor } = createTestProcessor({
        handlers: createFakeHandlers(),
        userConfig: createUserConfigStore({ configPath }),
      })
      const connection = openTestConnection(processor)
      await initializeConnection(connection)
      await expect(
        connection.sendRequest("config/write", {
          keyPath: ["mcp_servers", "bad"],
          value: { command: 42 },
        }),
      ).resolves.toMatchObject({
        error: {
          code: INVALID_PARAMS,
          data: { code: "invalid_input", configurationError: "invalid_value" },
        },
      })
      expect(await readFile(configPath, "utf8")).toBe(content)
      await expect(
        connection.sendRequest("config/write", {
          keyPath: ["model_transport", "max_attempts"],
          value: 0,
        }),
      ).resolves.toMatchObject({
        error: {
          code: INVALID_PARAMS,
          data: {
            code: "invalid_input",
            configurationError: "invalid_value",
            path: configPath,
            range: {
              start: { line: 5, column: 1 },
              end: { line: 5, column: 13 },
            },
          },
        },
      })
      expect(await readFile(configPath, "utf8")).toBe(content)
      await writeFile(configPath, "[malformed")
      await expect(
        connection.sendRequest("config/read", {}),
      ).resolves.toMatchObject({
        error: {
          code: INVALID_PARAMS,
          data: {
            configurationError: "syntax",
            path: configPath,
            range: {
              start: { line: 1, column: 2 },
              end: { line: 1, column: 2 },
            },
          },
        },
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("validates config/write key paths and forwards its cwd scope", async () => {
    const writes: ConfigValueWrite[] = []
    const emptySnapshot = {
      configuration: {},
      effective: {},
      origins: {},
      layers: [],
    }
    const userConfig: UserConfigStore = {
      read: async () => undefined,
      readConfiguration: async () => ({}),
      readSnapshot: async () => emptySnapshot,
      write: async (preference) => preference,
      writeValue: async (input) => {
        writes.push(input)
        return emptySnapshot
      },
    }
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
      userConfig,
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)

    await expect(
      connection.sendRequest("config/write", {
        keyPath: ["model"],
        value: "gpt-5.6-sol",
        cwd: "/workspace/project",
      }),
    ).resolves.toHaveProperty("result")
    expect(writes).toEqual([
      {
        keyPath: ["model"],
        value: "gpt-5.6-sol",
        cwd: "/workspace/project",
      },
    ])

    await expect(
      connection.sendRequest("config/write", {
        keyPath: ["__proto__", "polluted"],
        value: true,
      }),
    ).resolves.toMatchObject({ error: { code: INVALID_PARAMS } })
    expect(writes).toHaveLength(1)
  })

  it("maps configuration conflicts consistently for both write entry points", async () => {
    const failures: unknown[] = []
    const conflict = async (): Promise<never> => {
      throw new ConfigVersionConflictError()
    }
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
      userConfig: {
        ...createUserConfigStore(),
        write: conflict,
        writeValue: conflict,
      },
      availableProviders: ["fake"],
      reportOperationalFailure: (failure) => {
        failures.push(failure)
      },
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)
    for (const [method, params] of [
      ["userPreference/write", { provider: "fake", model: "fake-model" }],
      ["config/write", { keyPath: ["ui", "theme"], value: "dark" }],
    ] as const) {
      expect(await connection.sendRequest(method, params)).toMatchObject({
        error: { code: -32009, data: { code: "conflict" } },
      })
    }
    expect(failures).toEqual([])
  })

  it("writes the user preference through the config store", async () => {
    const written: unknown[] = []
    const userConfig: UserConfigStore = {
      read: async () => undefined,
      readConfiguration: async () => ({}),
      readSnapshot: async () => ({
        configuration: {},
        effective: {},
        origins: {},
        layers: [],
      }),
      writeValue: async () => ({
        configuration: {},
        effective: {},
        origins: {},
        layers: [],
      }),
      write: async (preference) => {
        written.push(preference)
        return preference
      },
    }
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
      userConfig,
      availableProviders: ["fake"],
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)

    const response = await connection.sendRequest("userPreference/write", {
      provider: "fake",
      model: "fake-model",
    })

    expect(response).toMatchObject({
      result: { userPreference: { provider: "fake", model: "fake-model" } },
    })
    expect(written).toEqual([{ provider: "fake", model: "fake-model" }])
  })

  it("rejects a user preference naming an unregistered provider", async () => {
    const userConfig: UserConfigStore = {
      read: async () => undefined,
      readConfiguration: async () => ({}),
      readSnapshot: async () => ({
        configuration: {},
        effective: {},
        origins: {},
        layers: [],
      }),
      writeValue: async () => ({
        configuration: {},
        effective: {},
        origins: {},
        layers: [],
      }),
      write: async (preference) => preference,
    }
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
      userConfig,
      availableProviders: ["fake"],
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)

    const response = await connection.sendRequest("userPreference/write", {
      provider: "other",
      model: "fake-model",
    })

    expect(response).toMatchObject({
      error: { code: INVALID_PARAMS, data: { code: "invalid_input" } },
    })
  })
})

describe("serialization scopes", () => {
  it("serializes requests for the same session one at a time", async () => {
    const gate = deferred<void>()
    let active = 0
    let maxActive = 0
    const startOrder: number[] = []
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers({
        readSession: async (input) => {
          const sessionId = (input as { sessionId: string }).sessionId
          startOrder.push(Number(sessionId.at(-1)))
          active += 1
          maxActive = Math.max(maxActive, active)
          if (startOrder.length === 1) await gate.promise
          active -= 1
          return okResult({ session: makeSessionDetail(sessionId) })
        },
      }),
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)

    const first = connection.sendRequest("session/read", {
      sessionId: "session_1",
    })
    await waitForCondition(() => startOrder.length === 1)
    const second = connection.sendRequest("session/read", {
      sessionId: "session_1",
    })
    await flush()
    expect(startOrder.length).toBe(1)

    gate.resolve()
    await Promise.all([first, second])
    expect(startOrder).toEqual([1, 1])
    expect(maxActive).toBe(1)
  })

  it("runs requests for different sessions concurrently", async () => {
    const gate = deferred<void>()
    const started: string[] = []
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers({
        readSession: async (input) => {
          const sessionId = (input as { sessionId: string }).sessionId
          started.push(sessionId)
          if (sessionId === "session_blocked") await gate.promise
          return okResult({ session: makeSessionDetail(sessionId) })
        },
      }),
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)

    const blocked = connection.sendRequest("session/read", {
      sessionId: "session_blocked",
    })
    await waitForCondition(() => started.length === 1)

    const other = await connection.sendRequest("session/read", {
      sessionId: "session_other",
    })
    expect(other).toHaveProperty("result")

    gate.resolve()
    await blocked
  })

  it("excludes a concurrent catalog read while the user preference writes", async () => {
    const writeGate = deferred<void>()
    let providersCalled = false
    const userConfig: UserConfigStore = {
      read: async () => undefined,
      readConfiguration: async () => ({}),
      readSnapshot: async () => ({
        configuration: {},
        effective: {},
        origins: {},
        layers: [],
      }),
      writeValue: async () => ({
        configuration: {},
        effective: {},
        origins: {},
        layers: [],
      }),
      write: async (preference) => {
        await writeGate.promise
        return preference
      },
    }
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
      userConfig,
      availableProviders: ["fake"],
      providers: async () => {
        providersCalled = true
        return {
          accounts: [],
          providers: [{ name: "fake", models: [] }],
          defaultProvider: "fake",
          defaultModel: "fake-model",
        }
      },
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)

    const write = connection.sendRequest("userPreference/write", {
      provider: "fake",
      model: "fake-model",
    })
    const read = connection.sendRequest("provider/list")
    await flush()
    // The catalog read shares the config queue key with the write, so it must
    // not start until the write completes.
    expect(providersCalled).toBe(false)

    writeGate.resolve()
    await write
    await read
    expect(providersCalled).toBe(true)
  })

  it("runs workbench/list without waiting on a project write", async () => {
    const createGate = deferred<void>()
    let createCalled = false
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
      projectStore: createFakeProjectStore({
        createProject: async (input) => {
          createCalled = true
          await createGate.promise
          return { project: fakeProject(input), created: true }
        },
      }),
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)

    const create = connection.sendRequest("project/create", {
      roots: ["/workspace/a"],
    })
    await waitForCondition(() => createCalled)

    // workbench/list is unserialized: it does not queue behind the project write.
    const list = await connection.sendRequest("workbench/list")
    expect(list).toMatchObject({ result: { sessions: [] } })

    createGate.resolve()
    await create
  })

  it("runs two session/create requests concurrently", async () => {
    const base = createFakeHandlers()
    let started = 0
    const bothStarted = deferred<void>()
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers({
        createSession: async (input) => {
          started += 1
          if (started === 2) bothStarted.resolve()
          // Deadlocks if the two requests serialize on a shared scope.
          await bothStarted.promise
          return base.createSession(input)
        },
      }),
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)

    const [first, second] = await Promise.all([
      connection.sendRequest("session/create", {}),
      connection.sendRequest("session/create", {}),
    ])
    expect(first).toHaveProperty("result")
    expect(second).toHaveProperty("result")
    expect(started).toBe(2)
  })

  it("serializes global project writes", async () => {
    const firstWrite = deferred<void>()
    let calls = 0
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
      projectStore: createFakeProjectStore({
        createProject: async (input) => {
          calls += 1
          if (calls === 1) await firstWrite.promise
          return { project: fakeProject(input), created: true }
        },
      }),
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)

    const first = connection.sendRequest("project/create", {
      roots: ["/workspace/first"],
    })
    await waitForCondition(() => calls === 1)
    const second = connection.sendRequest("project/create", {
      roots: ["/workspace/second"],
    })
    await flush()
    expect(calls).toBe(1)

    firstWrite.resolve()
    await Promise.all([first, second])
    expect(calls).toBe(2)
  })

  it("excludes a project list while a project write is in flight", async () => {
    const createGate = deferred<void>()
    let createCalled = false
    let listCalled = false
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
      projectStore: createFakeProjectStore({
        listProjects: async () => {
          listCalled = true
          return { projects: [] }
        },
        createProject: async (input) => {
          createCalled = true
          await createGate.promise
          return { project: fakeProject(input), created: true }
        },
      }),
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)

    const create = connection.sendRequest("project/create", {
      roots: ["/workspace/a"],
    })
    await waitForCondition(() => createCalled)
    const list = connection.sendRequest("project/list")
    await flush()
    // Both methods share the projects queue key: the read waits for the write.
    expect(listCalled).toBe(false)

    createGate.resolve()
    await create
    await list
    expect(listCalled).toBe(true)
  })
})

describe("closeConnection", () => {
  it("drains an admitted request before removing the connection", async () => {
    const gate = deferred<void>()
    let calls = 0
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers({
        readSession: async () => {
          calls += 1
          await gate.promise
          return okResult({ session: makeSessionDetail("session_1") })
        },
      }),
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)

    const response = connection.sendRequest("session/read", {
      sessionId: "session_1",
    })
    // The request must be admitted to the gate before close; queued-but-not
    // yet admitted work is dropped by design.
    await waitForCondition(() => calls === 1)
    const closing = processor.closeConnection(connection.id)
    gate.resolve()

    await expect(closing).resolves.toBe("drained")
    await expect(response).resolves.toHaveProperty("result")

    // Sends after close are dropped.
    const framesBefore = connection.frames.length
    connection.sendRaw(JSON.stringify({ id: 99, method: "workbench/list" }))
    await flush()
    expect(connection.frames.length).toBe(framesBefore)
  })

  it("drops a queued request that was never admitted to the gate", async () => {
    const gate = deferred<void>()
    let calls = 0
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers({
        readSession: async () => {
          calls += 1
          if (calls === 1) await gate.promise
          return okResult({ session: makeSessionDetail("session_1") })
        },
      }),
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)

    const first = connection.sendRequest("session/read", {
      sessionId: "session_1",
    })
    await waitForCondition(() => calls === 1)
    connection.sendRaw(
      JSON.stringify({
        id: "dropped_request",
        method: "session/read",
        params: { sessionId: "session_1" },
      }),
    )
    await flush()

    const closing = processor.closeConnection(connection.id)
    gate.resolve()
    await expect(closing).resolves.toBe("drained")
    await first
    await flush()
    // The queued second request was skipped when the queue polled it after the
    // gate closed; only the admitted first request ran.
    expect(calls).toBe(1)
  })

  it("resolves immediately for an unknown connection", async () => {
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
    })
    await expect(processor.closeConnection(9999)).resolves.toBe("drained")
  })
})

describe("pending server requests", () => {
  it("resolves a server request from a response over another connection", async () => {
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
    })
    const connectionA = openTestConnection(processor)
    const connectionB = openTestConnection(processor)
    await initializeConnection(connectionA)

    const registered = processor.pendingServerRequests.register({
      sessionId: "session_1",
      method: "session/permission/request",
      params: { permissionRequestId: "perm_1" },
    })
    connectionB.sendRaw(
      JSON.stringify({ id: registered.id, result: { behavior: "allow" } }),
    )

    await expect(registered.response).resolves.toEqual({ behavior: "allow" })
  })

  it("rejects a server request when the client answers with an error", async () => {
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers(),
    })
    const connection = openTestConnection(processor)

    const registered = processor.pendingServerRequests.register({
      sessionId: "session_1",
      method: "session/permission/request",
    })
    connection.sendRaw(
      JSON.stringify({
        id: registered.id,
        error: { code: INTERNAL_ERROR, message: "denied" },
      }),
    )

    const rejection = await registered.response.catch((error: unknown) => error)
    expect(rejection).toBeInstanceOf(ServerRequestRejectedError)
    expect((rejection as ServerRequestRejectedError).message).toBe("denied")
  })
})

describe("inbound overload bound", () => {
  it("releases closed queued requests while another connection's handler is still running", async () => {
    const release = deferred<void>()
    const calls: string[] = []
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers({
        readSession: async (input) => {
          const sessionId = (input as { sessionId: string }).sessionId
          calls.push(sessionId)
          await release.promise
          return okResult({ session: makeSessionDetail(sessionId) })
        },
      }),
    })
    const runningConnection = openTestConnection(processor)
    const queuedConnection = openTestConnection(processor)
    await initializeConnection(runningConnection)
    await initializeConnection(queuedConnection)
    const running = runningConnection.sendRequest("session/read", {
      sessionId: "session_1",
    })
    await waitForCondition(() => calls.length === 1)

    try {
      for (let id = 1; id <= 127; id += 1) {
        queuedConnection.sendRaw(
          JSON.stringify({
            id,
            method: "session/read",
            params: { sessionId: "session_1" },
          }),
        )
      }
      await expect(
        runningConnection.sendRequest("workbench/list"),
      ).resolves.toMatchObject({ error: { code: SERVER_OVERLOADED } })

      await expect(
        processor.closeConnection(queuedConnection.id),
      ).resolves.toBe("drained")
      const replacement = openTestConnection(processor)
      await expect(
        initializeConnection(replacement, { experimentalApi: true }),
      ).resolves.toHaveProperty("result")
      await expect(
        replacement.sendRequest("server/diagnostics", {}),
      ).resolves.toMatchObject({
        result: {
          gauges: {
            rpc_inflight_requests: 1,
            rpc_peak_inflight_requests: 128,
            rpc_queued_requests: 0,
          },
          rpc: {
            methods: {
              "session/read": { requests: 128, responses: 0, discarded: 127 },
              "workbench/list": { requests: 1, errors: 1, overloaded: 1 },
            },
          },
        },
      })
      expect(calls).toEqual(["session_1"])
    } finally {
      release.resolve()
      await running
    }
  })

  it("releases requests whose connection closes before their first poll", async () => {
    let calls = 0
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers({
        readSession: async () => {
          calls += 1
          return okResult({ session: makeSessionDetail("session_1") })
        },
      }),
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)

    // Distinct keys dequeue all requests synchronously. Closing before the
    // next microtask drops each one at its first poll, outside pending queues.
    for (let id = 1; id <= 128; id += 1) {
      connection.sendRaw(
        JSON.stringify({
          id,
          method: "session/read",
          params: { sessionId: `session_${id}` },
        }),
      )
    }
    await expect(processor.closeConnection(connection.id)).resolves.toBe(
      "drained",
    )

    const replacement = openTestConnection(processor)
    await expect(
      initializeConnection(replacement, { experimentalApi: true }),
    ).resolves.toHaveProperty("result")
    await expect(
      replacement.sendRequest("server/diagnostics", {}),
    ).resolves.toMatchObject({
      result: { gauges: { rpc_inflight_requests: 0 } },
    })
    expect(calls).toBe(0)
  })

  it("rejects requests past the bound with SERVER_OVERLOADED while earlier requests complete", async () => {
    const gate = deferred<void>()
    let started = 0
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers({
        readSession: async () => {
          started += 1
          await gate.promise
          return okResult({ session: makeSessionDetail("session_1") })
        },
      }),
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)

    // 128 admitted-or-queued requests fill the safety bound: the first runs
    // (blocked) and the rest queue behind it on the session key.
    const admitted = Array.from({ length: 128 }, () =>
      connection.sendRequest("session/read", { sessionId: "session_1" }),
    )
    await waitForCondition(() => started === 1)

    await expect(
      connection.sendRequest("server/diagnostics", {}),
    ).resolves.toMatchObject({ error: { code: SERVER_OVERLOADED } })

    const overflow = await connection.sendRequest("session/read", {
      sessionId: "session_1",
    })
    expect(overflow).toMatchObject({
      error: {
        code: SERVER_OVERLOADED,
        message: "Server overloaded; retry later.",
      },
    })

    gate.resolve()
    for (const response of await Promise.all(admitted)) {
      expect(response).toHaveProperty("result")
    }
    // Settled requests release their slots.
    const after = await connection.sendRequest("session/read", {
      sessionId: "session_1",
    })
    expect(after).toHaveProperty("result")
  })

  it("still processes a response message while at the bound", async () => {
    const gate = deferred<void>()
    const { processor } = createTestProcessor({
      handlers: createFakeHandlers({
        readSession: async () => {
          await gate.promise
          return okResult({ session: makeSessionDetail("session_1") })
        },
      }),
    })
    const connection = openTestConnection(processor)
    await initializeConnection(connection)

    const admitted = Array.from({ length: 128 }, () =>
      connection.sendRequest("session/read", { sessionId: "session_1" }),
    )
    // Responses resolve server→client requests and are never rejected.
    const registered = processor.pendingServerRequests.register({
      sessionId: "session_1",
      method: "session/permission/request",
    })
    connection.sendRaw(
      JSON.stringify({ id: registered.id, result: { behavior: "allow" } }),
    )
    await expect(registered.response).resolves.toEqual({ behavior: "allow" })

    gate.resolve()
    await Promise.all(admitted)
  })
})

function fakeProject(input: {
  readonly name?: string
  readonly roots: readonly string[]
}): Project {
  return {
    id: "project_00000000-0000-0000-0000-000000000000",
    name: input.name ?? "fake",
    roots: input.roots,
    metadata: {},
    position: 0,
    pinned: false,
    createdAt: 0,
    updatedAt: 0,
  }
}

function createFakeProjectStore(
  overrides: Partial<ProjectStore> = {},
): ProjectStore {
  const base: ProjectStore = {
    listProjects: async () => ({ projects: [] }),
    readProject: async () => undefined,
    createProject: async (input) => ({
      project: fakeProject(input),
      created: true,
    }),
    updateProject: async () => undefined,
    moveProject: async () => undefined,
    deleteProject: async () => false,
  }
  return { ...base, ...overrides }
}
