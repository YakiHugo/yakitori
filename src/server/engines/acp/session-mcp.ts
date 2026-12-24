import { randomUUID, timingSafeEqual } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http"
import { createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  ProtocolErrorCode,
  ProtocolError,
  Server,
} from "@modelcontextprotocol/server"
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio"
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node"
import { computerUseServerName } from "../../../protocol/connections.ts"
import { parentHistoryTool } from "../../../protocol/engine.ts"
import {
  MAX_MCP_STDIO_BUFFER_BYTES,
  McpClient,
  McpConnectionError,
  type McpElicitationHandler,
} from "../../../runtime/extensions/mcp-client.ts"
import { type EngineParentHistory, EngineSessionStateError } from "../engine.ts"
import {
  isMcpToolEnabled,
  type McpServerConfig,
} from "../../../runtime/extensions/mcp-config.ts"
import type { McpOAuth } from "../../../runtime/extensions/mcp-oauth.ts"
import type { ThreadCollaboration } from "../../../runtime/thread-collaboration.ts"
import { createAcpCollaboration } from "./collaboration.ts"
import { createAcpComputer, type AcpComputerOptions } from "./computer.ts"
import { isNativeComputerUseConfig } from "../../computer-use.ts"

type AcpStdioServer = Readonly<{
  name: string
  command: string
  args: readonly string[]
  env: readonly { name: string; value: string }[]
}>

type AcpHttpServer = Readonly<{
  type: "http"
  name: string
  url: string
  headers: readonly { name: string; value: string }[]
}>

export type AcpMcpServer = AcpStdioServer | AcpHttpServer

type McpRelayPeer = Readonly<{
  ready: Promise<unknown>
  openServer(): Promise<Server>
  attach(peer: Socket): Promise<void>
  close(): Promise<void>
}>

export type AcpMcpInteraction = Readonly<{
  currentTurn(): string | undefined
  request: McpElicitationHandler
}>

export type AcpSessionMcp = Readonly<{
  servers: readonly AcpMcpServer[]
  collaboration?: ReturnType<typeof createAcpCollaboration>
  computer?: ReturnType<typeof createAcpComputer>
  close(): Promise<void>
}>

// ACP v1 always accepts stdio. Keep credentials, tool filters and working directories
// on the host. The child only relays MCP frames between stdio and its private socket.
const relay = `
const socket = require("node:net").connect(process.argv[1])
process.stdin.pipe(socket).pipe(process.stdout)
socket.on("error", () => { process.exitCode = 1 })
socket.on("close", () => process.stdin.destroy())
`.trim()

export async function openAcpSessionMcp(
  configs: Readonly<Record<string, McpServerConfig>>,
  cwd: string,
  environment: NodeJS.ProcessEnv,
  oauth: McpOAuth,
  signal: AbortSignal,
  interaction?: AcpMcpInteraction,
  readParentHistory?: EngineParentHistory,
  transportOptions?: Readonly<{
    http?: boolean
    collaboration?: ThreadCollaboration
    computer?: AcpComputerOptions
  }>,
): Promise<AcpSessionMcp> {
  const collaboration = transportOptions?.collaboration
    ? createAcpCollaboration(transportOptions.collaboration, cwd, signal)
    : undefined
  const computer = transportOptions?.computer
    ? createAcpComputer(transportOptions.computer, signal)
    : undefined
  // Never forward the helper as a generic MCP server, even under an alias.
  const entries = Object.entries(configs)
    .filter(
      ([name, config]) =>
        name !== computerUseServerName &&
        !isNativeComputerUseConfig(config) &&
        (!collaboration || name !== "yakitori") &&
        (readParentHistory === undefined || name !== parentHistoryTool) &&
        config.enabled !== false,
    )
    .map(([name, config]) => ({
      name,
      required: config.required,
      preconnect: true,
      connect: () =>
        createPeer(name, config, cwd, environment, oauth, signal, interaction),
    }))
  if (computer)
    entries.push({
      name: computerUseServerName,
      required: false,
      preconnect: false,
      connect: () => createHostPeer(computer.server, signal),
    })
  if (collaboration)
    entries.push({
      name: "yakitori",
      required: false,
      preconnect: false,
      connect: () => createHostPeer(collaboration.server, signal),
    })
  if (readParentHistory)
    entries.push({
      name: parentHistoryTool,
      required: false,
      preconnect: false,
      connect: () => createParentHistoryPeer(readParentHistory, signal),
    })
  if (!entries.length) return { servers: [], close: async () => {} }
  const useHttp = transportOptions?.http === true
  const directory =
    useHttp || process.platform === "win32"
      ? undefined
      : await mkdtemp(join(tmpdir(), "ymcp-"))
  const closeListeners: (() => Promise<void>)[] = []
  if (collaboration) closeListeners.push(collaboration.finishTurn)
  if (computer) closeListeners.push(computer.close)
  let closing: Promise<void> | undefined
  const close = () => {
    closing ??= (async () => {
      try {
        const results = await Promise.allSettled(
          closeListeners.map((cleanup) => cleanup()),
        )
        for (const result of results)
          if (result.status === "rejected") throw result.reason
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true })
      }
    })()
    return closing
  }
  try {
    if (useHttp) {
      const token = randomUUID()
      const expectedAuth = Buffer.from(`Bearer ${token}`)
      const endpoints = entries.map(
        ({ name, required: requiredServer, preconnect, connect: create }) => {
          let shared: McpRelayPeer | undefined
          const getPeer = () => {
            shared ??= create()
            return shared
          }
          if (requiredServer || preconnect) {
            const started = getPeer()
            if (!requiredServer) void started.ready.catch(() => {})
          }
          const sessions = new Map<
            string,
            { server: Server; transport: NodeStreamableHTTPServerTransport }
          >()
          return {
            name,
            required: requiredServer,
            getPeer,
            currentPeer: () => shared,
            sessions,
          }
        },
      )
      const isAuthorized = (req: IncomingMessage) => {
        const header = req.headers.authorization
        if (typeof header !== "string") return false
        const provided = Buffer.from(header)
        return (
          provided.length === expectedAuth.length &&
          timingSafeEqual(provided, expectedAuth)
        )
      }
      const handleHttpRequest = async (
        req: IncomingMessage,
        res: ServerResponse,
      ) => {
        if (!isAuthorized(req)) {
          res.writeHead(401).end()
          return
        }
        const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname
        const match = /^\/(\d+)$/.exec(pathname)
        const endpoint = match ? endpoints[Number(match[1])] : undefined
        if (!endpoint) {
          res.writeHead(404).end()
          return
        }
        const sessionId =
          typeof req.headers["mcp-session-id"] === "string"
            ? req.headers["mcp-session-id"]
            : undefined
        if (sessionId) {
          const existing = endpoint.sessions.get(sessionId)
          if (!existing) {
            res.writeHead(404, { "Content-Type": "application/json" }).end(
              JSON.stringify({
                jsonrpc: "2.0",
                error: { code: -32001, message: "MCP session not found" },
                id: null,
              }),
            )
            return
          }
          await existing.transport.handleRequest(req, res)
          return
        }
        if (req.method !== "POST") {
          res.writeHead(400).end()
          return
        }
        let server: Server
        try {
          server = await endpoint.getPeer().openServer()
        } catch {
          if (!res.headersSent) res.writeHead(503).end()
          return
        }
        let initializedId: string | undefined
        const transport = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => {
            initializedId = id
            endpoint.sessions.set(id, { server, transport })
          },
        })
        transport.onclose = () => {
          if (initializedId) endpoint.sessions.delete(initializedId)
          void server.close().catch(() => {})
        }
        // SDK NodeStreamableHTTPServerTransport and Transport disagree under exactOptionalPropertyTypes.
        await server.connect(transport as Parameters<Server["connect"]>[0])
        try {
          await transport.handleRequest(req, res)
        } catch (error) {
          if (!initializedId) void server.close().catch(() => {})
          throw error
        }
      }
      const httpServer = createHttpServer((req, res) => {
        void handleHttpRequest(req, res).catch(() => {
          if (!res.headersSent) res.writeHead(500).end()
          else res.end()
        })
      })
      closeListeners.push(async () => {
        const stopped = httpServer.listening
          ? new Promise<void>((resolve) => httpServer.close(() => resolve()))
          : Promise.resolve()
        httpServer.closeAllConnections()
        await Promise.allSettled([
          stopped,
          ...endpoints.flatMap((endpoint) => {
            const peer = endpoint.currentPeer()
            return [
              ...[...endpoint.sessions.values()].map(
                async ({ transport, server }) => {
                  await transport.close()
                  await server.close()
                },
              ),
              ...(peer ? [peer.close()] : []),
            ]
          }),
        ])
      })
      const listening = new Promise<void>((resolve, reject) => {
        httpServer.once("error", reject)
        httpServer.listen(0, "127.0.0.1", () => {
          httpServer.off("error", reject)
          resolve()
        })
      })
      const requiredChecks = endpoints
        .filter((endpoint) => endpoint.required)
        .map((endpoint) =>
          endpoint.getPeer().ready.catch((cause: unknown) => {
            if (cause instanceof McpConnectionError)
              throw new EngineSessionStateError(
                `Required MCP server ${endpoint.name}: ${cause.message}`,
                { cause },
              )
            throw cause
          }),
        )
      const outcomes = await Promise.allSettled([listening, ...requiredChecks])
      for (const outcome of outcomes)
        if (outcome.status === "rejected") throw outcome.reason
      signal.throwIfAborted()
      const address = httpServer.address()
      if (!address || typeof address === "string")
        throw new Error("Could not bind loopback HTTP MCP server")
      const headers = [{ name: "Authorization", value: `Bearer ${token}` }]
      const servers: AcpHttpServer[] = endpoints.map((endpoint, index) => ({
        type: "http",
        name: endpoint.name,
        url: `http://127.0.0.1:${address.port}/${index}`,
        headers,
      }))
      return {
        servers,
        close,
        ...(collaboration && { collaboration }),
        ...(computer && { computer }),
      }
    }
    const setups = await Promise.allSettled(
      entries.map(
        async (
          { name, required: requiredServer, preconnect, connect: create },
          index,
        ): Promise<AcpStdioServer> => {
          signal.throwIfAborted()
          const address = directory
            ? join(directory, String(index))
            : `\\\\.\\pipe\\yakitori-mcp-${randomUUID()}`
          const peers = new Set<McpRelayPeer>()
          const connect = () => {
            const result = create()
            peers.add(result)
            return result
          }
          // Preconnect configured servers in parallel with agent bootstrap so
          // optional servers are warm by the time session/new connects.
          let preconnected =
            requiredServer || preconnect ? connect() : undefined
          if (preconnected && !requiredServer)
            void preconnected.ready.catch(() => {})
          const listener = createServer((socket) => {
            const current = preconnected ?? connect()
            preconnected = undefined
            socket.once("error", () => socket.destroy())
            socket.once("close", () => {
              void current.close().finally(() => peers.delete(current))
            })
            void current.attach(socket).catch(() => socket.destroy())
          })
          closeListeners.push(async () => {
            const stopped = listener.listening
              ? new Promise<void>((resolve) => listener.close(() => resolve()))
              : Promise.resolve()
            await Promise.all([
              stopped,
              ...[...peers].map((item) => item.close()),
            ])
          })
          const ready = requiredServer
            ? preconnected?.ready.catch((cause: unknown) => {
                if (cause instanceof McpConnectionError)
                  throw new EngineSessionStateError(
                    `Required MCP server ${name}: ${cause.message}`,
                    { cause },
                  )
                throw cause
              })
            : undefined
          const listening = new Promise<void>((resolve, reject) => {
            listener.once("error", reject)
            listener.listen(address, () => {
              listener.off("error", reject)
              resolve()
            })
          })
          // Wait for the listener before failure cleanup can race its open.
          const outcomes = await Promise.allSettled([listening, ready])
          for (const outcome of outcomes)
            if (outcome.status === "rejected") throw outcome.reason
          return {
            name,
            command: process.execPath,
            args: ["-e", relay, address],
            env: [{ name: "ELECTRON_RUN_AS_NODE", value: "1" }],
          }
        },
      ),
    )
    const servers = setups.map((setup) => {
      if (setup.status === "rejected") throw setup.reason
      return setup.value
    })
    signal.throwIfAborted()
    return {
      servers,
      close,
      ...(collaboration && { collaboration }),
      ...(computer && { computer }),
    }
  } catch (error) {
    await close()
    throw error
  }
}

function createParentHistoryPeer(
  read: EngineParentHistory,
  signal: AbortSignal,
): McpRelayPeer {
  const openServer = () => {
    const server = new Server(
      { name: parentHistoryTool, version: "1" },
      { capabilities: { tools: {} } },
    )
    server.setRequestHandler("tools/list", async () => ({
      tools: [
        {
          name: parentHistoryTool,
          description:
            "Read an omitted item or an original attachment from the frozen parent conversation. Omit both IDs to list what is available.",
          annotations: { readOnlyHint: true, openWorldHint: false },
          inputSchema: {
            type: "object",
            properties: {
              itemId: { type: "string" },
              attachmentId: { type: "string" },
              offset: {
                type: "integer",
                minimum: 0,
                description: "Next offset returned by the previous page.",
              },
            },
            additionalProperties: false,
            not: {
              anyOf: [
                { required: ["attachmentId", "itemId"] },
                { required: ["attachmentId", "offset"] },
              ],
            },
          },
        },
      ],
    }))
    server.setRequestHandler("tools/call", async ({ params }, extra) => {
      signal.throwIfAborted()
      const { itemId, attachmentId, offset, ...unexpected } =
        params.arguments ?? {}
      if (
        params.name !== parentHistoryTool ||
        Object.keys(unexpected).length > 0 ||
        (itemId !== undefined && typeof itemId !== "string") ||
        (attachmentId !== undefined &&
          (typeof attachmentId !== "string" ||
            itemId !== undefined ||
            offset !== undefined)) ||
        (offset !== undefined &&
          (typeof offset !== "number" ||
            !Number.isSafeInteger(offset) ||
            offset < 0))
      )
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          "Invalid parent history request",
        )
      if (attachmentId === undefined)
        return {
          content: [{ type: "text", text: read.readItem(itemId, offset ?? 0) }],
        }
      // Reserve room for the JSON-RPC envelope (including the caller's ID) and
      // account for base64 expansion before reading any attachment bytes.
      const envelopeBytes =
        Buffer.byteLength(JSON.stringify(extra.mcpReq.id)) + 1024
      const maxBytes = Math.max(
        0,
        Math.floor((MAX_MCP_STDIO_BUFFER_BYTES - envelopeBytes) / 4) * 3,
      )
      const attachment = await read.readAttachment(attachmentId, maxBytes)
      signal.throwIfAborted()
      extra.mcpReq.signal.throwIfAborted()
      if ("error" in attachment)
        return {
          isError: true,
          content: [{ type: "text", text: attachment.error }],
        }
      const base64 = attachment.bytes.toString("base64")
      return {
        content: [
          attachment.mediaType === "application/pdf"
            ? {
                type: "resource",
                resource: {
                  uri: `yakitori://parent-attachment/${encodeURIComponent(attachmentId)}`,
                  mimeType: attachment.mediaType,
                  blob: base64,
                },
              }
            : {
                type: "image",
                mimeType: attachment.mediaType,
                data: base64,
              },
        ],
      }
    })
    return server
  }
  return createHostPeer(openServer, signal)
}

function createHostPeer(
  openServer: () => Server,
  signal: AbortSignal,
): McpRelayPeer {
  const servers = new Set<Server>()
  const sockets = new Set<Socket>()
  return {
    ready: Promise.resolve(),
    async openServer() {
      signal.throwIfAborted()
      const server = openServer()
      servers.add(server)
      server.onclose = () => servers.delete(server)
      return server
    },
    async attach(peer: Socket) {
      sockets.add(peer)
      signal.throwIfAborted()
      const server = openServer()
      servers.add(server)
      await server.connect(
        new StdioServerTransport(peer, peer, {
          maxBufferSize: MAX_MCP_STDIO_BUFFER_BYTES,
        }),
      )
    },
    async close() {
      for (const socket of sockets) socket.destroy()
      await Promise.allSettled([...servers].map((server) => server.close()))
    },
  }
}

function createPeer(
  name: string,
  config: McpServerConfig,
  cwd: string,
  environment: NodeJS.ProcessEnv,
  oauth: McpOAuth,
  signal: AbortSignal,
  interaction?: AcpMcpInteraction,
): McpRelayPeer {
  const lifetime = new AbortController()
  const startup = AbortSignal.any([signal, lifetime.signal])
  const servers = new Set<Server>()
  const sockets = new Set<Socket>()
  let closing: Promise<void> | undefined
  const authProvider =
    "url" in config ? oauth.provider(name, config) : undefined
  const client = new McpClient(
    name,
    config,
    () => {
      for (const socket of sockets) socket.destroy()
      for (const server of servers) void server.close().catch(() => {})
    },
    () => {
      for (const server of servers)
        if (server.transport)
          void server.sendToolListChanged().catch(() => {
            for (const socket of sockets) socket.destroy()
          })
    },
    () => {},
    {
      environment,
      ...(authProvider ? { authProvider } : {}),
      ...(interaction && { onElicitation: interaction.request }),
    },
  )
  const ready = client.start(startup).then((initial) => ({
    tools: initial.filter((tool) => isMcpToolEnabled(config, tool.name)),
    resources: client.hasResources(),
  }))
  const buildServer = async () => {
    const state = await ready
    startup.throwIfAborted()
    let tools = state.tools
    const downstream = new Server(
      { name, version: "1" },
      {
        capabilities: {
          tools: { listChanged: true },
          ...(state.resources ? { resources: {} } : {}),
        },
      },
    )
    downstream.setRequestHandler("tools/list", async (_, extra) => {
      tools = (await client.listTools(extra.mcpReq.signal)).filter((tool) =>
        isMcpToolEnabled(config, tool.name),
      )
      return { tools }
    })
    downstream.setRequestHandler("tools/call", ({ params }, extra) => {
      const tool = tools.find((tool) => tool.name === params.name)
      if (!tool)
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          "Unknown MCP tool",
        )
      const turnId = interaction?.currentTurn()
      return client.bindTool(tool)(
        params.arguments ?? {},
        extra.mcpReq.signal,
        {
          workspaceRoot: cwd,
          ...(turnId && { turnId }),
          signal: extra.mcpReq.signal,
        },
      )
    })
    if (state.resources) {
      downstream.setRequestHandler("resources/list", (request, extra) =>
        client.listResources(request.params?.cursor, extra.mcpReq.signal),
      )
      downstream.setRequestHandler(
        "resources/templates/list",
        (request, extra) =>
          client.listResourceTemplates(
            request.params?.cursor,
            extra.mcpReq.signal,
          ),
      )
      downstream.setRequestHandler("resources/read", (request, extra) =>
        client.readResource(request.params.uri, {
          workspaceRoot: cwd,
          signal: extra.mcpReq.signal,
        }),
      )
    }
    servers.add(downstream)
    return downstream
  }
  return {
    ready,
    openServer: buildServer,
    async attach(peer: Socket) {
      sockets.add(peer)
      const downstream = await buildServer()
      await downstream.connect(
        new StdioServerTransport(peer, peer, {
          maxBufferSize: MAX_MCP_STDIO_BUFFER_BYTES,
        }),
      )
    },
    close() {
      closing ??= (async () => {
        lifetime.abort()
        for (const socket of sockets) socket.destroy()
        await Promise.allSettled([ready])
        await Promise.allSettled([
          ...[...servers].map((server) => server.close()),
          client.close(),
        ])
      })()
      return closing
    },
  }
}
