import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { answerPermission, HostPermissions, type HostPermission } from "../host-permission.ts"
import { isJsonObject } from "../../../protocol/json.ts"
import { isBrowserNavigation } from "../../../protocol/workspace-browser-url.ts"
import { formatInputContext } from "../../../shared/input-context.ts"
import { videoFrameDescription } from "../../../shared/video-frames.ts"
import { formatPromptMentionContext } from "../../../shared/prompt-mentions.ts"
import type {
  EngineAdapter,
  EngineBinding,
  EngineCatalogObservation,
  EngineCatalogProbeResult,
  EngineCapabilities,
  EngineEvent,
  EngineHistoryPage,
  EngineInput,
  EngineParentHistory,
  EnginePermissionResponse,
  EngineSendResult,
} from "../engine.ts"
import {
  EngineNotReadyError,
  EngineSessionStateError,
  EngineTimeoutError,
} from "../engine.ts"
import {
  acpElicitationParams,
  antigravityChoiceForm,
  type AcpElicitor,
} from "./elicitation.ts"
import { readAcpHistoryPage } from "./history.ts"
import type { ComputerApproval } from "./computer.ts"
import { initializeAcp } from "./initialize.ts"
import { acpPromptUsage } from "./prompt-usage.ts"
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
  selectedPermissionMode?: string
  expectConfig?: boolean
  recordIntent?: () => void
  openParentHistory?: (nativeFork: boolean) => EngineParentHistory | undefined
  forkSource?: () => string | undefined
  engineSessionId?: string
}

type PromptOutcome = {
  status: "completed" | "failed" | "cancelled"
  stopReason?: string
  message?: string
}
type ActiveTurn = {
  turnId: string
  cancelling: boolean
  inFlightPrompts: number
  outcome?: PromptOutcome
}
type Session = {
  binding: EngineBinding
  connection?: AcpStdioConnection
  capabilities?: EngineCapabilities
  supportsClose?: boolean
  supportsDelete?: boolean
  agentVersion?: string
  observeCatalog?: (catalog: EngineCatalogObservation) => void
  commands?: readonly AcpSlashCommand[]
  startupUpdates: { sessionId: string; update: Record<string, unknown> }[]
  observingBackground: boolean
  backgroundTurnId?: string
  messageTurns: Map<string, string>
  tools: Map<string, { turnId: string; background: boolean; open: boolean }>
  listeners: Set<(event: EngineEvent) => void>
  backlog: EngineEvent[]
  requests: Map<string, EngineSendResult>
  permissions: Map<string, HostPermission>
  elicitations: Map<AbortController, string>
  antigravity: boolean
  parentHistoryAvailable?: boolean
  collaboration?: AcpSessionMcp["collaboration"]
  computer?: AcpSessionMcp["computer"]
  active?: ActiveTurn
  connected: boolean
  bindUpdates?: Record<string, unknown>[]
  controls: readonly AcpConfigControl[]
  controlsObserved?: true
  unrestoredModel?: string
  unrestoredPermissionMode?: string
  bypassToolApproval?: true
  configuring?: boolean
  preparingPrompt?: boolean
}

export type AcpEngineOptions = AcpCommand & {
  id: string
  computer?: "auto" | "always" | "off"
  automaticComputer?: boolean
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
      includeCollaboration: boolean
      readParentHistory?: EngineParentHistory | undefined
      supportsHttpMcp?: boolean
      computer?: { images: boolean }
    }>,
  ) => Promise<AcpSessionMcp | undefined>
  authenticationRequiredHint?: string
  onStderr?: (text: string) => void
  observeCatalog?: (
    cwd: string,
    environment: NodeJS.ProcessEnv,
  ) => (catalog: EngineCatalogObservation) => void
  onAuthenticationRequired?: () => void
  initializeTimeoutMs?: number
  sessionTimeoutMs?: number
  configureTimeoutMs?: number
  readAttachment?: (source: AssetSource) => Promise<Buffer>
}

// Bound session startup and configuration so a wedged external engine fails
// and reaps its child instead of stalling creation indefinitely. 30s matches
// history.ts's discovery ceiling while covering 10s MCP startup + remote boot;
// 15s gives live option changes margin above the 5s catalog probe budget.
const defaultSessionTimeoutMs = 30_000
const defaultConfigureTimeoutMs = 15_000

function isTimeoutError(error: unknown): error is DOMException {
  return error instanceof DOMException && error.name === "TimeoutError"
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
  private readonly hostPermissions = new HostPermissions()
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

  listSessions({
    pageLimit = 1,
    ...input
  }: Readonly<{
    cursor?: string
    cwd?: string
    pageLimit?: number
  }> = {}): Promise<EngineHistoryPage> {
    if (input.cwd !== undefined && !isAbsolute(input.cwd))
      return Promise.reject(
        new EngineSessionStateError("ACP history cwd must be absolute"),
      )
    return this.withCatalogConnection(async (connection, capabilities) => {
      if (!capabilities.list)
        throw new EngineSessionStateError(
          "External agent does not support session/list",
        )
      const historyAccess = capabilities.load
        ? "load"
        : capabilities.resume
          ? "resume"
          : "list"
      let page = await readAcpHistoryPage(connection, input, historyAccess)
      const sessions = [...page.sessions]
      const cursors = new Set([input.cursor])
      for (let i = 1; i < pageLimit && page.nextCursor !== undefined; i++) {
        if (cursors.has(page.nextCursor))
          throw new EngineSessionStateError(
            "The engine repeated a history page.",
          )
        cursors.add(page.nextCursor)
        page = await readAcpHistoryPage(
          connection,
          { ...input, cursor: page.nextCursor },
          historyAccess,
        )
        sessions.push(...page.sessions)
      }
      return { ...page, sessions }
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

  async probeCatalog(
    options: { sweepModels?: boolean; cwd?: string } = {},
  ): Promise<EngineCatalogProbeResult> {
    const temporary = options.cwd === undefined
    const cwd = options.cwd ?? (await mkdtemp(join(tmpdir(), "yakitori-acp-")))
    let connection: AcpStdioConnection | undefined
    let initialization: Awaited<ReturnType<typeof initializeAcp>> | undefined
    let sessionId: string | undefined
    let controls: readonly AcpConfigControl[] = []
    let commands: readonly AcpSlashCommand[] | undefined
    const startup: { id: string; update: Record<string, unknown> }[] = []
    const apply = (update: Record<string, unknown>) => {
      controls = applyAcpConfig(controls, update)
      if (Array.isArray(update.availableCommands))
        commands = applyAcpCommands(commands ?? [], update)
    }
    try {
      connection = await this.openConnection(
        this.options.cwd ?? cwd,
        undefined,
        (method, value) => {
          if (method !== "session/update") return
          const params = object(value)
          if (typeof params.sessionId !== "string") return
          const update = object(params.update)
          if (sessionId === params.sessionId) apply(update)
          else if (!sessionId && startup.length < 32)
            startup.push({ id: params.sessionId, update })
        },
      )
      initialization = await initializeAcp(
        connection,
        this.options.initializeTimeoutMs,
      )
      const result = object(
        await connection.request(
          "session/new",
          { cwd, mcpServers: [] },
          15_000,
        ),
      )
      if (typeof result.sessionId !== "string" || !result.sessionId)
        throw new EngineSessionStateError(
          "ACP catalog session has no session ID.",
        )
      sessionId = result.sessionId
      apply({ ...result, sessionUpdate: "session_initialized" })
      for (const { id, update } of startup) if (id === sessionId) apply(update)
      // Some agents send their catalog immediately after the session response.
      await delay(80)
      const initial = controls
      const model = initial.find(isAcpModelControl)
      if (
        initialization.agentInfo?.name === "Antigravity ACP Server" &&
        !model
      )
        throw new EngineNotReadyError(
          "Antigravity is still initializing its model list. Try again in a moment.",
        )
      const modelOptions: Record<string, readonly AcpConfigControl[]> =
        Object.create(null)
      if (model) {
        modelOptions[model.value] = acpModelDependencies(initial)
        if (
          options.sweepModels &&
          model.kind === "config" &&
          modelOptions[model.value]?.length
        ) {
          for (const { value } of model.options) {
            if (value === model.value) continue
            const result = object(
              await connection.request(
                "session/set_config_option",
                {
                  sessionId,
                  configId: model.id,
                  value,
                },
                5_000,
              ),
            )
            apply(result)
            if (!Array.isArray(result.configOptions)) await delay(80)
            if (controls.find(isAcpModelControl)?.value === value)
              modelOptions[value] = acpModelDependencies(controls)
          }
        }
      }
      this.negotiated = initialization.capabilities
      return {
        controls: initial,
        modelOptions,
        capabilities: initialization.capabilities,
        ...(commands === undefined ? {} : { commands }),
        ...(initialization.agentInfo?.version === undefined
          ? {}
          : { agentVersion: initialization.agentInfo.version }),
      }
    } finally {
      try {
        if (connection) {
          try {
            if (sessionId)
              await this.disposeRemoteSession(
                connection,
                sessionId,
                initialization?.supportsSessionClose,
                initialization?.supportsSessionDelete,
              )
          } finally {
            await this.closeConnection(connection)
          }
        }
      } finally {
        if (temporary) await rm(cwd, { recursive: true, force: true })
      }
    }
  }

  private async disposeRemoteSession(
    connection: AcpStdioConnection,
    sessionId: string,
    close: boolean | undefined,
    remove: boolean | undefined,
  ) {
    for (const method of [
      ...(close ? ["session/close"] : []),
      ...(remove ? ["session/delete"] : []),
    ]) {
      try {
        await connection.request(method, { sessionId }, 3_000)
      } catch (error) {
        // A remote close failure should still allow delete and process cleanup.
        if (!(error instanceof Error)) throw error
      }
    }
  }

  private async openConnection(
    cwd: string,
    session?: Session,
    notify?: (method: string, params: unknown) => void,
  ): Promise<AcpStdioConnection> {
    if (this.closed) throw new Error("ACP engine is closed")
    const shellEnvironment = this.options.resolveEnvironment
      ? await this.options.resolveEnvironment(cwd)
      : process.env
    if (this.closed) throw new Error("ACP engine is closed")
    if (session && this.sessions.get(session.binding.appSessionId) !== session)
      throw new Error("ACP session was released")
    const environment = { ...shellEnvironment, ...this.options.env }
    if (session && this.options.observeCatalog)
      session.observeCatalog = this.options.observeCatalog(cwd, environment)
    const connection = new AcpStdioConnection(
      {
        ...this.options,
        cwd,
        env: environment,
      },
      {
        notification: (method, params) => {
          if (session) this.notification(session, method, params)
          else notify?.(method, params)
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
    delete session.controlsObserved
    let connection: AcpStdioConnection | undefined
    try {
      connection = await this.openConnection(input.cwd, session)
      const {
        agentInfo,
        capabilities,
        supportsSessionClose,
        supportsSessionDelete,
        supportsHttpMcp,
      } = await initializeAcp(
        connection,
        this.options.initializeTimeoutMs,
        this.options.elicit !== undefined,
      )
      this.negotiated = capabilities
      session.capabilities = capabilities
      session.supportsClose = supportsSessionClose
      session.supportsDelete = supportsSessionDelete
      if (agentInfo?.version !== undefined)
        session.agentVersion = agentInfo.version
      session.antigravity = agentInfo?.name === "Antigravity ACP Server"
      const resources = this.connections.get(connection)
      if (!resources || resources.lifetime.signal.aborted)
        throw new Error("ACP session disconnected")
      const source =
        !engineSessionId && capabilities.fork ? input.forkSource?.() : undefined
      const readParentHistory = input.openParentHistory?.(source !== undefined)
      if (this.options.openSessionMcp) {
        const offerComputer =
          this.options.computer === "always" ||
          (this.options.computer !== "off" &&
            this.options.automaticComputer &&
            session.antigravity)
        resources.mcp = this.options.openSessionMcp(
          input.cwd,
          input.projectId,
          resources.environment,
          resources.lifetime.signal,
          this.mcpInteraction(session),
          {
            includeConfigured: true,
            includeCollaboration: !input.openParentHistory,
            readParentHistory,
            supportsHttpMcp,
            ...(offerComputer && {
              computer: { images: capabilities.prompt?.image === true },
            }),
          },
        )
      }
      const mcp = await resources.mcp
      session.collaboration = mcp?.collaboration
      session.computer = mcp?.computer
      session.parentHistoryAvailable =
        mcp?.servers.some(({ name }) => name === parentHistoryTool) ?? false
      resources.lifetime.signal.throwIfAborted()
      const params = { cwd: input.cwd, mcpServers: mcp?.servers ?? [] }
      // Buffer session updates until bind readiness is established so a failed
      // load or resume cannot mutate controls or leak partial events to listeners.
      session.bindUpdates = []
      let isLoad = false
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
        isLoad = method === "session/load"
        result = object(
          await connection.request(
            method,
            {
              ...params,
              sessionId: engineSessionId,
            },
            this.options.sessionTimeoutMs ?? defaultSessionTimeoutMs,
          ),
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
        const sessionTimeoutMs =
          this.options.sessionTimeoutMs ?? defaultSessionTimeoutMs
        result = object(
          source === undefined
            ? await connection.request("session/new", params, sessionTimeoutMs)
            : await connection.request(
                "session/fork",
                {
                  ...params,
                  sessionId: source,
                },
                sessionTimeoutMs,
              ),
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
          session.bindUpdates.push(pending.update)
      }
      const replayedUpdateCount = isLoad ? session.bindUpdates.length : 0
      const latestConfigOptions = (
        updates: readonly Record<string, unknown>[],
      ) => {
        for (let index = updates.length - 1; index >= 0; index -= 1) {
          const options = updates[index]?.configOptions
          if (Array.isArray(options)) return options
        }
        return undefined
      }
      const buildInitialUpdate = (): Record<string, unknown> => {
        // Preserve initial modes/configuration without leaking the transport binding.
        const initialState = { ...result }
        delete initialState.sessionId
        // Some agents publish the new connection's controls via session/update
        // before returning from new/load/resume (or during the startup grace window).
        const startupConfigOptions = latestConfigOptions(
          isLoad
            ? (session.bindUpdates?.slice(0, replayedUpdateCount) ?? [])
            : (session.bindUpdates ?? []),
        )
        if (startupConfigOptions)
          initialState.configOptions = startupConfigOptions
        return {
          ...initialState,
          sessionUpdate: "session_initialized",
          replayedUpdateCount,
          ...(capabilities.prompt === undefined
            ? {}
            : { promptCapabilities: capabilities.prompt }),
        }
      }
      const advertisedControls = (initialUpdate: Record<string, unknown>) => {
        let controls = applyAcpConfig([], initialUpdate)
        for (const pending of session.bindUpdates?.slice(replayedUpdateCount) ??
          [])
          controls = applyAcpConfig(controls, pending)
        return controls
      }
      const missingStartupConfig =
        (input.expectConfig ||
          input.selectedModel ||
          input.selectedPermissionMode) &&
        result.configOptions === undefined &&
        result.models === undefined &&
        result.modes === undefined &&
        !session.bindUpdates.some((update) =>
          Array.isArray(update.configOptions),
        )
      const missingAntigravityModel = () =>
        session.antigravity &&
        !advertisedControls(buildInitialUpdate()).some(isAcpModelControl)
      if (missingStartupConfig || missingAntigravityModel()) {
        await delay(80)
        if (this.closed || session.connection !== connection)
          throw new Error("ACP connection closed before binding")
      }
      const update = buildInitialUpdate()
      if (
        session.antigravity &&
        !advertisedControls(update).some(isAcpModelControl)
      ) {
        if (!engineSessionId)
          await this.disposeRemoteSession(
            connection,
            session.binding.engineSessionId,
            supportsSessionClose,
            supportsSessionDelete,
          )
        throw new EngineNotReadyError(
          "Antigravity is still initializing its model list. Try again in a moment.",
        )
      }
      // Updates received after the load response are live, even if we waited
      // for startup controls. Release them after the history boundary.
      const bindUpdates = session.bindUpdates
      delete session.bindUpdates
      for (const pending of bindUpdates.slice(0, replayedUpdateCount))
        this.sessionUpdate(session, pending, true)
      session.controls = applyAcpConfig(session.controls, update)
      if (
        Array.isArray(update.configOptions) ||
        isJsonObject(update.models) ||
        isJsonObject(update.modes)
      )
        session.controlsObserved = true
      session.connected = true
      this.observeCatalog(session)
      this.emit(session, {
        type: "session.update",
        update,
      })
      for (const pending of bindUpdates.slice(replayedUpdateCount))
        this.sessionUpdate(session, pending)
      delete session.bypassToolApproval
      delete session.unrestoredPermissionMode
      if (session.antigravity && input.selectedPermissionMode) {
        session.unrestoredPermissionMode = input.selectedPermissionMode
        const mode = antigravityPermissionControl(session.controls)
        try {
          if (mode)
            await this.configure(
              session.binding,
              mode.id,
              input.selectedPermissionMode,
            )
        } catch (error) {
          if (!(error instanceof AcpRpcError)) throw error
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
      if (error instanceof AcpRpcError && error.code === -32000)
        this.options.onAuthenticationRequired?.()
      if (connection) await this.closeConnection(connection)
      if (!old) this.sessions.delete(input.appSessionId)
      if (isTimeoutError(error))
        throw new EngineTimeoutError(error.message, { cause: error })
      throw error
    } finally {
      delete session.bindUpdates
      session.startupUpdates.length = 0
    }
  }

  async configure(
    binding: EngineBinding,
    configId: string,
    value: string,
    onSelected?: Parameters<NonNullable<EngineAdapter["configure"]>>[3],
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
    const permissionMode =
      session.antigravity &&
      control !== undefined &&
      control === antigravityPermissionControl(session.controls)
    const bypass = permissionMode && value === clientBypassMode
    // Keep agy on its asking mode while the client answers each approval.
    const engineValue = bypass ? "default" : value
    if (
      control === undefined ||
      !control.options.some((option) => option.value === engineValue)
    )
      return false
    const confirm = () => {
      if (
        !session.connected ||
        session.controls.find((option) => option.id === configId)?.value !==
          engineValue
      )
        return false
      if (isAcpModelControl(control)) {
        onSelected?.("selectedModel", value)
        delete session.unrestoredModel
      } else if (permissionMode) {
        onSelected?.("selectedPermissionMode", value)
        if (bypass) session.bypassToolApproval = true
        else delete session.bypassToolApproval
        delete session.unrestoredPermissionMode
      }
      return true
    }
    if (control.value === engineValue) return confirm()
    const connection = this.requireConnection(session)
    const configureTimeoutMs =
      this.options.configureTimeoutMs ?? defaultConfigureTimeoutMs
    session.configuring = true
    const protocolParams = { sessionId: binding.engineSessionId }
    try {
      if (control.kind === "config") {
        const result = object(
          await connection.request(
            "session/set_config_option",
            {
              ...protocolParams,
              configId,
              value: engineValue,
            },
            configureTimeoutMs,
          ),
        )
        const update = {
          sessionUpdate: "config_option_update",
          configOptions: result.configOptions,
        }
        this.sessionUpdate(session, update)
        if (
          !Array.isArray(result.configOptions) &&
          session.controls.find((option) => option.id === configId)?.value !==
            engineValue
        )
          await delay(80)
      } else {
        const mode = control.kind === "mode"
        await connection.request(
          mode ? "session/set_mode" : "session/set_model",
          { ...protocolParams, [mode ? "modeId" : "modelId"]: engineValue },
          configureTimeoutMs,
        )
        const update = mode
          ? { sessionUpdate: "current_mode_update", currentModeId: engineValue }
          : {
              sessionUpdate: "current_model_update",
              currentModelId: engineValue,
            }
        this.sessionUpdate(session, update)
      }
      return confirm()
    } catch (error) {
      if (isTimeoutError(error)) {
        await this.closeConnection(connection)
        throw new EngineTimeoutError(error.message, { cause: error })
      }
      if (error instanceof AcpRpcError && error.code === -32000)
        this.options.onAuthenticationRequired?.()
      throw error
    } finally {
      delete session.configuring
    }
  }

  configControls(binding: EngineBinding) {
    return this.requireSession(binding).controls
  }

  supportsClientBypass(binding: EngineBinding): boolean {
    return this.requireSession(binding).antigravity
  }

  isConnected(binding: EngineBinding): boolean {
    return this.sessions.get(binding.appSessionId)?.connected === true
  }

  computerOffered(appSessionId: string): boolean {
    const session = this.sessions.get(appSessionId)
    return !!session?.connected && session.computer?.available === true
  }

  async requestExtension(
    method: string,
    params?: unknown,
    timeoutMs = 15_000,
  ): Promise<unknown> {
    for (const session of this.sessions.values()) {
      if (!session.connected || !session.connection) continue
      if (this.connections.get(session.connection)?.closing) continue
      return session.connection.request(method, params, timeoutMs)
    }
    return undefined
  }

  canSteer(binding: EngineBinding): boolean {
    return this.sessions.get(binding.appSessionId)?.capabilities?.steer === true
  }

  hasPendingInteractions(binding: EngineBinding): boolean {
    const session = this.sessions.get(binding.appSessionId)
    return (
      !!session &&
      (session.permissions.size > 0 || session.elicitations.size > 0)
    )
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
    beforeDispatch?: Parameters<EngineAdapter["send"]>[2],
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
    const active = session.active
    if (
      (active && (!session.capabilities?.steer || active.cancelling)) ||
      session.configuring ||
      session.preparingPrompt
    )
      return {
        status: "rejected",
        reason: "External agent already has an active prompt",
      }
    if (session.unrestoredModel)
      return {
        status: "rejected",
        reason: `Antigravity could not restore model ${session.unrestoredModel}. Select a model before sending.`,
      }
    if (session.unrestoredPermissionMode)
      return {
        status: "rejected",
        reason:
          "Antigravity could not restore the approval mode. Select a mode before sending.",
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
    if (session.active !== active || active?.cancelling)
      return {
        status: "rejected",
        reason: "The active turn ended or was cancelled before steering.",
      }
    const rejection = beforeDispatch?.()
    if (rejection) return rejection
    const turnId = active?.turnId ?? `acp_turn_${randomUUID()}`
    const result = {
      status: "accepted" as const,
      turnId,
      ...(active ? { steered: true as const } : {}),
    }
    session.requests.set(input.requestId, result)
    const turn = active ?? { turnId, cancelling: false, inFlightPrompts: 0 }
    turn.inFlightPrompts += 1
    if (!active) {
      // A new foreground prompt starts a new display group.
      delete session.backgroundTurnId
      session.active = turn
      session.collaboration?.beginTurn({
        sessionId: binding.appSessionId,
        turnId,
        approve: (subject, signal) =>
          this.approveHostTool(session, turn, subject, signal),
      })
      session.computer?.beginTurn({
        sessionId: binding.appSessionId,
        turnId,
        interrupt: async (reason) => {
          if (session.active !== turn) return
          if (reason && turn.outcome?.status !== "failed")
            turn.outcome = { status: "cancelled", message: reason }
          await this.cancel(binding, turnId)
        },
        approve: (subject, signal, computer) =>
          this.approveHostTool(session, turn, subject, signal, computer),
      })
      this.emit(session, { type: "turn.status", turnId, status: "accepted" })
      this.emit(session, { type: "turn.status", turnId, status: "running" })
    }
    const model = session.controls.find(isAcpModelControl)?.value ?? ""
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
        const usage = acpPromptUsage(response, session.antigravity)
        if (usage && session.active === turn)
          this.emit(session, { type: "turn.usage", turnId, requestId: input.requestId, model, usage })
        return String(response.stopReason)
      })
      .then(
        (stopReason) =>
          this.finishPrompt(session, turn, {
            status: stopReason === "cancelled" ? "cancelled" : "completed",
            stopReason,
          }),
        (error: unknown) => {
          if (error instanceof AcpRpcError && error.code === -32000)
            this.options.onAuthenticationRequired?.()
          return this.finishPrompt(session, turn, {
            status: "failed",
            message: error instanceof Error ? error.message : String(error),
          })
        },
      )
    return result
  }

  private async finishPrompt(
    session: Session,
    turn: ActiveTurn,
    outcome: PromptOutcome,
  ) {
    if (session.active !== turn) return
    const severity = { completed: 0, cancelled: 1, failed: 2 }
    if (
      !turn.outcome ||
      severity[outcome.status] > severity[turn.outcome.status]
    )
      turn.outcome = outcome
    turn.inFlightPrompts -= 1
    if (turn.inFlightPrompts > 0) return
    if (session.collaboration || session.computer) {
      turn.cancelling = true
      try {
        await Promise.all([
          session.collaboration?.finishTurn(),
          session.computer?.finishTurn(),
        ])
      } catch {
        turn.outcome = {
          status: "failed",
          message: "Computer cleanup was not confirmed. Reconnect this session.",
        }
      }
      if (session.active !== turn) return
    }
    this.cancelTurnRequests(session, turn.turnId)
    delete session.active
    this.emit(session, {
      type: "turn.status",
      turnId: turn.turnId,
      ...turn.outcome,
    })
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
    const appendAttachment = async (index: number) => {
      const item = content.attachments[index]
      const video = item && "storyboard" in item ? item : undefined
      const attachment = video?.storyboard ?? item
      if (
        attachment === undefined ||
        "url" in attachment.file ||
        this.options.readAttachment === undefined
      )
        throw new Error(
          "The attached file is unavailable to the external engine.",
        )
      if (video)
        prompt.push({ type: "text", text: videoFrameDescription(video) })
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
    }
    const bound = new Set<number>()
    let offset = 0
    for (const element of content.elements) {
      const text = content.text.slice(offset, element.startOffset)
      if (text) prompt.push({ type: "text", text })
      await appendAttachment(element.attachmentIndex)
      bound.add(element.attachmentIndex)
      offset = element.endOffset
    }
    const text = content.text.slice(offset)
    if (text) prompt.push({ type: "text", text })
    for (const index of content.attachments.keys())
      if (!bound.has(index)) await appendAttachment(index)
    const mentionContext = formatPromptMentionContext(content.text)
    if (mentionContext !== undefined)
      prompt.push({ type: "text", text: mentionContext })
    if (content.references?.length)
      prompt.push({
        type: "text",
        text: formatInputContext(content.references),
      })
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
    const cleanup = Promise.all([
      session.collaboration?.finishTurn(),
      session.computer?.finishTurn(),
    ])
    this.cancelTurnRequests(session, turnId)
    try {
      this.requireConnection(session).notify("session/cancel", {
        sessionId: binding.engineSessionId,
      })
    } finally {
      await cleanup
    }
    // No cancellation acknowledgement exists in v1. Keep consuming the tail
    // until session/prompt returns its terminal stopReason.
    return { status: "requested" }
  }

  async respondPermission(
    binding: EngineBinding,
    response: EnginePermissionResponse,
  ): Promise<boolean> {
    const session = this.requireSession(binding)
    return answerPermission(session.permissions, response)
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

  async releaseBinding(binding: EngineBinding, destroy = false): Promise<void> {
    if (!this.sessions.has(binding.appSessionId)) return
    const session = this.requireSession(binding)
    this.sessions.delete(binding.appSessionId)
    const connection = session.connection
    if (!connection) return
    try {
      if (destroy)
        await this.disposeRemoteSession(
          connection,
          binding.engineSessionId,
          session.supportsClose,
          session.supportsDelete,
        )
    } finally {
      await this.closeConnection(connection)
    }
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
    if (session.binding.engineSessionId !== params.sessionId) return
    if (session.bindUpdates) session.bindUpdates.push(update)
    else this.sessionUpdate(session, update)
  }

  private sessionUpdate(
    session: Session,
    update: Record<string, unknown>,
    replayed = false,
  ): void {
    let turnId: string | undefined
    const kind = update.sessionUpdate
    if (!replayed && (kind === "tool_call" || kind === "tool_call_update")) {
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
      !replayed &&
      (kind === "agent_message_chunk" || kind === "agent_thought_chunk")
    ) {
      const id = typeof update.messageId === "string" && update.messageId
      const owner = id ? session.messageTurns.get(id) : undefined
      turnId = owner ?? session.active?.turnId ?? this.backgroundTurn(session)
      if (id && !owner) session.messageTurns.set(id, turnId)
    } else if (
      !replayed &&
      (kind === "user_message_chunk" || kind === "plan")
    ) {
      turnId = session.active?.turnId ?? this.backgroundTurn(session)
    }
    const controls = applyAcpConfig(session.controls, update)
    const catalogChanged =
      controls !== session.controls || Array.isArray(update.availableCommands)
    session.controls = controls
    if (Array.isArray(update.configOptions)) session.controlsObserved = true
    if (Array.isArray(update.availableCommands))
      session.commands = applyAcpCommands(session.commands ?? [], update)
    if (catalogChanged && session.connected) this.observeCatalog(session)
    this.emit(session, {
      type: "session.update",
      update,
      ...(turnId ? { turnId } : {}),
      ...(replayed ? { replayed: true } : {}),
    })
  }

  private observeCatalog(session: Session) {
    if (!session.capabilities) return
    const observed = session.controlsObserved ? session.controls : undefined
    const controls =
      session.antigravity && observed && !observed.some(isAcpModelControl)
        ? undefined
        : observed
    const model = controls?.find(isAcpModelControl)
    session.observeCatalog?.({
      capabilities: session.capabilities,
      ...(controls === undefined ? {} : { controls }),
      modelOptions:
        model && controls
          ? { [model.value]: acpModelDependencies(controls) }
          : {},
      ...(session.commands === undefined ? {} : { commands: session.commands }),
      ...(session.agentVersion === undefined
        ? {}
        : { agentVersion: session.agentVersion }),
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
    if (session.bypassToolApproval && !id?.startsWith("interaction_")) {
      // A session can leave Bypass. Only grant this request, never a standing permission.
      const option = options.find(({ kind }) => kind === "allow_once")
      if (option)
        return { outcome: { outcome: "selected", optionId: option.id } }
    }
    const requestId = `acp_permission_${randomUUID()}`
    if (id !== undefined && !owner)
      session.tools.set(id, { turnId, background: !foreground, open: true })
    return new Promise((resolve) => {
      session.permissions.set(requestId, {
        turnId,
        options: new Set(options.map((option) => option.id)),
        resolve: (optionId) =>
          resolve({
            outcome:
              optionId === undefined
                ? { outcome: "cancelled" }
                : { outcome: "selected", optionId },
          }),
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

  // An engine can call a host MCP tool without asking session/request_permission.
  private approveHostTool(
    session: Session,
    turn: ActiveTurn,
    subject: string,
    signal: AbortSignal,
    computer?: ComputerApproval,
  ): Promise<boolean> {
    if (
      signal.aborted ||
      !session.connected ||
      session.active !== turn ||
      turn.cancelling
    )
      return Promise.resolve(false)
    // An engine-reported mode cannot authorize access to the user's desktop.
    return this.hostPermissions.request(
      {
        permissions: session.permissions,
        turnId: turn.turnId,
        emit: (event) => this.emit(session, event),
        bypass: session.bypassToolApproval || (!computer && session.controls.some(
          (control) => isAcpModeControl(control) && isAcpBypassOption(control.value),
        )),
      },
      subject,
      signal,
      computer,
    )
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
      if (session.connected) this.emit(session, { type: "interaction.settled" })
    }
  }

  private cancelTurnRequests(session: Session, turnId?: string): void {
    for (const [controller, owner] of session.elicitations) {
      if (turnId === undefined || turnId === owner) controller.abort()
    }
    for (const [id, pending] of session.permissions) {
      if (turnId !== undefined && pending.turnId !== turnId) continue
      pending.resolve()
      session.permissions.delete(id)
    }
  }
}

import {
  antigravityPermissionControl,
  clientBypassMode,
  type AcpConfigControl,
  type AcpSlashCommand,
  acpModelDependencies,
  applyAcpCommands,
  isAcpBypassOption,
  isAcpModeControl,
  isAcpModelControl,
  applyAcpConfig,
} from "../../../protocol/acp-config.ts"
import type { AssetSource } from "../../../protocol/asset-types.ts"
import {
  type EnginePromptCapabilities,
  parentHistoryTool,
} from "../../../protocol/engine.ts"
