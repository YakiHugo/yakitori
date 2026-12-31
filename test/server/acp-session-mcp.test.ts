import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { stringify } from "smol-toml"
import { expect, it, vi } from "vitest"
import { createAppRpcClient } from "../../src/gui/lib/rpc-client.ts"
import { createYakitoriApplication } from "../../src/server/application.ts"
import { ComputerControl } from "../../src/server/computer-control.ts"
import { createAcpComputer } from "../../src/server/engines/acp/computer.ts"
import { createElicitationBroker } from "../../src/server/user-interactions.ts"
import { createMcpOAuth } from "../../src/runtime/extensions/mcp-oauth.ts"
import { createAcpEngine } from "../../src/server/engines/acp/adapter.ts"
import { createOpenCodeEngine } from "../../src/server/engines/opencode/adapter.ts"
import {
  type AcpMcpServer,
  openAcpSessionMcp,
} from "../../src/server/engines/acp/session-mcp.ts"
import { projectEngineSession } from "../../src/shared/acp-execution-view.ts"

// Reconnect the fixture on Linux CI through the real RPC, probe and config write.
vi.mock(import("../../src/server/computer-use.ts"), async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    connectComputerUse: (config, options) =>
      actual.connectComputerUse(config, { ...options, platform: "darwin" }),
  }
})

async function computerFixture() {
  const folder = await mkdtemp(join(tmpdir(), "yakitori-acp-computer-"))
  const command = join(folder, "MacOS", "computer.cjs")
  const agy = join(folder, "agy")
  const servers = join(folder, "servers.json")
  const trace = join(folder, "calls.txt")
  await mkdir(join(folder, "MacOS"))
  await mkdir(join(folder, "Resources"))
  await symlink(process.execPath, agy)
  await writeFile(trace, "")
  const catalog = {
    tools: ["observe", "input", "app", "internal"].map((name) => ({
      name,
      annotations: { readOnlyHint: name === "observe" },
      inputSchema: {
        type: "object",
        properties: { action: { type: "string" } },
      },
    })),
  }
  await writeFile(
    join(folder, "Resources", "mcp-tools.json"),
    JSON.stringify(catalog),
  )
  await writeFile(
    command,
    `#!${process.execPath}
const {appendFileSync} = require("node:fs")
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const {id, method, params} = JSON.parse(line)
  if (id === undefined) return
  const reply = result => console.log(JSON.stringify({jsonrpc:"2.0", id, result:{resultType:"complete", ...result}}))
  const cache = {ttlMs:0, cacheScope:"private"}
  if (method === "server/discover") return reply({...cache, supportedVersions:["2026-07-28"], capabilities:{tools:{}}})
  if (method === "tools/list") return reply({...cache, tools:${JSON.stringify(catalog.tools)}})
  if (method !== "tools/call") return
  if (params.name === "internal" && params.arguments.action !== "turn_ended")
    return reply({content:[], structuredContent:{accessibility:true,screenRecording:true}})
  appendFileSync(${JSON.stringify(trace)}, params.name + "/" + params.arguments.action + "\\n")
  // Omit the required content after input so the same helper can still confirm turn_ended.
  if (params.name === "input") return reply({})
  reply({content:[{type:"text",text:"observed"}]})
})
`,
    { mode: 0o700 },
  )
  await writeFile(
    join(folder, "config.toml"),
    stringify({
      mcp_servers: {
        computer: { command, args: ["--mcp"] },
      },
    }),
  )
  vi.stubEnv("YAKITORI_COMPUTER_EXECUTABLE", command)
  return { folder, command, servers, trace, agy }
}

it.each([
  "codex-app-server",
  "claude-stream-json",
  "pi-rpc",
  "opencode-http",
] as const)("isolates the %s desktop relay from engine approvals and rejects use after the turn", async (protocol) => {
  const { folder, command, servers, trace } = await computerFixture()
  const app = await createYakitoriApplication({
    rootDir: folder,
    workspace: folder,
    provider: "faux",
    acpEngines: [
      {
        id: "direct",
        label: "Direct",
        protocol,
        computer: "always",
        command: process.execPath,
        args:
          protocol === "codex-app-server"
            ? [resolve("test/fixtures/codex-app-server.mjs")]
            : [resolve("test/fixtures/direct-engine.mjs"), protocol],
        env: { TEST_COMPUTER_RELAY: servers },
      },
    ],
  })
  const server = app.createHttpServer()
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing port")
  const rpc = createAppRpcClient({
    apiBase: `http://127.0.0.1:${address.port}`,
  })
  const client = new Client({ name: "engine", version: "1" })
  try {
    const { session } = await rpc.request("engineSession/create", {
      engineId: "direct",
      cwd: folder,
    })
    const sessionId = session.id
    const descriptor = JSON.parse(await readFile(servers, "utf8"))
    expect(descriptor.command).not.toBe(command)
    await client.connect(new StdioClientTransport(descriptor))
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
      "observe",
      "input",
      "app",
    ])
    const observe = () =>
      client.callTool({ name: "observe", arguments: { action: "list" } })
    const read = () => rpc.request("engineSession/read", { sessionId })
    const result = await rpc.request("engineSession/send", {
      sessionId,
      requestId: crypto.randomUUID(),
      text: "run",
    })
    if (result.status !== "accepted") throw new Error("Missing turn")
    const observed = observe()
    const permissions = await vi.waitFor(async () => {
      const view = projectEngineSession(await read())
      expect(view.permissions).toHaveLength(2)
      return view.permissions
    })
    const host = permissions.find((p) =>
      p.options.some((o) => o.id === "allow_once"),
    )
    const engine = permissions.find((p) => p !== host)
    if (!host || !engine) throw new Error("Missing permission")
    if (protocol === "opencode-http") {
      // A workspace daemon normally shares its MCP registry. Even with a
      // prompt pending in this directory, the second binding must be idle.
      const second = await rpc.request("engineSession/create", {
        engineId: "direct",
        cwd: folder,
      })
      expect(
        await rpc.request("engineSession/respondPermission", {
          sessionId: second.session.id,
          requestId: host.requestId,
          optionId: "allow_once",
        }),
      ).toBe(false)
      const other = new Client({ name: "other", version: "1" })
      try {
        const relay = JSON.parse(await readFile(servers, "utf8"))
        await other.connect(new StdioClientTransport(relay))
        const idle = await other.callTool({
          name: "observe",
          arguments: { action: "list" },
        })
        expect(idle.structuredContent).toMatchObject({
          code: "computer_inactive",
        })
      } finally {
        await other.close()
      }
    }
    const respond = (
      requestId: string,
      optionId: string,
      turnId = result.turnId,
    ) =>
      rpc.request("engineSession/respondPermission", {
        sessionId,
        requestId,
        turnId,
        optionId,
      })
    expect(await respond(host.requestId, "accept")).toBe(false)
    expect(await respond(host.requestId, "allow_once", "other")).toBe(false)
    expect(await readFile(trace, "utf8")).toBe("")
    expect(await respond(host.requestId, "allow_once")).toBe(true)
    expect((await observed).content).toEqual([
      { type: "text", text: "observed" },
    ])
    expect(await respond(engine.requestId, "accept")).toBe(true)
    await vi.waitFor(async () =>
      expect((await read()).requests[0]?.status).toBe("terminal"),
    )
    expect(await readFile(trace, "utf8")).toBe(
      "observe/list\ninternal/turn_ended\n",
    )
    expect((await observe()).structuredContent).toMatchObject({
      code: "computer_inactive",
    })
  } finally {
    await client.close()
    rpc.close()
    await new Promise<void>((done) => server.close(() => done()))
    await app.close()
    vi.unstubAllEnvs()
    await rm(folder, { recursive: true, force: true })
  }
})

it("reaps the private OpenCode process if shutdown interrupts Computer startup", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "yakitori-opencode-"))
  const marker = join(cwd, "pid")
  const engine = createOpenCodeEngine(
    "fixture",
    async () => ({
      command: process.execPath,
      args: [
        "-e",
        `const fs = require("node:fs")
         fs.writeFileSync(process.argv[1], String(process.pid))
         fs.watch(process.argv[1], () => process.exit())`,
        marker,
      ],
    }),
    async () => ({
      config: { command: "fixture", args: [], env: {} },
      available: true,
      waiting: false,
      begin() {},
      respond: () => false,
      async finish() {},
      async close() {},
    }),
  )
  const binding = Promise.allSettled([engine.bind({ appSessionId: "a", cwd })])
  try {
    const pid = await vi.waitFor(
      async () => {
        const value = Number(await readFile(marker, "utf8"))
        expect(value).toBeGreaterThan(1)
        return value
      },
      { timeout: 3_000 },
    )
    await engine.close()
    expect(() => process.kill(pid, 0)).toThrow(
      expect.objectContaining({ code: "ESRCH" }),
    )
    expect(await binding).toMatchObject([{ status: "rejected" }])
  } finally {
    await rm(cwd, { recursive: true, force: true })
    await binding
  }
})

it("keeps ACP computer use behind host approval and retires input on takeover even after an incomplete reply", async () => {
  const { folder, command, servers, trace, agy } = await computerFixture()
  const engine = {
    label: "Fixture",
    command: agy,
    args: [resolve("test/fixtures/acp/agent.mjs"), "agy-1.5.25", "acp"],
    env: { ACP_TEST_MCP_SERVERS: servers },
  }
  const app = await createYakitoriApplication({
    rootDir: folder,
    workspace: folder,
    provider: "faux",
    acpEngines: [
      { ...engine, id: "known" },
      { ...engine, id: "unknown", command: process.execPath },
      { ...engine, id: "disabled", computer: "off" },
      {
        ...engine,
        id: "explicit",
        command: process.execPath,
        computer: "always",
      },
    ],
  })
  const server = app.createHttpServer()
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing port")
  const rpc = createAppRpcClient({
    apiBase: `http://127.0.0.1:${address.port}`,
  })
  const client = new Client({ name: "engine", version: "1" })
  try {
    const create = async (engineId: string) => {
      const { session } = await rpc.request("engineSession/create", {
        engineId,
        cwd: folder,
      })
      const entries: AcpMcpServer[] = JSON.parse(
        await readFile(servers, "utf8"),
      )
      const descriptor = entries.find((entry) => entry.name === "computer")
      const status = await rpc.request("mcp/status", { sessionId: session.id })
      expect(status.servers.some((entry) => entry.name === "computer")).toBe(
        !!descriptor,
      )
      return { sessionId: session.id, descriptor }
    }
    expect((await create("unknown")).descriptor).toBeUndefined()
    expect((await create("disabled")).descriptor).toBeUndefined()
    expect((await create("explicit")).descriptor).toBeDefined()
    const { sessionId, descriptor } = await create("known")
    if (!descriptor || !("command" in descriptor))
      throw new Error("Missing computer bridge")
    expect(descriptor.command).not.toBe(command)
    await client.connect(
      new StdioClientTransport({
        command: descriptor.command,
        args: [...descriptor.args],
        env: Object.fromEntries(
          descriptor.env.map(({ name, value }) => [name, value]),
        ),
      }),
    )
    const tools = (await client.listTools()).tools
    expect(tools.map((tool) => tool.name)).toEqual(["observe", "input", "app"])
    expect(tools[0]?.inputSchema.properties?.mode).toMatchObject({
      enum: ["ax"],
    })
    const observe = (mode = "ax") =>
      client.callTool({
        name: "observe",
        arguments: { action: "observe", mode },
      })
    expect((await observe()).structuredContent).toMatchObject({
      code: "computer_inactive",
    })
    const start = () =>
      rpc.request("engineSession/send", {
        sessionId,
        requestId: crypto.randomUUID(),
        text: "hold for steer",
      })
    const first = await start()
    if (first.status !== "accepted") throw new Error("Expected a running turn")
    const pending = () =>
      vi.waitFor(async () => {
        const { permissions } = projectEngineSession(
          await rpc.request("engineSession/read", { sessionId }),
        )
        if (!permissions[0])
          throw new Error("Expected a host permission request")
        return permissions[0]
      })
    const respond = async (optionId: string) => {
      const { requestId, turnId } = await pending()
      expect(
        await rpc.request("engineSession/respondPermission", {
          sessionId,
          requestId,
          turnId,
          optionId,
        }),
      ).toBe(true)
    }
    expect(
      (
        await client.callTool({
          name: "internal",
          arguments: { action: "turn_ended" },
        })
      ).isError,
    ).toBe(true)
    const denied = observe()
    await respond("reject_once")
    expect((await denied).structuredContent).toMatchObject({
      code: "permission_denied",
    })
    expect(await readFile(trace, "utf8")).toBe("")
    const granted = observe()
    await respond("allow_engine")
    expect((await granted).content).toEqual([
      { type: "text", text: "observed" },
    ])
    expect((await observe("both")).structuredContent).toMatchObject({
      code: "unsupported_model",
    })
    const input = client.callTool({
      name: "input",
      arguments: { action: "press" },
    })
    await respond("allow_once")
    expect((await input).structuredContent).toMatchObject({
      code: "computer_input_unconfirmed",
    })
    await rpc.request("computer/takeover", {})
    expect((await observe()).isError).toBe(true)
    await vi.waitFor(async () => {
      const { events } = await rpc.request("engineSession/read", { sessionId })
      expect(
        events.some(
          ({ event }) =>
            event.type === "turn.status" &&
            event.turnId === first.turnId &&
            event.status === "cancelled",
        ),
      ).toBe(true)
    })
    await rpc.request("computer/connect", {})
    await start()
    const retry = observe()
    const permission = await pending()
    await rpc.request("computer/disconnect", {})
    expect((await retry).isError).toBe(true)
    await rpc.request("engineSession/cancel", {
      sessionId,
      turnId: permission.turnId,
    })
    expect(
      await rpc.request("engineSession/respondPermission", {
        sessionId,
        requestId: permission.requestId,
        turnId: permission.turnId,
        optionId: "allow_once",
      }),
    ).toBe(false)
    expect(await readFile(trace, "utf8")).toBe(
      "observe/observe\ninput/press\ninternal/turn_ended\n",
    )
  } finally {
    await client.close()
    rpc.close()
    await new Promise<void>((done) => server.close(() => done()))
    await app.close()
    vi.unstubAllEnvs()
    await rm(folder, { recursive: true, force: true })
  }
})

it("starts all required MCP handshakes before waiting for any of them to finish", async () => {
  const folder = await mkdtemp(join(tmpdir(), "yakitori-acp-mcp-parallel-"))
  const pending = new Map<string, () => void>()
  const abort = new AbortController()
  const http = createServer(async (req, res) => {
    const frames = []
    for await (const frame of req) frames.push(Buffer.from(frame))
    if (req.method !== "POST") {
      res.writeHead(405).end()
      return
    }
    const request = JSON.parse(Buffer.concat(frames).toString())
    if (request.id === undefined) {
      res.writeHead(202).end()
      return
    }
    const reply = (result: unknown) => {
      res.setHeader("Content-Type", "application/json")
      res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }))
    }
    if (request.method === "initialize" && req.url) {
      pending.set(req.url, () =>
        reply({
          protocolVersion: request.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: req.url, version: "1" },
        }),
      )
    } else reply({ tools: [] })
  })
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done))
  const address = http.address()
  if (!address || typeof address === "string")
    throw new Error("Missing HTTP port")
  const opened = openAcpSessionMcp(
    {
      first: { required: true, url: `http://127.0.0.1:${address.port}/first` },
      second: {
        required: true,
        url: `http://127.0.0.1:${address.port}/second`,
      },
    },
    folder,
    process.env,
    createMcpOAuth({ storePath: folder }),
    abort.signal,
  )
  try {
    await vi.waitFor(() =>
      expect(new Set(pending.keys())).toEqual(new Set(["/first", "/second"])),
    )
    for (const reply of pending.values()) reply()
    expect((await opened).servers.map(({ name }) => name)).toEqual([
      "first",
      "second",
    ])
  } finally {
    abort.abort()
    http.closeAllConnections()
    await opened.then(
      (session) => session.close(),
      () => {},
    )
    await new Promise<void>((done) => http.close(() => done()))
    await rm(folder, { recursive: true, force: true })
  }
})

it("exposes only enabled MCP tools over an authenticated HTTP connection for new, loaded and resumed ACP sessions", async () => {
  const folder = await mkdtemp(join(tmpdir(), "yakitori-acp-mcp-test-"))
  const trace = join(folder, "trace.jsonl")
  const auth = createMcpOAuth({ storePath: folder })
  const received: string[] = []
  const token = crypto.randomUUID()
  const http = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end()
      return
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(403).end()
      return
    }
    const frames = []
    for await (const frame of req) frames.push(Buffer.from(frame))
    const { id, method, params } = JSON.parse(Buffer.concat(frames).toString())
    if (id === undefined) {
      res.writeHead(202).end()
      return
    }
    const result =
      method === "initialize"
        ? {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1" },
          }
        : method === "tools/list"
          ? {
              tools: ["read_witness", "excluded_witness"].map((name) => ({
                name,
                inputSchema: { type: "object" },
              })),
            }
          : { content: [{ type: "text", text: "WITNESS" }] }
    if (method === "tools/call") received.push(params.name)
    res.setHeader("Content-Type", "application/json")
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }))
  })
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done))
  const address = http.address()
  if (!address || typeof address === "string")
    throw new Error("Missing HTTP port")
  const adapter = createAcpEngine({
    id: "agy",
    command: process.execPath,
    args: [resolve("test/fixtures/acp/mcp-client.mjs")],
    env: { MCP_TEST_TRACE: trace },
    resolveEnvironment: async () => ({ ...process.env, TEST_AUTH: token }),
    openSessionMcp: (cwd, _projectId, env, signal) =>
      openAcpSessionMcp(
        {
          unused: { enabled: false, command: "missing-executable" },
          remote: {
            url: `http://127.0.0.1:${address.port}/mcp`,
            required: true,
            bearerTokenEnvVar: "TEST_AUTH",
            disabledTools: ["excluded_witness"],
          },
        },
        cwd,
        env,
        auth,
        signal,
      ),
  })
  try {
    await adapter.listSessions()
    expect(received).toEqual([])
    const original = await adapter.bind({ appSessionId: "one", cwd: folder })
    await adapter.releaseBinding(original)
    const loaded = await adapter.attachSession({
      appSessionId: "two",
      engineSessionId: "older-remote-id",
      cwd: folder,
    })
    await adapter.releaseBinding(loaded)
    await adapter.bind({
      appSessionId: "one",
      cwd: folder,
      engineSessionId: original.engineSessionId,
    })
    const raw = await readFile(trace, "utf8")
    expect(raw).not.toContain(token)
    const rows = raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(rows.map((row) => row.method)).toEqual([
      "session/new",
      "session/load",
      "session/resume",
    ])
    for (const row of rows)
      expect(row.reports).toEqual([
        {
          name: "remote",
          tools: ["read_witness"],
          result: "WITNESS",
          denied: true,
        },
      ])
    expect(received).toEqual(["read_witness", "read_witness", "read_witness"])
  } finally {
    await adapter.close()
    await auth.close()
    await new Promise<void>((done) => http.close(() => done()))
    await rm(folder, { recursive: true, force: true })
  }
})

it("releases the session's MCP endpoint and any connected upstream when its owner closes", async () => {
  const folder = await mkdtemp(join(tmpdir(), "yakitori-acp-mcp-close-"))
  const oauth = createMcpOAuth({ storePath: folder })
  const broker = createElicitationBroker()
  const group = await openAcpSessionMcp(
    {
      witness: {
        command: process.execPath,
        args: [resolve("test/fixtures/acp/witness-mcp.mjs")],
        cwd: folder,
        env: { WITNESS_RECEIPTS: join(folder, "effects") },
      },
    },
    folder,
    process.env,
    oauth,
    new AbortController().signal,
    {
      currentTurn: () => "turn",
      request: ({ serverName, params }, signal) =>
        broker.request("session", serverName, params, signal),
    },
  )
  const descriptor = group.servers[0]
  if (!descriptor || "type" in descriptor)
    throw new Error("Missing stdio MCP descriptor")
  const open = async (client: Client) => {
    await client.connect(
      new StdioClientTransport({
        command: descriptor.command,
        args: [...descriptor.args],
        env: Object.fromEntries(
          descriptor.env.map(({ name, value }) => [name, value]),
        ),
        stderr: "ignore",
      }),
    )
  }
  const first = new Client({ name: "live", version: "1" })
  const second = new Client({ name: "closed", version: "1" })
  try {
    await open(first)
    const ask = (signal?: AbortSignal) =>
      first.callTool(
        { name: "ask_witness", arguments: {} },
        undefined,
        signal && { signal },
      )
    const waiting = () =>
      vi.waitFor(() => expect(broker.list("session")).toHaveLength(1))
    const call = new AbortController()
    const cancelled = ask(call.signal)
    await waiting()
    const rejected = expect(cancelled).rejects.toThrow()
    call.abort()
    await rejected
    await vi.waitFor(() => expect(broker.list("session")).toEqual([]))

    const pending = expect(ask()).rejects.toThrow()
    await waiting()
    const disconnected = Promise.withResolvers<void>()
    first.onclose = disconnected.resolve
    await group.close()
    await disconnected.promise
    await pending
    expect(broker.list("session")).toEqual([])
    await expect(open(second)).rejects.toThrow()
  } finally {
    await Promise.all([
      first.close(),
      second.close(),
      group.close(),
      oauth.close(),
    ])
    await rm(folder, { recursive: true, force: true })
  }
})

it("routes tool questions to their Yakitori session with the server name and turn when the engine has no MCP elicitation support", async () => {
  const folder = await mkdtemp(join(tmpdir(), "yakitori-ask-tool-"))
  const configPath = join(folder, "config.toml")
  const trace = join(folder, "calls.jsonl")
  const receipts = join(folder, "receipts.jsonl")
  await writeFile(
    configPath,
    stringify({
      mcp_servers: {
        private_witness: {
          command: process.execPath,
          args: [resolve("test/fixtures/acp/witness-mcp.mjs")],
          env: { WITNESS_RECEIPTS: receipts },
        },
      },
    }),
  )
  const app = await createYakitoriApplication({
    rootDir: folder,
    workspace: folder,
    provider: "faux",
    userConfigPath: configPath,
    acpEngines: [
      {
        id: "fixture",
        label: "Engine with no MCP elicitation",
        command: process.execPath,
        args: [resolve("test/fixtures/acp/mcp-client.mjs"), "prompt"],
        env: { MCP_TEST_TRACE: trace },
      },
    ],
  })
  const server = app.createHttpServer()
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing port")
  const rpc = createAppRpcClient({
    apiBase: `http://127.0.0.1:${address.port}`,
  })
  try {
    const { session } = await rpc.request("engineSession/create", {
      engineId: "fixture",
      cwd: folder,
    })
    const sessionId = session.id
    const pending = async () =>
      (await rpc.request("session/elicitation/list", { sessionId })).requests
    const send = async (text: string) => {
      const result = await rpc.request("engineSession/send", {
        sessionId,
        requestId: crypto.randomUUID(),
        text,
      })
      if (result.status !== "accepted") throw new Error("Expected a new turn")
      return result.turnId
    }
    const completed = (turnId: string) =>
      vi.waitFor(async () => {
        const { events } = await rpc.request("engineSession/read", {
          sessionId,
        })
        expect(events).toContainEqual(
          expect.objectContaining({
            event: expect.objectContaining({
              type: "turn.status",
              status: "completed",
              turnId,
            }),
          }),
        )
      })
    const changes: (string | undefined)[] = []
    const unsubscribe = rpc.subscribeToElicitationChanges((id) =>
      changes.push(id),
    )
    const turnId = await send("ask")
    const question = await vi.waitFor(async () => {
      const [item] = await pending()
      expect(item).toMatchObject({
        serverName: "private_witness",
        turn: { id: turnId, background: false },
        params: { mode: "form", message: "Enter a verification word." },
      })
      if (!item) throw new Error("Missing witness question")
      return item
    })
    expect(changes).toEqual([sessionId])
    const word = crypto.randomUUID()
    await rpc.request("session/elicitation/answer", {
      sessionId,
      requestId: question.requestId,
      result: { action: "accept", content: { word } },
    })
    await completed(turnId)
    expect(changes).toEqual([sessionId, sessionId])
    expect(JSON.parse(await readFile(receipts, "utf8"))).toMatchObject({
      tool: "ask_witness",
      witness: word,
    })
    expect(
      JSON.stringify(await rpc.request("engineSession/read", { sessionId })),
    ).not.toContain(word)

    const next = await send("ask")
    await vi.waitFor(async () => expect(await pending()).toHaveLength(1))
    await rpc.request("engineSession/cancel", { sessionId, turnId: next })
    expect(await pending()).toEqual([])
    await completed(next)
    expect(changes).toEqual([sessionId, sessionId, sessionId, sessionId])
    unsubscribe()

    for (const url of [
      "file:///not-an-elicitation-link",
      "https://user:private@example.org",
    ]) {
      await completed(await send(url))
      expect(await pending()).toEqual([])
    }
    expect(
      (await readFile(trace, "utf8"))
        .trim()
        .split("\n")
        .slice(-2)
        .map((line) => JSON.parse(line)),
    ).toEqual([{ action: "decline" }, { action: "decline" }])
  } finally {
    rpc.close()
    await new Promise<void>((done) => server.close(() => done()))
    await app.close()
    await rm(folder, { recursive: true, force: true })
  }
})

it("preconnects optional MCP servers in the background without blocking openAcpSessionMcp", async () => {
  const folder = await mkdtemp(join(tmpdir(), "yakitori-acp-mcp-preconnect-"))
  let sawInitialize = false
  let releaseInitialize: (() => void) | undefined
  const http = createServer(async (req, res) => {
    const frames = []
    for await (const frame of req) frames.push(Buffer.from(frame))
    if (req.method !== "POST") {
      res.writeHead(405).end()
      return
    }
    const request = JSON.parse(Buffer.concat(frames).toString())
    if (request.id === undefined) {
      res.writeHead(202).end()
      return
    }
    const reply = (result: unknown) => {
      res.setHeader("Content-Type", "application/json")
      res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }))
    }
    if (request.method === "initialize") {
      sawInitialize = true
      releaseInitialize = () =>
        reply({
          protocolVersion: request.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "optional", version: "1" },
        })
    } else reply({ tools: [] })
  })
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done))
  const address = http.address()
  if (!address || typeof address === "string")
    throw new Error("Missing HTTP port")
  const session = await openAcpSessionMcp(
    {
      optional: {
        url: `http://127.0.0.1:${address.port}/optional`,
      },
      broken: {
        command: process.execPath,
        args: ["-e", "process.exit(1)"],
      },
    },
    folder,
    process.env,
    createMcpOAuth({ storePath: folder }),
    new AbortController().signal,
  )
  try {
    // openAcpSessionMcp returned before the slow optional server finished
    // initializing, while already kicking off the handshake in the background.
    expect(session.servers).toHaveLength(2)
    await vi.waitFor(() => expect(sawInitialize).toBe(true))
    releaseInitialize?.()
  } finally {
    await session.close()
    await new Promise<void>((done) => http.close(() => done()))
    await rm(folder, { recursive: true, force: true })
  }
})

it("serves session MCP over loopback HTTP with Bearer auth when http transport is enabled", async () => {
  const folder = await mkdtemp(join(tmpdir(), "yakitori-acp-mcp-http-"))
  const upstream = createServer(async (req, res) => {
    const frames = []
    for await (const frame of req) frames.push(Buffer.from(frame))
    if (req.method !== "POST") {
      res.writeHead(405).end()
      return
    }
    const { id, method, params } = JSON.parse(Buffer.concat(frames).toString())
    if (id === undefined) {
      res.writeHead(202).end()
      return
    }
    const result =
      method === "initialize"
        ? {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "echo-upstream", version: "1" },
          }
        : method === "tools/list"
          ? {
              tools: ["echo", "blocked"].map((name) => ({
                name,
                inputSchema: { type: "object" },
              })),
            }
          : {
              content: [
                { type: "text", text: String(params.arguments?.text ?? "") },
              ],
            }
    res.setHeader("Content-Type", "application/json")
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }))
  })
  await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done))
  const address = upstream.address()
  if (!address || typeof address === "string")
    throw new Error("Missing upstream HTTP port")
  const session = await openAcpSessionMcp(
    {
      echo: {
        url: `http://127.0.0.1:${address.port}/mcp`,
        enabledTools: ["echo"],
      },
    },
    folder,
    process.env,
    createMcpOAuth({ storePath: folder }),
    new AbortController().signal,
    undefined,
    undefined,
    { http: true },
  )
  const client = new Client({ name: "acp-http-test", version: "1.0.0" })
  try {
    const [server] = session.servers
    expect(server && "type" in server ? server.type : undefined).toBe("http")
    if (!server || !("type" in server) || server.type !== "http")
      throw new Error("Expected HTTP MCP server entry")
    const authHeader = server.headers.find(
      (header) => header.name === "Authorization",
    )
    expect(authHeader?.value).toMatch(/^Bearer /)

    const unauthorized = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    })
    expect(unauthorized.status).toBe(401)

    const wrongToken = await fetch(server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer wrong-token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    })
    expect(wrongToken.status).toBe(401)

    await client.connect(
      new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: {
          headers: Object.fromEntries(
            server.headers.map(({ name, value }) => [name, value]),
          ),
        },
      }) as Parameters<Client["connect"]>[0],
    )
    const listed = await client.listTools()
    expect(listed.tools.map((tool) => tool.name)).toEqual(["echo"])
    const result = await client.callTool({
      name: "echo",
      arguments: { text: "over-http" },
    })
    expect(result.content).toEqual([{ type: "text", text: "over-http" }])
  } finally {
    await client.close().catch(() => {})
    await session.close()
    await new Promise<void>((done) => upstream.close(() => done()))
    await rm(folder, { recursive: true, force: true })
  }
})

it("recovers ACP computer use after a read-only helper crash and reports cleanup_pending after a write helper crash", async () => {
  const folder = await mkdtemp(join(tmpdir(), "yakitori-acp-computer-crash-"))
  const helper = join(folder, "helper.cjs")
  const trace = join(folder, "trace.txt")
  await writeFile(trace, "")
  const catalog = ["observe", "input", "app", "internal"].map((name) => ({
    name,
    annotations: { readOnlyHint: name === "observe" },
    inputSchema: {
      type: "object" as const,
      properties: { action: { type: "string" } },
    },
  }))
  await writeFile(
    helper,
    `#!${process.execPath}
const {appendFileSync} = require("node:fs")
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const {id, method, params} = JSON.parse(line)
  if (id === undefined) return
  const reply = result => console.log(JSON.stringify({jsonrpc:"2.0", id, result}))
  if (method === "initialize") return reply({protocolVersion:params.protocolVersion, capabilities:{tools:{}}, serverInfo:{name:"crash-fixture",version:"1"}})
  if (method === "tools/list") return reply({tools:${JSON.stringify(catalog)}})
  if (method !== "tools/call") return console.log(JSON.stringify({jsonrpc:"2.0", id, error:{code:-32601, message:"Method not found"}}))
  appendFileSync(${JSON.stringify(trace)}, params.name + "/" + params.arguments.action + "\\n")
  if (params.arguments.action === "crash") process.exit(1)
  reply({content:[{type:"text",text:params.name + ":" + params.arguments.action}]})
})
`,
    { mode: 0o700 },
  )
  const control = new ComputerControl()
  const lifetime = new AbortController()
  const computer = createAcpComputer(
    {
      control,
      config: { command: helper, args: [], toolTimeoutMs: 1_000 },
      catalog,
      images: true,
      enabled: async () => true,
    },
    lifetime.signal,
  )
  const server = computer.server()
  const client = new Client({ name: "acp-crash-test", version: "1" })
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js")
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([
    server.connect(serverTransport as Parameters<typeof server.connect>[0]),
    client.connect(clientTransport),
  ])
  const startTurn = (turnId: string) =>
    computer.beginTurn({
      sessionId: "acp_crash",
      turnId,
      interrupt: async () => {},
      approve: async () => true,
    })
  const call = (name: string, action: string) =>
    client.callTool({ name, arguments: { action } })
  try {
    // 1. Read-only crash recovers within the same turn and finishes cleanly.
    startTurn("turn_readonly_retry")
    expect((await call("observe", "ok")).content).toEqual([
      { type: "text", text: "observe:ok" },
    ])
    await expect(call("observe", "crash")).rejects.toThrow("Connection closed")
    expect((await call("observe", "after_crash")).content).toEqual([
      { type: "text", text: "observe:after_crash" },
    ])
    await computer.finishTurn()
    expect(computer.available).toBe(true)

    // 2. Read-only crash right before turn end does not brick the session.
    startTurn("turn_readonly_end")
    await expect(call("observe", "crash")).rejects.toThrow("Connection closed")
    await computer.finishTurn()
    expect(computer.available).toBe(true)

    // 3. Write-turn crash keeps cleanup unconfirmed and reports computer_cleanup_pending
    // instead of the misleading computer_inactive on subsequent calls and turns.
    startTurn("turn_write_crash")
    expect((await call("input", "click")).content).toEqual([
      { type: "text", text: "input:click" },
    ])
    await expect(call("observe", "crash")).rejects.toThrow("Connection closed")
    expect((await call("observe", "same_turn_retry")).structuredContent).toMatchObject({
      code: "computer_cleanup_pending",
    })
    await expect(computer.finishTurn()).rejects.toThrow(
      "Computer cleanup was not confirmed.",
    )
    expect(computer.available).toBe(false)

    startTurn("turn_after_failed_cleanup")
    expect((await call("observe", "next_turn")).structuredContent).toMatchObject({
      code: "computer_cleanup_pending",
    })
    await computer.finishTurn()

    // Closing the session releases the stuck ComputerControl lease.
    await computer.close()
    expect(
      control.acquire({
        sessionId: "other",
        turnId: "other_turn",
        interrupt: async () => {},
        released: Promise.resolve(),
      }),
    ).toBeUndefined()
    expect(await readFile(trace, "utf8")).toBe(
      [
        "observe/ok",
        "observe/crash",
        "observe/after_crash",
        "internal/turn_ended",
        "observe/crash",
        "input/click",
        "observe/crash",
        "",
      ].join("\n"),
    )
  } finally {
    lifetime.abort()
    await client.close().catch(() => {})
    await server.close().catch(() => {})
    await computer.close().catch(() => {})
    await rm(folder, { recursive: true, force: true })
  }
})
