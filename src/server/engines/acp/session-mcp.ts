import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js"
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

type AcpStdioServer = Readonly<{
  name: string
  command: string
  args: readonly string[]
  env: readonly { name: string; value: string }[]
}>

export type AcpMcpInteraction = Readonly<{
  currentTurn(): string | undefined
  request: McpElicitationHandler
}>

export type AcpSessionMcp = Readonly<{
  servers: readonly AcpStdioServer[]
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
): Promise<AcpSessionMcp> {
  // The bundled desktop server requires Yakitori's native turn ownership and cleanup.
  const entries = Object.entries(configs)
    .filter(
      ([name, config]) =>
        name !== computerUseServerName &&
        (readParentHistory === undefined || name !== parentHistoryTool) &&
        config.enabled !== false,
    )
    .map(([name, config]) => ({
      name,
      required: config.required,
      connect: () =>
        createPeer(name, config, cwd, environment, oauth, signal, interaction),
    }))
  if (readParentHistory)
    entries.push({
      name: parentHistoryTool,
      required: false,
      connect: () => createParentHistoryPeer(readParentHistory, signal),
    })
  if (!entries.length) return { servers: [], close: async () => {} }
  const directory =
    process.platform === "win32"
      ? undefined
      : await mkdtemp(join(tmpdir(), "ymcp-"))
  const closeListeners: (() => Promise<void>)[] = []
  let closing: Promise<void> | undefined
  const close = () => {
    closing ??= (async () => {
      try {
        await Promise.all(closeListeners.map((cleanup) => cleanup()))
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true })
      }
    })()
    return closing
  }
  try {
    const setups = await Promise.allSettled(
      entries.map(
        async (
          { name, required: requiredServer, connect: create },
          index,
        ): Promise<AcpStdioServer> => {
          signal.throwIfAborted()
          const address = directory
            ? join(directory, String(index))
            : `\\\\.\\pipe\\yakitori-mcp-${randomUUID()}`
          const peers = new Set<ReturnType<typeof createPeer>>()
          const connect = () => {
            const result = create()
            peers.add(result)
            return result
          }
          let required = requiredServer ? connect() : undefined
          const listener = createServer((socket) => {
            const current = required ?? connect()
            required = undefined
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
          const ready = required?.ready.catch((cause: unknown) => {
            if (cause instanceof McpConnectionError)
              throw new EngineSessionStateError(
                `Required MCP server ${name}: ${cause.message}`,
                { cause },
              )
            throw cause
          })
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
    return { servers, close }
  } catch (error) {
    await close()
    throw error
  }
}

function createParentHistoryPeer(
  read: EngineParentHistory,
  signal: AbortSignal,
) {
  const server = new Server(
    { name: parentHistoryTool, version: "1" },
    { capabilities: { tools: {} } },
  )
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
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
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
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
      throw new McpError(
        ErrorCode.InvalidParams,
        "Invalid parent history request",
      )
    if (attachmentId === undefined)
      return {
        content: [{ type: "text", text: read.readItem(itemId, offset ?? 0) }],
      }
    // Reserve room for the JSON-RPC envelope (including the caller's ID) and
    // account for base64 expansion before reading any attachment bytes.
    const envelopeBytes =
      Buffer.byteLength(JSON.stringify(extra.requestId)) + 1024
    const maxBytes = Math.max(
      0,
      Math.floor((MAX_MCP_STDIO_BUFFER_BYTES - envelopeBytes) / 4) * 3,
    )
    const attachment = await read.readAttachment(attachmentId, maxBytes)
    signal.throwIfAborted()
    extra.signal.throwIfAborted()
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
          : { type: "image", mimeType: attachment.mediaType, data: base64 },
      ],
    }
  })
  let socket: Socket | undefined
  return {
    ready: Promise.resolve(server),
    async attach(peer: Socket) {
      socket = peer
      signal.throwIfAborted()
      await server.connect(
        new StdioServerTransport(peer, peer, {
          maxBufferSize: MAX_MCP_STDIO_BUFFER_BYTES,
        }),
      )
    },
    async close() {
      socket?.destroy()
      await server.close()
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
) {
  const lifetime = new AbortController()
  const startup = AbortSignal.any([signal, lifetime.signal])
  let server: Server | undefined
  let socket: Socket | undefined
  let closing: Promise<void> | undefined
  const authProvider =
    "url" in config ? oauth.provider(name, config) : undefined
  const client = new McpClient(
    name,
    config,
    () => socket?.destroy(),
    () => {
      if (server?.transport)
        void server.sendToolListChanged().catch(() => socket?.destroy())
    },
    () => {},
    {
      environment,
      ...(authProvider ? { authProvider } : {}),
      ...(interaction && { onElicitation: interaction.request }),
    },
  )
  const ready = client.start(startup).then((initial) => {
    let tools = initial.filter((tool) => isMcpToolEnabled(config, tool.name))
    const resources = client.hasResources()
    const downstream = new Server(
      { name, version: "1" },
      {
        capabilities: {
          tools: { listChanged: true },
          ...(resources ? { resources: {} } : {}),
        },
      },
    )
    downstream.setRequestHandler(ListToolsRequestSchema, async (_, extra) => {
      tools = (await client.listTools(extra.signal)).filter((tool) =>
        isMcpToolEnabled(config, tool.name),
      )
      return { tools }
    })
    downstream.setRequestHandler(CallToolRequestSchema, ({ params }, extra) => {
      const tool = tools.find((tool) => tool.name === params.name)
      if (!tool) throw new McpError(ErrorCode.InvalidParams, "Unknown MCP tool")
      const turnId = interaction?.currentTurn()
      return client.bindTool(tool)(params.arguments ?? {}, extra.signal, {
        workspaceRoot: cwd,
        ...(turnId && { turnId }),
        signal: extra.signal,
      })
    })
    if (resources) {
      downstream.setRequestHandler(
        ListResourcesRequestSchema,
        (request, extra) =>
          client.listResources(request.params?.cursor, extra.signal),
      )
      downstream.setRequestHandler(
        ListResourceTemplatesRequestSchema,
        (request, extra) =>
          client.listResourceTemplates(request.params?.cursor, extra.signal),
      )
      downstream.setRequestHandler(
        ReadResourceRequestSchema,
        (request, extra) =>
          client.readResource(request.params.uri, {
            workspaceRoot: cwd,
            signal: extra.signal,
          }),
      )
    }
    server = downstream
    return downstream
  })
  return {
    ready,
    async attach(peer: Socket) {
      socket = peer
      const downstream = await ready
      startup.throwIfAborted()
      await downstream.connect(
        new StdioServerTransport(peer, peer, {
          maxBufferSize: MAX_MCP_STDIO_BUFFER_BYTES,
        }),
      )
    },
    close() {
      closing ??= (async () => {
        lifetime.abort()
        socket?.destroy()
        await Promise.allSettled([ready])
        await Promise.all([server?.close(), client.close()])
      })()
      return closing
    },
  }
}
