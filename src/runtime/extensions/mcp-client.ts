import {
  type OAuthClientProvider,
  UnauthorizedError,
  Client,
  StreamableHTTPClientTransport,
  SdkHttpError,
  SdkError,
  SdkErrorCode,
  type Transport,
  type CallToolResult,
  type ElicitRequest,
  type ElicitResult,
  ProtocolErrorCode,
  type ListResourcesResult,
  type ListResourceTemplatesResult,
  ProtocolError,
  type ReadResourceResult,
  type Tool,
  type JsonSchemaType,
  type JsonSchemaValidator,
} from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv"
import { MAX_MCP_TIMEOUT_MS, type McpServerConfig } from "./mcp-config.ts"
import type { ToolExecutionContext } from "../tools/types.ts"

export type McpToolDescription = Tool
export type ObjectToolResult = CallToolResult & {
  structuredContent?: Record<string, unknown>
}

// The SDK probes subclasses in place. Spawning a disposable sibling would
// run the configured command twice and consume its first-start side effects.
class ManagedStdioTransport extends StdioClientTransport {}

export type McpElicitationHandler = (
  request: Readonly<{
    serverName: string
    params: ElicitRequest["params"]
    context?: ToolExecutionContext
  }>,
  signal: AbortSignal,
) => Promise<ElicitResult>

// A response can satisfy the wire envelope and still violate the captured tool schema.
export class McpOutputSchemaError extends ProtocolError {}

export class McpConnectionError extends Error {
  readonly code:
    | "initialization_failed"
    | "catalog_invalid"
    | "authentication_required"
    | "disconnected"
    | "timeout"
  readonly retryable: boolean
  constructor(
    message: string,
    options: ErrorOptions & {
      code?: McpConnectionError["code"]
      retryable?: boolean
    } = {},
  ) {
    super(message, options)
    this.name = "McpConnectionError"
    this.code = options.code ?? "initialization_failed"
    this.retryable = options.retryable ?? false
  }
}

// Host safety boundaries, following Codex's bounded discovery. They bound
// untrusted catalogs and framing memory, not the number of user integrations.
const MAX_CATALOG_PAGES = 100
const MAX_CATALOG_TOOLS = 2_048
const MAX_CURSOR_BYTES = 64 * 1024
export const MAX_MCP_STDIO_BUFFER_BYTES = 8 * 1024 * 1024

export class McpClient {
  readonly #client: Client
  readonly #config: McpServerConfig
  readonly #environment: NodeJS.ProcessEnv
  #running = false
  #stdio?: StdioClientTransport
  #startupMs = 0
  #catalogExpiresAt = 0

  get catalogExpiresAt() {
    return this.#catalogExpiresAt
  }

  get diagnostics() {
    return {
      startupMs: this.#startupMs,
      pid: this.#stdio?.pid,
      protocolVersion: this.#client.getNegotiatedProtocolVersion(),
    }
  }
  #closing = false
  #close: Promise<void> | undefined
  #lastError: Error | undefined
  #owners = 1
  readonly #lifetime = new AbortController()
  readonly #activeCalls = new Set<ToolExecutionContext>()
  readonly #onExit: (error: McpConnectionError) => void
  readonly #authProvider: OAuthClientProvider | undefined

  retain(count = 1): void {
    this.#owners += count
  }

  async release(): Promise<void> {
    if (--this.#owners === 0) await this.close()
  }

  constructor(
    name: string,
    config: McpServerConfig,
    onExit: (error: McpConnectionError) => void,
    onToolsChanged: () => void,
    onClosed: () => void,
    options: {
      environment?: NodeJS.ProcessEnv
      authProvider?: OAuthClientProvider
      onElicitation?: McpElicitationHandler
    } = {},
  ) {
    this.#onExit = onExit
    this.#authProvider = options.authProvider
    this.#config = config
    this.#environment = options.environment ?? process.env
    this.#client = new Client(
      { name: "yakitori", version: "0.0.0" },
      {
        // Leave legacy servers that ignore discovery half the startup
        // budget to initialize and list their tools.
        versionNegotiation: {
          mode: "auto",
          probe: {
            timeoutMs: Math.ceil((config.startupTimeoutMs ?? 10_000) / 2),
          },
        },
        inputRequired: { autoFulfill: true },
        listChanged: {
          tools: {
            autoRefresh: false,
            debounceMs: 0,
            onChanged: onToolsChanged,
          },
        },
        ...(options.onElicitation
          ? { capabilities: { elicitation: { form: {}, url: {} } } }
          : {}),
      },
    )
    if (options.onElicitation) {
      this.#client.setRequestHandler(
        "elicitation/create",
        async (request, extra) => {
          const params = request.params
          if (!options.onElicitation) return { action: "decline" }
          const active = [...this.#activeCalls]
          const first = active[0]
          let context = active.length === 1 ? active[0] : undefined
          if (
            active.length > 1 &&
            first !== undefined &&
            active.every(
              (call) =>
                call.rolloutId === first.rolloutId &&
                call.turnId === first.turnId,
            )
          ) {
            const {
              toolCallId: _toolCallId,
              signal: _signal,
              ...shared
            } = first
            context = shared
          }
          const signals = [extra.mcpReq.signal, this.#lifetime.signal]
          if (context?.signal) signals.push(context.signal)
          const signal = AbortSignal.any(signals)
          signal.throwIfAborted()
          const result = await options.onElicitation(
            {
              serverName: name,
              params,
              ...(context === undefined ? {} : { context }),
            },
            signal,
          )
          signal.throwIfAborted()
          if (params.mode !== "url" && result.action === "accept") {
            const validate = new AjvJsonSchemaValidator().getValidator(
              params.requestedSchema as JsonSchemaType,
            )
            const validation = validate(result.content ?? {})
            if (!validation.valid)
              throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                `Invalid elicitation response: ${validation.errorMessage}`,
              )
          }
          return result
        },
      )
    }
    this.#client.onerror = (error) => {
      this.#lastError = error
      this.handleRequestFailure(error)
    }
    this.#client.onclose = () => {
      const wasRunning = this.#running
      this.#running = false
      this.#lifetime.abort()
      onClosed()
      if (!this.#closing && wasRunning)
        onExit(
          new McpConnectionError(`MCP server ${name} disconnected.`, {
            cause: this.#lastError,
            code: "disconnected",
            retryable: true,
          }),
        )
    }
  }

  isRunning(): boolean {
    return this.#running
  }

  // Only the native computer binding installs this handler, for exactly the
  // lifetime of the turn that used this helper (including gaps between calls).
  onComputerEvents(
    handler:
      | {
          windowInput(): Promise<void>
          previewTarget(params: unknown): void
        }
      | undefined,
  ): void {
    if (!handler) {
      delete this.#client.fallbackNotificationHandler
      return
    }
    this.#client.fallbackNotificationHandler = async ({ method, params }) => {
      if (method === "notifications/yakitori/window-input")
        await handler.windowInput()
      if (method === "notifications/yakitori/preview-target")
        handler.previewTarget(params)
    }
  }

  hasResources(): boolean {
    return this.#client.getServerCapabilities()?.resources !== undefined
  }

  async listResources(
    cursor?: string,
    signal?: AbortSignal,
  ): Promise<ListResourcesResult> {
    try {
      return await this.#client.request(
        {
          method: "resources/list",
          params: cursor === undefined ? {} : { cursor },
        },
        {
          timeout: this.#config.toolTimeoutMs ?? 60_000,
          ...(signal === undefined ? {} : { signal }),
        },
      )
    } catch (error) {
      this.handleRequestFailure(error)
      throw error
    }
  }

  async listResourceTemplates(
    cursor?: string,
    signal?: AbortSignal,
  ): Promise<ListResourceTemplatesResult> {
    try {
      return await this.#client.request(
        {
          method: "resources/templates/list",
          params: cursor === undefined ? {} : { cursor },
        },
        {
          timeout: this.#config.toolTimeoutMs ?? 60_000,
          ...(signal === undefined ? {} : { signal }),
        },
      )
    } catch (error) {
      this.handleRequestFailure(error)
      throw error
    }
  }

  async readResource(
    uri: string,
    context: ToolExecutionContext,
  ): Promise<ReadResourceResult> {
    const cancellation = new AbortController()
    const activeContext = {
      ...context,
      signal: context.signal
        ? AbortSignal.any([context.signal, cancellation.signal])
        : cancellation.signal,
    }
    this.#activeCalls.add(activeContext)
    try {
      return await this.#client.request(
        { method: "resources/read", params: { uri } },
        {
          timeout: this.#config.toolTimeoutMs ?? 60_000,
          ...(context.signal === undefined ? {} : { signal: context.signal }),
        },
      )
    } catch (error) {
      this.handleRequestFailure(error)
      throw error
    } finally {
      cancellation.abort()
      this.#activeCalls.delete(activeContext)
    }
  }

  async start(cancellation?: AbortSignal): Promise<readonly Tool[]> {
    const started = performance.now()
    cancellation?.throwIfAborted()
    const config = this.#config
    for (const value of [config.startupTimeoutMs, config.toolTimeoutMs]) {
      if (
        value !== undefined &&
        (!Number.isInteger(value) || value < 1 || value > MAX_MCP_TIMEOUT_MS)
      )
        throw new McpConnectionError(
          "MCP timeout is outside the host timer range.",
        )
    }
    const timeout = config.startupTimeoutMs ?? 10_000
    const deadline = AbortSignal.timeout(timeout)
    const signal = AbortSignal.any([
      deadline,
      this.#lifetime.signal,
      ...(cancellation ? [cancellation] : []),
    ])
    try {
      if ("command" in config) {
        const createTransport = () =>
          new ManagedStdioTransport({
            command: config.command,
            args: [...(config.args ?? [])],
            ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
            env: Object.fromEntries(
              Object.entries({ ...this.#environment, ...config.env }).filter(
                (entry): entry is [string, string] => entry[1] !== undefined,
              ),
            ),
            stderr: "ignore",
            maxBufferSize: MAX_MCP_STDIO_BUFFER_BYTES,
          })
        const transport = createTransport()
        this.#stdio = transport
        // During negotiation the transport hasn't been handed to Client yet.
        const abort = () => void transport.close()
        signal.addEventListener("abort", abort, { once: true })
        try {
          await this.#client.connect(transport, { signal, timeout })
        } catch (error) {
          signal.throwIfAborted()
          // Some legacy servers exit on any pre-initialize message. Only this
          // precise probe outcome allows a second spawn, never a tool failure.
          if (
            !(
              error instanceof SdkError &&
              error.code === SdkErrorCode.EraNegotiationFailed &&
              error.message.includes(
                "connection closed during the server/discover probe",
              )
            )
          )
            throw error
          this.#stdio = createTransport()
          await this.#client.connect(this.#stdio, {
            signal,
            timeout,
            prior: { kind: "legacy" },
          })
        } finally {
          signal.removeEventListener("abort", abort)
        }
      } else {
        const headers = new Headers(config.httpHeaders)
        for (const [header, variable] of Object.entries(
          config.envHttpHeaders ?? {},
        )) {
          const value = this.#environment[variable]
          if (value === undefined)
            throw new McpConnectionError(
              `MCP header environment variable ${variable} is not set.`,
            )
          headers.set(header, value)
        }
        if (config.bearerTokenEnvVar !== undefined) {
          const token = this.#environment[config.bearerTokenEnvVar]
          if (token === undefined)
            throw new McpConnectionError(
              `MCP bearer token environment variable ${config.bearerTokenEnvVar} is not set.`,
            )
          headers.set("Authorization", `Bearer ${token}`)
        }
        const transport = new StreamableHTTPClientTransport(
          new URL(config.url),
          {
            requestInit: { headers },
            ...(this.#authProvider === undefined
              ? {}
              : { authProvider: this.#authProvider }),
            // Do not forward credentials or tool bodies to redirect destinations.
            fetch: async (input, init) => {
              const initializing = isInitializationBody(init?.body)
              const response = await fetch(input, {
                ...init,
                ...(initializing
                  ? {
                      signal: init?.signal
                        ? AbortSignal.any([init.signal, signal])
                        : signal,
                    }
                  : {}),
                redirect: "error",
              })
              // The SDK retries authenticated requests. Only initialization may
              // do that: retire failed calls and authenticate the next connection.
              // Inspect this request, not connection state: another parallel call
              // may already have retired the connection when this response arrives.
              if (response.status === 401 || response.status === 403) {
                if (!this.#authProvider || !initializing)
                  throw new UnauthorizedError("MCP authentication is required.")
              }
              return response
            },
          },
        )
        // SDK declarations do not enable exactOptionalPropertyTypes: its
        // sessionId getter returns undefined until initialization.
        await this.#client.connect(transport as Transport, { signal, timeout })
      }
      this.#running = true
      const tools = await this.listTools(signal)
      this.#startupMs = Math.round(performance.now() - started)
      return tools
    } catch (cause) {
      if (cause instanceof McpConnectionError) throw cause
      if (
        (cause instanceof SdkError &&
          cause.code === SdkErrorCode.EraNegotiationFailed) ||
        (cause instanceof ProtocolError &&
          cause.code === ProtocolErrorCode.UnsupportedProtocolVersion)
      )
        throw new McpConnectionError("MCP protocol negotiation failed.", {
          cause,
        })
      if (
        cause instanceof UnauthorizedError ||
        (cause instanceof SdkHttpError &&
          (cause.status === 401 || cause.status === 403))
      )
        throw new McpConnectionError("MCP authentication is required.", {
          cause,
          code: "authentication_required",
        })
      if (
        signal.aborted ||
        (cause instanceof SdkError &&
          cause.code === SdkErrorCode.RequestTimeout)
      )
        throw new McpConnectionError("MCP initialization timed out.", {
          cause,
          code: "timeout",
          retryable: true,
        })
      const disconnected = isDisconnected(cause)
      throw new McpConnectionError("MCP initialization failed.", {
        cause,
        code: disconnected ? "disconnected" : "initialization_failed",
        retryable: disconnected,
      })
    }
  }

  async listTools(
    signal = AbortSignal.timeout(this.#config.startupTimeoutMs ?? 10_000),
  ): Promise<readonly Tool[]> {
    if (!this.#client.getServerCapabilities()?.tools) return []
    const tools: Tool[] = []
    // Legacy catalogs are hints for this application lifetime. A modern
    // server must opt into reuse. The least cacheable page wins.
    const legacy = this.#client.getProtocolEra() === "legacy"
    let expiresAt = Infinity
    const cursors = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < MAX_CATALOG_PAGES; page++) {
      signal.throwIfAborted()
      const result = await this.#client.request(
        {
          method: "tools/list",
          params: cursor === undefined ? {} : { cursor },
        },
        { signal },
      )
      if (result.tools.length > MAX_CATALOG_TOOLS - tools.length)
        throw new McpConnectionError(
          "MCP catalog exceeds the host tool-count safety boundary.",
          { code: "catalog_invalid" },
        )
      tools.push(...result.tools)
      if (!legacy)
        expiresAt = Math.min(
          expiresAt,
          Date.now() + (typeof result.ttlMs === "number" ? result.ttlMs : 0),
        )
      cursor = result.nextCursor
      if (cursor === undefined) {
        this.#catalogExpiresAt = expiresAt
        return tools
      }
      if (Buffer.byteLength(cursor) > MAX_CURSOR_BYTES || cursors.has(cursor))
        throw new McpConnectionError(
          "MCP catalog returned an oversized or repeated cursor.",
          { code: "catalog_invalid" },
        )
      cursors.add(cursor)
    }
    throw new McpConnectionError(
      "MCP catalog exceeds the host pagination safety boundary.",
      { code: "catalog_invalid" },
    )
  }

  // The native computer contract only permits objects. Generic MCP 2026 tools
  // may also return arrays and primitives, so validate at this boundary.
  bindObjectTool(tool: Tool) {
    const call = this.bindTool(tool)
    return async (
      ...args: Parameters<typeof call>
    ): Promise<ObjectToolResult> => {
      const result = await call(...args)
      const value = result.structuredContent
      if (
        value !== undefined &&
        (!value || typeof value !== "object" || Array.isArray(value))
      )
        throw new McpOutputSchemaError(
          ProtocolErrorCode.InvalidParams,
          "Expected an MCP result object.",
        )
      return result as ObjectToolResult
    }
  }

  // Like Codex PreparedMcpCall, each RuntimeTool owns its invocation metadata.
  // SDK listTools/callTool mutate/read a shared latest-catalog cache, so use
  // its protocol and schema primitives without that mutable convenience layer.
  bindTool(
    tool: Tool,
  ): (
    input: unknown,
    signal?: AbortSignal,
    context?: ToolExecutionContext,
  ) => Promise<CallToolResult> {
    const name = tool.name
    const requiresTask = tool.execution?.taskSupport === "required"
    // Isolate schema IDs between tools and revisions, as well as the validator.
    // SDK Tool and validator declarations disagree under exactOptionalPropertyTypes.
    let validate: JsonSchemaValidator<unknown> | undefined
    if (tool.outputSchema !== undefined) {
      try {
        validate = new AjvJsonSchemaValidator().getValidator(
          tool.outputSchema as JsonSchemaType,
        )
      } catch (cause) {
        throw new McpConnectionError(
          `MCP tool ${name} has an invalid output schema.`,
          { code: "catalog_invalid", cause },
        )
      }
    }
    return async (input, signal, context) => {
      signal?.throwIfAborted()
      if (requiresTask)
        throw new ProtocolError(
          ProtocolErrorCode.InvalidRequest,
          `MCP tool ${name} requires task-based execution, which is not supported.`,
        )
      if (typeof input !== "object" || input === null || Array.isArray(input))
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          "MCP tool arguments must be an object.",
        )
      // A failed side-effecting call is never automatically replayed.
      const cancellation = new AbortController()
      const activeContext =
        context === undefined
          ? undefined
          : {
              ...context,
              signal: signal
                ? AbortSignal.any([signal, cancellation.signal])
                : cancellation.signal,
            }
      if (activeContext) this.#activeCalls.add(activeContext)
      let result: CallToolResult
      try {
        result = await this.#client.request(
          {
            method: "tools/call",
            params: { name, arguments: input as Record<string, unknown> },
          },
          {
            timeout: this.#config.toolTimeoutMs ?? 60_000,
            ...(signal === undefined ? {} : { signal }),
          },
        )
      } catch (error) {
        this.handleRequestFailure(error)
        throw error
      } finally {
        cancellation.abort()
        if (activeContext) this.#activeCalls.delete(activeContext)
      }
      if (validate !== undefined) {
        if (result.structuredContent === undefined && !result.isError)
          throw new McpOutputSchemaError(
            ProtocolErrorCode.InvalidRequest,
            `MCP tool ${name} did not return its declared structured output.`,
          )
        if (result.structuredContent !== undefined) {
          const validation = validate(result.structuredContent)
          if (!validation.valid)
            throw new McpOutputSchemaError(
              ProtocolErrorCode.InvalidParams,
              `MCP tool ${name} returned invalid structured output: ${validation.errorMessage}`,
            )
        }
      }
      return result
    }
  }

  close(): Promise<void> {
    this.#closing = true
    this.#running = false
    this.#lifetime.abort()
    this.#close ??= this.#client.close()
    return this.#close
  }

  handleRequestFailure(cause: unknown): void {
    const authentication =
      cause instanceof UnauthorizedError ||
      (cause instanceof SdkHttpError &&
        (cause.status === 401 || cause.status === 403))
    if (!this.#running || (!authentication && !isDisconnected(cause))) return
    this.#running = false
    this.#onExit(
      new McpConnectionError(
        authentication
          ? "MCP authentication is required."
          : "MCP connection was lost; the call was not replayed.",
        {
          cause,
          code: authentication ? "authentication_required" : "disconnected",
          retryable: !authentication || this.#authProvider !== undefined,
        },
      ),
    )
    void this.close()
  }
}

function isInitializationBody(body: unknown): boolean {
  if (typeof body !== "string") return false
  try {
    const message: unknown = JSON.parse(body)
    return (
      typeof message === "object" &&
      message !== null &&
      "method" in message &&
      (message.method === "initialize" || message.method === "server/discover")
    )
  } catch (error) {
    if (error instanceof SyntaxError) return false
    throw error
  }
}

export function isMcpReplyUnconfirmed(error: unknown): boolean {
  return (
    error instanceof McpOutputSchemaError ||
    isDisconnected(error) ||
    (error instanceof SdkError &&
      (error.code === SdkErrorCode.RequestTimeout ||
        error.code === SdkErrorCode.InvalidResult))
  )
}

function isDisconnected(error: unknown): boolean {
  if (error instanceof SdkHttpError)
    return (
      error.status === 404 ||
      error.status === 408 ||
      error.status === 429 ||
      error.status >= 500
    )
  if (error instanceof SdkError)
    return error.code === SdkErrorCode.ConnectionClosed
  if (error instanceof TypeError && error.message === "fetch failed")
    return true
  if (error instanceof Error && "code" in error)
    return [
      "ECONNRESET",
      "ECONNREFUSED",
      "EPIPE",
      "ETIMEDOUT",
      "EAI_AGAIN",
    ].includes(String(error.code))
  return false
}
