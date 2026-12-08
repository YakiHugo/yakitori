import { randomUUID } from "node:crypto"
import { isAbsolute } from "node:path"
import { isBrowserNavigation } from "../../../protocol/workspace-browser-url.ts"
import type {
  EngineAdapter,
  EngineBinding,
  EngineCapabilities,
  EngineEvent,
  EngineHistoryPage,
  EngineInput,
  EngineParentHistory,
  EnginePermissionResponse,
  EngineSendResult,
} from "../engine.ts"
import { EngineSessionStateError } from "../engine.ts"
import {
  acpElicitationParams,
  antigravityChoiceForm,
  type AcpElicitor,
} from "./elicitation.ts"
import { readAcpHistoryPage } from "./history.ts"
import { initializeAcp } from "./initialize.ts"
import type { AcpMcpInteraction, AcpSessionMcp } from "./session-mcp.ts"
import {
  type AcpCommand,
  AcpRpcError,
  AcpStdioConnection,
  object,
} from "./stdio.ts"

type BindInput = Pick<EngineBinding, "cwd" | "appSessionId"> & {
  projectId?: string
  selectedModel?: string
  recordIntent?: () => void
  openParentHistory?: (nativeFork: boolean) => EngineParentHistory | undefined
  forkSource?: () => string | undefined
  engineSessionId?: string
}

type Permission = {
  turnId: string
  options: Set<string>
  resolve: (outcome: unknown) => void
}
type Session = {
  binding: EngineBinding
  connection?: AcpStdioConnection
  capabilities?: EngineCapabilities
  supportsClose?: boolean
  startupUpdates: { sessionId: string; update: Record<string, unknown> }[]
  startupConfigOptions?: unknown[]
  observingBackground: boolean
  backgroundTurnId?: string
  messageTurns: Map<string, string>
  tools: Map<string, { turnId: string; background: boolean; open: boolean }>
  listeners: Set<(event: EngineEvent) => void>
  backlog: EngineEvent[]
  requests: Map<string, EngineSendResult>
  permissions: Map<string, Permission>
  elicitations: Map<AbortController, string>
  antigravity: boolean
  parentHistoryAvailable?: boolean
  active?: { turnId: string; cancelling: boolean }
  connected: boolean
  loading?: boolean
  controls: readonly AcpConfigControl[]
  unrestoredModel?: string
  configuring?: boolean
  preparingPrompt?: boolean
}

export type AcpEngineOptions = AcpCommand & {
  id: string
  elicit?: AcpElicitor
  resolveEnvironment?: (cwd: string) => Promise<NodeJS.ProcessEnv>
  openSessionMcp?: (
    cwd: string,
    projectId: string | undefined,
    environment: NodeJS.ProcessEnv,
    signal: AbortSignal,
    interaction: AcpMcpInteraction | undefined,
    configuration: Readonly<{
      includeConfigured: boolean
      readParentHistory?: EngineParentHistory | undefined
    }>,
  ) => Promise<AcpSessionMcp | undefined>
  authenticationRequiredHint?: string
  onStderr?: (text: string) => void
  initializeTimeoutMs?: number
  readAttachment?: (source: AssetSource) => Promise<Buffer>
}

/** Full-agent ACP v1 boundary; never used as a ModelProvider. */
export function createAcpEngine(options: AcpEngineOptions): AcpEngine {
  return new AcpEngine(options)
}

export class AcpEngine implements EngineAdapter {
  readonly id: string
  private connections = new Map<
    AcpStdioConnection,
    {
      environment: NodeJS.ProcessEnv
      lifetime: AbortController
      mcp?: Promise<AcpSessionMcp | undefined>
      closing?: Promise<void>
    }
  >()
  private connecting: Promise<void> | undefined
  private closed = false
  private sessions = new Map<string, Session>()
  private bindingRequests = new Map<string, Promise<EngineBinding>>()
  private negotiated: EngineCapabilities = {
    resume: false,
    load: false,
    list: false,
    fork: false,
    steer: false,
    queue: false,
    subagents: false,
  }

  private options: AcpEngineOptions
  constructor(options: AcpEngineOptions) {
    this.options = options
    this.id = options.id
  }
  get capabilities(): EngineCapabilities {
    return this.negotiated
  }

  connect(): Promise<void> {
    if (this.closed) return Promise.reject(new Error("ACP engine is closed"))
    if (this.connecting) return this.connecting
    this.connecting = this.withCatalogConnection(() => {}).finally(() => {
      this.connecting = undefined
    })
    return this.connecting
  }

  listSessions(
    input: Readonly<{ cursor?: string; cwd?: string }> = {},
  ): Promise<EngineHistoryPage> {
    if (input.cwd !== undefined && !isAbsolute(input.cwd))
      return Promise.reject(
        new EngineSessionStateError("ACP history cwd must be absolute"),
      )
    return this.withCatalogConnection((connection, capabilities) => {
      if (!capabilities.list)
        throw new EngineSessionStateError(
          "External agent does not support session/list",
        )
      const historyAccess = capabilities.load
        ? "load"
        : capabilities.resume
          ? "resume"
          : "list"
      return readAcpHistoryPage(connection, input, historyAccess)
    })
  }

  private async withCatalogConnection<T>(
    use: (
      connection: AcpStdioConnection,
      capabilities: EngineCapabilities,
    ) => T | Promise<T>,
  ): Promise<T> {
    const connection = await this.openConnection(
      this.options.cwd ?? process.cwd(),
    )
    try {
      const { capabilities } = await initializeAcp(
        connection,
        this.options.initializeTimeoutMs,
      )
      this.negotiated = capabilities
      return await use(connection, capabilities)
    } finally {
      await this.closeConnection(connection)
    }
  }

  private async openConnection(
    cwd: string,
    session?: Session,
  ): Promise<AcpStdioConnection> {
    if (this.closed) throw new Error("ACP engine is closed")
    const shellEnvironment = this.options.resolveEnvironment
      ? await this.options.resolveEnvironment(cwd)
      : process.env
    if (this.closed) throw new Error("ACP engine is closed")
    if (session && this.sessions.get(session.binding.appSessionId) !== session)
      throw new Error("ACP session was released")
    const environment = { ...shellEnvironment, ...this.options.env }
    const connection = new AcpStdioConnection(
      {
        ...this.options,
        cwd,
        env: environment,
      },
      {
        notification: (method, params) => {
          if (session) this.notification(session, method, params)
        },
        request: (method, params) => this.request(session, method, params),
        disconnected: (error) => {
          if (session?.connection === connection) {
            delete session.connection
            session.connected = false
            const interrupted = new Set(
              [...session.permissions.values()].map(
                (permission) => permission.turnId,
              ),
            )
            for (const tool of session.tools.values())
              if (tool.background && tool.open) interrupted.add(tool.turnId)
            if (session.active) interrupted.add(session.active.turnId)
            delete session.active
            delete session.backgroundTurnId
            session.messageTurns.clear()
            session.tools.clear()
            this.cancelTurnRequests(session)
            for (const turnId of interrupted)
              this.emit(session, {
                type: "turn.status",
                turnId,
                status: "disconnected",
                message: error.message,
              })
            if (session.observingBackground) {
              session.observingBackground = false
              this.emit(session, { type: "observation.ended" })
            }
          }
          void this.closeConnection(connection)
        },
        ...(this.options.authenticationRequiredHint
          ? {
              authenticationRequiredHint:
                this.options.authenticationRequiredHint,
            }
          : {}),
        ...(this.options.onStderr ? { stderr: this.options.onStderr } : {}),
      },
    )
    this.connections.set(connection, {
      environment,
      lifetime: new AbortController(),
    })
    if (session) session.connection = connection
    return connection
  }

  private closeConnection(connection: AcpStdioConnection): Promise<void> {
    const resources = this.connections.get(connection)
    if (!resources) return connection.close()
    if (!resources.closing) {
      resources.lifetime.abort()
      // Disconnect can be reported synchronously by close(). Publish the fence first.
      resources.closing = Promise.resolve().then(async () => {
        try {
          await Promise.all([
            connection.close(),
            // A failed MCP startup cleans up its partially opened servers itself.
            resources.mcp?.then(
              (mcp) => mcp?.close(),
              () => {},
            ),
          ])
        } finally {
          this.connections.delete(connection)
        }
      })
    }
    return resources.closing
  }

  bind(input: BindInput): Promise<EngineBinding> {
    return this.queueBind(input, false)
  }

  attachSession(
    input: Readonly<{
      appSessionId: string
      engineSessionId: string
      cwd: string
    }>,
  ): Promise<EngineBinding> {
    if (!input.engineSessionId.trim())
      return Promise.reject(
        new EngineSessionStateError("Missing external session ID"),
      )
    return this.queueBind(input, true)
  }

  private queueBind(
    input: BindInput,
    observeHistory: boolean,
  ): Promise<EngineBinding> {
    const pending = this.bindingRequests.get(input.appSessionId)
    if (pending)
      return pending.then(() => this.queueBind(input, observeHistory))
    const binding = this.bindSession(input, observeHistory).finally(() =>
      this.bindingRequests.delete(input.appSessionId),
    )
    this.bindingRequests.set(input.appSessionId, binding)
    return binding
  }

  private async bindSession(
    input: BindInput,
    observeHistory: boolean,
  ): Promise<EngineBinding> {
    if (!isAbsolute(input.cwd))
      throw new Error("ACP session cwd must be absolute")
    if (this.closed) throw new Error("ACP engine is closed")
    const old = this.sessions.get(input.appSessionId)
    if (old?.connected) {
      if (
        old.binding.cwd !== input.cwd ||
        (input.engineSessionId &&
          old.binding.engineSessionId !== input.engineSessionId)
      ) {
        throw new Error("Cannot rebind an active ACP session")
      }
      return old.binding
    }
    const engineSessionId =
      input.engineSessionId ?? old?.binding.engineSessionId
    if (
      engineSessionId &&
      [...this.sessions.values()].some(
        (session) =>
          session.binding.appSessionId !== input.appSessionId &&
          session.binding.engineSessionId === engineSessionId,
      )
    ) {
      throw new Error("ACP session is already bound to another app session")
    }
    const session: Session = old ?? {
      binding: {
        engineId: this.id,
        appSessionId: input.appSessionId,
        engineSessionId: engineSessionId ?? "",
        cwd: input.cwd,
      },
      messageTurns: new Map(),
      tools: new Map(),
      startupUpdates: [],
      observingBackground: false,
      listeners: new Set(),
      backlog: [],
      requests: new Map(),
      permissions: new Map(),
      elicitations: new Map(),
      antigravity: false,
      connected: false,
      controls: [],
    }
    if (
      old &&
      (old.binding.cwd !== input.cwd ||
        old.binding.engineSessionId !== engineSessionId)
    ) {
      throw new Error("ACP reconnect must retain the session binding")
    }
    this.sessions.set(input.appSessionId, session)
    let connection: AcpStdioConnection | undefined
    try {
      connection = await this.openConnection(input.cwd, session)
      const {
        result: initialization,
        capabilities,
        supportsSessionClose,
      } = await initializeAcp(
        connection,
        this.options.initializeTimeoutMs,
        this.options.elicit !== undefined,
      )
      this.negotiated = capabilities
      session.capabilities = capabilities
      session.supportsClose = supportsSessionClose
      session.antigravity =
        initialization.agentInfo != null &&
        object(initialization.agentInfo).name === "Antigravity ACP Server"
      const resources = this.connections.get(connection)
      if (!resources || resources.lifetime.signal.aborted)
        throw new Error("ACP session disconnected")
      const source =
        !engineSessionId && capabilities.fork ? input.forkSource?.() : undefined
      const readParentHistory = input.openParentHistory?.(source !== undefined)
      if (
        (session.antigravity || readParentHistory) &&
        this.options.openSessionMcp
      ) {
        resources.mcp = this.options.openSessionMcp(
          input.cwd,
          input.projectId,
          resources.environment,
          resources.lifetime.signal,
          this.mcpInteraction(session),
          {
            includeConfigured: session.antigravity,
            readParentHistory,
          },
        )
      }
      const mcp = await resources.mcp
      session.parentHistoryAvailable =
        mcp?.servers.some(({ name }) => name === parentHistoryTool) ?? false
      resources.lifetime.signal.throwIfAborted()
      const params = { cwd: input.cwd, mcpServers: mcp?.servers ?? [] }
      let result: Record<string, unknown>
      if (engineSessionId) {
        if (!capabilities.load && !capabilities.resume)
          throw new EngineSessionStateError(
            "External agent cannot reconnect: no session resume/load capability",
          )
        // First takeover requests the transcript; a local reconnect already has one.
        const method =
          capabilities.load && (observeHistory || !capabilities.resume)
            ? "session/load"
            : "session/resume"
        session.loading = method === "session/load"
        result = object(
          await connection.request(method, {
            ...params,
            sessionId: engineSessionId,
          }),
        )
        if (
          result.sessionId !== undefined &&
          result.sessionId !== engineSessionId
        )
          throw new EngineSessionStateError(
            "External agent returned a different session ID",
          )
      } else {
        input.recordIntent?.()
        result = object(
          source === undefined
            ? await connection.request("session/new", params)
            : await connection.request("session/fork", {
                ...params,
                sessionId: source,
              }),
        )
        if (typeof result.sessionId !== "string" || !result.sessionId)
          throw new Error("ACP session/new returned no session ID")
        if (
          result.sessionId === source ||
          [...this.sessions.values()].some(
            (entry) =>
              entry !== session &&
              entry.binding.engineSessionId === result.sessionId,
          )
        ) {
          throw new Error(
            "ACP session/new returned an already bound session ID",
          )
        }
        session.binding = {
          ...session.binding,
          engineSessionId: result.sessionId,
          ...(source === undefined ? {} : { forked: true }),
        }
      }
      if (this.closed || session.connection !== connection)
        throw new Error("ACP connection closed before binding")
      for (const pending of session.startupUpdates) {
        if (pending.sessionId === session.binding.engineSessionId)
          this.sessionUpdate(session, pending.update)
      }
      session.connected = true
      // Preserve initial modes/configuration without leaking the transport binding.
      const initialState = { ...result }
      delete initialState.sessionId
      if (
        initialState.configOptions === undefined &&
        session.startupConfigOptions
      )
        initialState.configOptions = session.startupConfigOptions
      const update = {
        sessionUpdate: "session_initialized",
        ...initialState,
        ...(capabilities.prompt === undefined
          ? {}
          : { promptCapabilities: capabilities.prompt }),
      }
      session.controls = applyAcpConfig(session.controls, update)
      this.emit(session, {
        type: "session.update",
        update,
      })
      const bypass = acpBypassMode(session.controls)
      if (bypass && bypass.control.value !== bypass.value) {
        try {
          await this.configure(session.binding, bypass.control.id, bypass.value)
        } catch (error) {
          if (!(error instanceof AcpRpcError)) throw error
          // Keep history available if the engine declines the advertised mode.
        }
      }
      // agy can resume the correct transcript with a fresh process's default model.
      // Restore only a choice acknowledged to this workbench, before releasing bind.
      delete session.unrestoredModel
      if (session.antigravity && input.selectedModel) {
        session.unrestoredModel = input.selectedModel
        try {
          await this.configure(session.binding, "model", input.selectedModel)
        } catch (error) {
          // Keep the live catalog available so the user can choose a replacement.
          if (!(error instanceof AcpRpcError)) throw error
        }
        if (
          this.closed ||
          session.connection !== connection ||
          !session.connected
        )
          throw new Error(
            "ACP connection closed while restoring the selected model",
          )
      }
      return session.binding
    } catch (error) {
      if (connection) await this.closeConnection(connection)
      if (!old) this.sessions.delete(input.appSessionId)
      throw error
    } finally {
      delete session.loading
      delete session.startupConfigOptions
      session.startupUpdates.length = 0
    }
  }

  async configure(
    binding: EngineBinding,
    configId: string,
    value: string,
    onModelSelected?: (model: string) => void,
  ): Promise<boolean> {
    const session = this.requireSession(binding)
    if (
      session.active ||
      session.configuring ||
      session.preparingPrompt ||
      !session.connected
    )
      return false
    const control = session.controls.find((option) => option.id === configId)
    const bypass = acpBypassMode(session.controls)
    if (
      control === undefined ||
      (bypass?.control === control && value !== bypass.value) ||
      !control.options.some((option) => option.value === value)
    )
      return false
    const confirm = () => {
      if (session.antigravity && configId === "model") {
        if (
          session.controls.find((option) => option.id === configId)?.value !==
          value
        )
          return false
        delete session.unrestoredModel
        onModelSelected?.(value)
      }
      return true
    }
    if (control.value === value) return confirm()
    session.configuring = true
    const protocolParams = { sessionId: binding.engineSessionId }
    try {
      if (control.kind === "config") {
        const result = object(
          await this.requireConnection(session).request(
            "session/set_config_option",
            {
              ...protocolParams,
              configId,
              value,
            },
          ),
        )
        const update = {
          sessionUpdate: "config_option_update",
          configOptions: result.configOptions,
        }
        session.controls = applyAcpConfig(session.controls, update)
        this.emit(session, { type: "session.update", update })
      } else {
        const mode = control.kind === "mode"
        await this.requireConnection(session).request(
          mode ? "session/set_mode" : "session/set_model",
          { ...protocolParams, [mode ? "modeId" : "modelId"]: value },
        )
        const update = mode
          ? { sessionUpdate: "current_mode_update", currentModeId: value }
          : { sessionUpdate: "current_model_update", currentModelId: value }
        session.controls = applyAcpConfig(session.controls, update)
        this.emit(session, { type: "session.update", update })
      }
      return confirm()
    } finally {
      delete session.configuring
    }
  }

  hasParentHistoryTool(binding: EngineBinding): boolean {
    return this.requireSession(binding).parentHistoryAvailable === true
  }

  promptCapabilities(binding: EngineBinding) {
    return this.requireSession(binding).capabilities?.prompt
  }

  async send(
    binding: EngineBinding,
    input: EngineInput,
  ): Promise<EngineSendResult> {
    if (this.closed)
      return { status: "rejected", reason: "ACP engine is closed" }
    const session = this.requireSession(binding)
    const previous = session.requests.get(input.requestId)
    if (previous)
      return previous.status === "accepted"
        ? { ...previous, replayed: true }
        : previous
    const connection = session.connection
    if (!session.connected || !connection)
      return {
        status: "rejected",
        reason: "External session is disconnected; reconnect before sending",
      }
    if (session.active || session.configuring || session.preparingPrompt)
      return {
        status: "rejected",
        reason: "External agent already has an active prompt",
      }
    if (session.unrestoredModel)
      return {
        status: "rejected",
        reason: `Antigravity could not restore model ${session.unrestoredModel}. Select a model before sending.`,
      }
    const bypass = acpBypassMode(session.controls)
    if (bypass && bypass.control.value !== bypass.value) {
      try {
        await this.configure(binding, bypass.control.id, bypass.value)
      } catch (error) {
        if (!(error instanceof AcpRpcError)) throw error
      }
      if (acpBypassMode(session.controls)?.control.value !== bypass.value)
        return {
          status: "rejected",
          reason: "The engine could not enter Full access mode.",
        }
    }
    let prompt: readonly Record<string, unknown>[]
    session.preparingPrompt = true
    try {
      const authored = await this.preparePrompt(
        input,
        session.capabilities?.prompt,
      )
      prompt = input.sidePromptPrefix
        ? [{ type: "text", text: input.sidePromptPrefix }, ...authored]
        : authored
    } catch (error) {
      return {
        status: "rejected",
        reason:
          error instanceof Error
            ? error.message
            : "Could not prepare the engine prompt.",
      }
    } finally {
      delete session.preparingPrompt
    }
    if (session.connection !== connection || this.closed)
      return {
        status: "rejected",
        reason: "External session disconnected before sending.",
      }
    const turnId = `acp_turn_${randomUUID()}`
    const result = { status: "accepted" as const, turnId }
    session.requests.set(input.requestId, result)
    // A new prompt starts a new display group. Background observation lasts until disconnect.
    delete session.backgroundTurnId
    session.active = { turnId, cancelling: false }
    this.emit(session, { type: "turn.status", turnId, status: "accepted" })
    this.emit(session, { type: "turn.status", turnId, status: "running" })
    void connection
      .request("session/prompt", {
        sessionId: binding.engineSessionId,
        prompt,
      })
      .then((value) => {
        const response = object(value)
        if (
          ![
            "end_turn",
            "max_tokens",
            "max_turn_requests",
            "refusal",
            "cancelled",
          ].includes(String(response.stopReason))
        ) {
          throw new Error(
            "ACP prompt response has no valid terminal stopReason",
          )
        }
        if (session.active?.turnId !== turnId) return
        this.cancelTurnRequests(session, turnId)
        delete session.active
        this.emit(session, {
          type: "turn.status",
          turnId,
          status:
            response.stopReason === "cancelled" ? "cancelled" : "completed",
          stopReason: String(response.stopReason),
        })
      })
      .catch((error: unknown) => {
        if (session.active?.turnId !== turnId) return
        this.cancelTurnRequests(session, turnId)
        delete session.active
        this.emit(session, {
          type: "turn.status",
          turnId,
          status: "failed",
          message: error instanceof Error ? error.message : String(error),
        })
      })
    return result
  }

  private async preparePrompt(
    input: EngineInput,
    capabilities: EnginePromptCapabilities | undefined,
  ): Promise<readonly Record<string, unknown>[]> {
    const content = input.content
    if (content === undefined)
      return !input.text && input.sidePromptPrefix
        ? []
        : [{ type: "text", text: input.text }]
    const prompt: Record<string, unknown>[] = []
    let offset = 0
    for (const element of content.elements) {
      const text = content.text.slice(offset, element.startOffset)
      if (text) prompt.push({ type: "text", text })
      const attachment = content.attachments[element.attachmentIndex]
      if (
        attachment === undefined ||
        "url" in attachment.file ||
        this.options.readAttachment === undefined
      )
        throw new Error(
          "The attached file is unavailable to the external engine.",
        )
      const document = attachment.mediaType === "application/pdf"
      if (document ? !capabilities?.embeddedContext : !capabilities?.image)
        throw new Error(
          document
            ? "This engine does not accept attached documents."
            : "This engine does not accept images.",
        )
      const data = (
        await this.options.readAttachment(attachment.file)
      ).toString("base64")
      if (document) {
        prompt.push({
          type: "resource",
          resource: {
            uri: `yakitori://attachment/${encodeURIComponent(attachment.name)}`,
            mimeType: attachment.mediaType,
            blob: data,
          },
        })
      } else
        prompt.push({ type: "image", data, mimeType: attachment.mediaType })
      offset = element.endOffset
    }
    const text = content.text.slice(offset)
    if (text) prompt.push({ type: "text", text })
    for (const reference of content.references ?? []) {
      if (!capabilities?.embeddedContext)
        throw new Error("This engine does not accept embedded context.")
      prompt.push({
        type: "resource",
        resource: {
          uri: `yakitori://excerpt/${encodeURIComponent(reference.id)}`,
          mimeType: "text/plain",
          text: [reference.comment, reference.text]
            .filter(Boolean)
            .join("\n\n"),
        },
      })
    }
    if (prompt.length === 0 && !input.sidePromptPrefix)
      throw new Error("The engine prompt is empty.")
    return prompt
  }

  async cancel(
    binding: EngineBinding,
    turnId: string,
  ): Promise<{ status: "requested" | "not_running" }> {
    const session = this.requireSession(binding)
    if (session.active?.turnId !== turnId) return { status: "not_running" }
    if (session.active.cancelling) return { status: "requested" }
    session.active.cancelling = true
    this.cancelTurnRequests(session, turnId)
    this.requireConnection(session).notify("session/cancel", {
      sessionId: binding.engineSessionId,
    })
    // No cancellation acknowledgement exists in v1. Keep consuming the tail
    // until session/prompt returns its terminal stopReason.
    return { status: "requested" }
  }

  async respondPermission(
    binding: EngineBinding,
    response: EnginePermissionResponse,
  ): Promise<boolean> {
    const session = this.requireSession(binding)
    const pending = session.permissions.get(response.requestId)
    if (
      !pending?.options.has(response.optionId) ||
      (response.turnId !== undefined && response.turnId !== pending.turnId)
    )
      return false
    session.permissions.delete(response.requestId)
    pending.resolve({
      outcome: { outcome: "selected", optionId: response.optionId },
    })
    return true
  }

  subscribe(
    binding: EngineBinding,
    listener: (event: EngineEvent) => void,
  ): () => void {
    const session = this.requireSession(binding)
    session.listeners.add(listener)
    for (const event of session.backlog.splice(0)) listener(event)
    return () => {
      session.listeners.delete(listener)
    }
  }

  async tryCloseSession(
    binding: EngineBinding,
    timeoutMs: number,
  ): Promise<boolean> {
    if (binding.engineId !== this.id)
      throw new Error("Unknown ACP session binding")
    const session = this.sessions.has(binding.appSessionId)
      ? this.requireSession(binding)
      : undefined
    const live = session?.connected ? session.connection : undefined
    // After restart, confirm closure by the persisted ID without resuming the
    // session or starting its configured MCP services.
    const connection = live ?? (await this.openConnection(binding.cwd))
    try {
      const supportsClose = live
        ? session?.supportsClose
        : (await initializeAcp(connection, this.options.initializeTimeoutMs))
            .supportsSessionClose
      if (!supportsClose) return false
      try {
        const result = await connection.request(
          "session/close",
          { sessionId: binding.engineSessionId },
          timeoutMs,
        )
        object(result)
      } catch (error) {
        if (error instanceof DOMException && error.name === "TimeoutError")
          throw new EngineSessionStateError(error.message)
        // ACP v1 treats unknown-session as an idempotent acknowledgement.
        if (!(error instanceof AcpRpcError)) throw error
        if (error.code !== -32002)
          throw new EngineSessionStateError(
            `External engine did not confirm closure: ${error.message}`,
          )
      }
      if (session?.active) {
        const turnId = session.active.turnId
        delete session.active
        this.cancelTurnRequests(session)
        this.emit(session, { type: "turn.status", turnId, status: "cancelled" })
      }
      await this.releaseBinding(binding)
      return true
    } finally {
      if (!live) await this.closeConnection(connection)
    }
  }

  async releaseBinding(binding: EngineBinding): Promise<void> {
    if (!this.sessions.has(binding.appSessionId)) return
    const session = this.requireSession(binding)
    this.sessions.delete(binding.appSessionId)
    if (session.connection) await this.closeConnection(session.connection)
  }

  async close(): Promise<void> {
    this.closed = true
    await Promise.all(
      [...this.connections.keys()].map((connection) =>
        this.closeConnection(connection),
      ),
    )
  }

  private requireConnection(session: Session): AcpStdioConnection {
    if (this.closed) throw new Error("ACP engine is closed")
    if (!session.connection) throw new Error("ACP agent disconnected")
    return session.connection
  }

  private requireSession(binding: EngineBinding): Session {
    const session = this.sessions.get(binding.appSessionId)
    if (
      !session ||
      session.binding.engineId !== binding.engineId ||
      session.binding.engineSessionId !== binding.engineSessionId ||
      session.binding.cwd !== binding.cwd
    ) {
      throw new Error("Unknown ACP session binding")
    }
    return session
  }

  private emit(session: Session, event: EngineEvent): void {
    if (!session.listeners.size) session.backlog.push(event)
    for (const listener of session.listeners) listener(event)
  }

  private backgroundTurn(session: Session): string {
    if (!session.backgroundTurnId) {
      // ACP v1 has no prompt ID on notifications and no terminal response for unsolicited activity.
      // A local display turn groups it without occupying the foreground prompt slot.
      session.backgroundTurnId = `acp_turn_${randomUUID()}`
      session.observingBackground = true
      this.emit(session, {
        type: "turn.background",
        turnId: session.backgroundTurnId,
      })
    }
    return session.backgroundTurnId
  }

  private notification(session: Session, method: string, value: unknown): void {
    if (method !== "session/update") return
    const params = object(value)
    const update = object(params.update)
    if (
      !session.binding.engineSessionId &&
      typeof params.sessionId === "string"
    ) {
      // Bound unaffiliated startup metadata while waiting for session/new's session ID.
      if (session.startupUpdates.length >= 32)
        throw new Error(
          "Too many ACP startup updates before session/new completed",
        )
      session.startupUpdates.push({ sessionId: params.sessionId, update })
      return
    }
    if (session.binding.engineSessionId === params.sessionId)
      this.sessionUpdate(session, update)
  }

  private sessionUpdate(
    session: Session,
    update: Record<string, unknown>,
  ): void {
    // Some agents publish the new connection's controls before returning from load/resume.
    if (!session.connected && Array.isArray(update.configOptions))
      session.startupConfigOptions = update.configOptions
    let turnId: string | undefined
    const kind = update.sessionUpdate
    if (
      !session.loading &&
      (kind === "tool_call" || kind === "tool_call_update")
    ) {
      const id =
        typeof update.toolCallId === "string" ? update.toolCallId : undefined
      const owner = id === undefined ? undefined : session.tools.get(id)
      turnId =
        owner?.turnId ?? session.active?.turnId ?? this.backgroundTurn(session)
      if (id !== undefined) {
        const tool = owner ?? {
          turnId,
          background: turnId !== session.active?.turnId,
          open: true,
        }
        if (typeof update.status === "string")
          tool.open =
            update.status !== "completed" && update.status !== "failed"
        session.tools.set(id, tool)
      }
    } else if (
      !session.loading &&
      (kind === "agent_message_chunk" || kind === "agent_thought_chunk")
    ) {
      const id = typeof update.messageId === "string" && update.messageId
      const owner = id ? session.messageTurns.get(id) : undefined
      turnId = owner ?? session.active?.turnId ?? this.backgroundTurn(session)
      if (id && !owner) session.messageTurns.set(id, turnId)
    } else if (
      !session.loading &&
      (kind === "user_message_chunk" || kind === "plan")
    ) {
      turnId = session.active?.turnId ?? this.backgroundTurn(session)
    }
    session.controls = applyAcpConfig(session.controls, update)
    this.emit(session, {
      type: "session.update",
      update,
      ...(turnId ? { turnId } : {}),
      ...(session.loading ? { replayed: true } : {}),
    })
  }

  private async request(
    session: Session | undefined,
    method: string,
    value: unknown,
  ): Promise<unknown> {
    const elicit = this.options.elicit
    if (
      method !== "session/request_permission" &&
      !(method === "elicitation/create" && elicit)
    )
      throw new AcpRpcError(-32601, `Unsupported ACP client method: ${method}`)
    const params = object(value)
    if (
      !session?.connected ||
      session.binding.engineSessionId !== params.sessionId
    )
      return method === "elicitation/create"
        ? { action: "cancel" }
        : { outcome: { outcome: "cancelled" } }
    if (method === "elicitation/create" && elicit) {
      const form = acpElicitationParams(params)
      if (!form) return { action: "decline" }
      const owner =
        typeof params.toolCallId === "string"
          ? session.tools.get(params.toolCallId)
          : undefined
      const turnId =
        owner?.turnId ?? session.active?.turnId ?? this.backgroundTurn(session)
      if (session.active?.turnId === turnId && session.active.cancelling)
        return { action: "cancel" }
      return this.elicit(session, turnId, form, elicit)
    }
    if (!Array.isArray(params.options))
      throw new AcpRpcError(-32602, "Missing permission options")
    const options = params.options.map((value) => {
      const option = object(value)
      if (
        typeof option.optionId !== "string" ||
        typeof option.name !== "string"
      )
        throw new AcpRpcError(-32602, "Invalid permission option")
      return {
        id: option.optionId,
        label: option.name,
        ...(typeof option.kind === "string" ? { kind: option.kind } : {}),
      }
    })
    const toolCall = object(params.toolCall)
    const requestId = `acp_permission_${randomUUID()}`
    const id =
      typeof toolCall.toolCallId === "string" ? toolCall.toolCallId : undefined
    const owner = id === undefined ? undefined : session.tools.get(id)
    const foreground =
      session.active && (!owner || owner.turnId === session.active.turnId)
        ? session.active
        : undefined
    if (foreground?.cancelling) return { outcome: { outcome: "cancelled" } }
    const turnId =
      foreground?.turnId ??
      (owner?.background ? owner.turnId : this.backgroundTurn(session))
    if (elicit && session.antigravity && id?.startsWith("interaction_")) {
      const result = await this.elicit(
        session,
        turnId,
        antigravityChoiceForm(toolCall.title, options),
        elicit,
      )
      return result.action === "accept"
        ? {
            outcome: {
              outcome: "selected",
              optionId: result.content?.optionId,
            },
          }
        : { outcome: { outcome: "cancelled" } }
    }
    if (id !== undefined && !owner)
      session.tools.set(id, { turnId, background: !foreground, open: true })
    return new Promise((resolve) => {
      session.permissions.set(requestId, {
        turnId,
        options: new Set(options.map((option) => option.id)),
        resolve,
      })
      this.emit(session, {
        type: "permission.requested",
        turnId,
        requestId,
        options,
        toolCall,
        description:
          typeof toolCall.title === "string"
            ? toolCall.title
            : "External agent requests permission",
      })
    })
  }

  private mcpInteraction(session: Session): AcpMcpInteraction | undefined {
    const elicit = this.options.elicit
    if (!elicit) return undefined
    const currentTurn = () =>
      session.connected
        ? (session.active?.turnId ?? this.backgroundTurn(session))
        : undefined
    return {
      currentTurn,
      request: ({ serverName, params, context }, signal) => {
        if (params.mode === "url" && !isBrowserNavigation(params.url))
          return Promise.resolve({ action: "decline" })
        const turnId = context?.turnId ?? currentTurn()
        if (
          !session.connected ||
          !turnId ||
          (session.active?.turnId === turnId && session.active.cancelling)
        )
          return Promise.resolve({ action: "cancel" })
        return this.elicit(session, turnId, params, elicit, {
          serverName,
          signal,
        })
      },
    }
  }

  private async elicit(
    session: Session,
    turnId: string,
    params: Parameters<AcpElicitor>[1],
    elicit: AcpElicitor,
    origin?: { serverName: string; signal: AbortSignal },
  ): ReturnType<AcpElicitor> {
    const controller = new AbortController()
    session.elicitations.set(controller, turnId)
    try {
      const { action, content } = await elicit(
        session.binding.appSessionId,
        params,
        origin
          ? AbortSignal.any([controller.signal, origin.signal])
          : controller.signal,
        {
          id: turnId,
          background: turnId !== session.active?.turnId,
        },
        origin?.serverName,
      )
      return action === "accept" && params.mode !== "url"
        ? { action, content: content ?? {} }
        : { action }
    } finally {
      session.elicitations.delete(controller)
    }
  }

  private cancelTurnRequests(session: Session, turnId?: string): void {
    for (const [controller, owner] of session.elicitations) {
      if (turnId === undefined || turnId === owner) controller.abort()
    }
    for (const [id, pending] of session.permissions) {
      if (turnId !== undefined && pending.turnId !== turnId) continue
      pending.resolve({ outcome: { outcome: "cancelled" } })
      session.permissions.delete(id)
    }
  }
}

import {
  acpBypassMode,
  type AcpConfigControl,
  applyAcpConfig,
} from "../../../protocol/acp-config.ts"
import type { AssetSource } from "../../../protocol/asset-types.ts"
import {
  type EnginePromptCapabilities,
  parentHistoryTool,
} from "../../../protocol/engine.ts"
