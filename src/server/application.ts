import { mkdir, realpath, stat } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import packageJson from "../../package.json" with { type: "json" }
import {
  createSqliteAgentGraphStore,
  ThreadManager,
  type ThreadStore,
} from "../core/index.ts"
import {
  type createRolloutAssets,
  rolloutAssetDirectory,
} from "../core/rollout-assets.ts"
import { SessionDatabase } from "../core/session-database.ts"
import { SqliteGoalStore } from "../core/sqlite-goal-store.ts"
import { resolveYakitoriHome } from "../kernel/env-file.ts"
import type { RuntimeLockMode } from "../kernel/runtime-lock.ts"
import {
  createMateKernel,
  createSqliteMateStore,
  type MateKernel,
  type MateProjection,
} from "../mates/index.ts"
import { requireAssetBaseUrl } from "../protocol/asset-url.ts"
import { computerUseServerName } from "../protocol/connections.ts"
import {
  CURRENT_RPC_PROTOCOL_VERSION,
  type ServerCapabilities,
  type SidebarChangedNotification,
} from "../protocol/rpc-methods.ts"
import {
  browserOwnerChangedMethod,
  configChangedMethod,
  goalChangedMethod,
  sessionHistoryResetMethod,
  sessionElicitationChangedMethod,
  sessionQueueChangedMethod,
  sessionsActivityMethod,
  sidebarChangedMethod,
  weixinChangedMethod,
  mateChangedMethod,
} from "../protocol/rpc-wire.ts"
import type { WeixinCapabilityMode } from "../protocol/weixin.ts"
import { GoalRuntime } from "../runtime/extensions/goal-runtime.ts"
import { createMcpOAuth } from "../runtime/extensions/mcp-oauth.ts"
import { createLocalSkillsSource } from "../runtime/extensions/skills.ts"
import {
  type AgentRuntime,
  type ApprovalPolicy,
  createAgentRuntime,
  createPermissionGate,
  createUserShellEnv,
  type McpConnectionManager,
  type ProviderRegistry,
} from "../runtime/index.ts"
import { modelRoutingRequirements } from "../runtime/models/model-routing-requirements.ts"
import { McpCatalog } from "../runtime/extensions/mcp-catalog.ts"
import { bundledComputerTools, enabledNativeComputer } from "./computer-use.ts"
import type { AcpComputerOptions } from "./engines/acp/computer.ts"
import { createSessionCollaboration } from "./session-collaboration.ts"
import { createMateDirectory, desktopDefaultMate } from "./mate-directory.ts"
import { initializeAppStateDatabase } from "./session-state-import.ts"
import type { YakitoriApplicationOptions } from "./application-options.ts"
import { createAssetAccess } from "./asset-access.ts"
import { createAssetLeaseCoordinator } from "./asset-lease-coordinator.ts"
import { BrowserControl } from "./browser-control.ts"
import { createClientStateStore } from "./client-state-store.ts"
import { ComputerControl } from "./computer-control.ts"
import { ComputerPreviewService } from "./computer-preview.ts"
import { readAcpEngineConfiguration } from "./engine-configuration.ts"
import { EngineRegistry } from "./engine-registry.ts"
import { createAcpGoalReviewer } from "./engines/goal-review.ts"
import { createGoalReviewer } from "./goal-review.ts"
import { createSessionEventHub } from "./event-hub.ts"
import { createThreadServerHandlers } from "./handlers.ts"
import { Automations } from "./automations.ts"
import { createYakitoriHttpServer } from "./http.ts"
import { InputQueue } from "./input-queue.ts"
import { createMcpService, McpServiceError } from "./mcp-service.ts"
import { MemoryService } from "./memory-service.ts"
import {
  consoleOperationalFailureReporter,
  reportOperationalFailure,
} from "./operational-errors.ts"
import { createProviderRuntime } from "./provider-runtime.ts"
import { MessageProcessor } from "./rpc/message-processor.ts"
import { createUsageService } from "./usage/usage-service.ts"
import type { RequestGate } from "./request-gate.ts"
import { createSessionEventCoordinator } from "./session-event-coordinator.ts"
import { createSessionMateMode } from "./session-mate-mode.ts"
import { isUserSession } from "./session-navigation.ts"
import { createSessionNotifications } from "./session-notifications.ts"
import {
  createSessionGoalService,
  type SessionGoalService,
} from "./session-goal-handlers.ts"
import type {
  ServerHandlers,
  SessionCreateDefaults,
  ThreadServerHandlerOptions,
} from "./session-handler-contract.ts"
import {
  createSessionStorage,
  type SessionSidebarStore,
} from "./session-sidebar-store.ts"
import { createSessionTitleGenerator } from "./session-title.ts"
import { createSpeechService, type SpeechService } from "./speech/service.ts"
import {
  createSessionTurnFactory,
  resolveSessionMcpServers,
} from "./session-turn-factory.ts"
import {
  registeredProjectRoots,
  resolveProjectConfigRoot,
} from "./session-workspace.ts"
import {
  createSqliteProjectStore,
  type ProjectStore,
} from "./sqlite-project-store.ts"
import { createUserConfigStore, type UserConfigStore } from "./user-config.ts"
import { desktopActivity } from "./desktop-activity.ts"
import {
  createElicitationBroker,
  createSessionInteractions,
} from "./user-interactions.ts"
import {
  createWeixinService,
  type WeixinService,
} from "./weixin/weixin-service.ts"

const defaultMateProfile = {
  instructions:
    "You are Yakitori's default Mate. Keep changes small, reversible, and well tested.",
  name: "Yakitori",
  role: "Assistant",
} as const

// The C8-D1 initialize handshake identifies the host as name/version, read
// from the package manifest (bundled into the desktop build at build time).
const serverUserAgent = `${packageJson.name}/${packageJson.version}`

export type ApplicationMessageProcessor = Readonly<{
  readonly processor: MessageProcessor
  dispose(): void
}>

export type YakitoriApplication = {
  desktopActivity(): ReturnType<typeof desktopActivity>
  beginDesktopShutdown(): Promise<void>
  readonly instanceId: string
  setRuntimeLockMode(mode: RuntimeLockMode): Promise<void>
  readonly goals: SessionGoalService
  readonly memory: MemoryService
  readonly handlers: ServerHandlers
  readonly weixin: WeixinService
  readonly mateKernel: MateKernel
  readonly appStateDatabasePath: string
  readonly projectStore: ProjectStore
  readonly threadManager: ThreadManager
  readonly sidebar: SessionSidebarStore
  readonly threadStore: ThreadStore
  readonly rolloutAssets: ReturnType<typeof createRolloutAssets>
  resolveSessionRolloutId(sessionId: string): Promise<string | undefined>
  releaseDraftRolloutAssets(rolloutIds: readonly string[]): void
  readonly sessionStoreRoot: string
  readonly workspace: string
  readonly activeMate: {
    readonly mateId: string
    readonly mateRevisionId: string
    readonly name: string
    readonly revision: number
  }
  createMessageProcessor(options?: {
    readonly requestGate?: RequestGate
    readonly diagnostics?: () => Readonly<Record<string, number>>
  }): ApplicationMessageProcessor
  createHttpServer(options?: {
    readonly requestGate?: RequestGate
  }): ReturnType<typeof createYakitoriHttpServer>
  probeUserShellEnv(): Promise<"ready" | "unavailable">
  close(): Promise<void>
}

export async function createYakitoriApplication(
  options: YakitoriApplicationOptions = {},
): Promise<YakitoriApplication> {
  const assetBaseUrl =
    options.assetBaseUrl === undefined
      ? undefined
      : requireAssetBaseUrl(options.assetBaseUrl)
  const reporter =
    options.reportOperationalFailure ?? consoleOperationalFailureReporter
  const engineConfigurations = readAcpEngineConfiguration(
    options.acpEngines ?? process.env.YAKITORI_ACP_ENGINES,
  )
  const rootDir = options.rootDir ?? resolveYakitoriHome()
  const userConfigPath = options.userConfigPath ?? join(rootDir, "config.toml")
  const configuredSessionStoreRoot =
    options.sessionStoreRoot ?? join(rootDir, "sessions")
  const workspace = await resolveWorkspaceDirectory(
    options.workspace ?? process.env.YAKITORI_WORKSPACE ?? process.cwd(),
  )
  const activeMateId =
    options.activeMateId ?? process.env.YAKITORI_MATE_ID ?? undefined
  const approvalPolicy =
    options.approvalPolicy ??
    resolveApprovalPolicy(process.env.YAKITORI_APPROVAL_POLICY)
  const log = options.log ?? ((message: string) => console.error(message))
  let providerRuntime:
    | Awaited<ReturnType<typeof createProviderRuntime>>
    | undefined
  let engines: EngineRegistry | undefined
  let goals: GoalRuntime | undefined
  let sessionDatabase: SessionDatabase | undefined
  let threadStoreForCleanup: ThreadStore | undefined
  let closeHandlersForCleanup: (() => Promise<void>) | undefined
  let threadManagerForCleanup: ThreadManager | undefined
  let agentRuntimeForCleanup: AgentRuntime | undefined
  let computerPreview: ComputerPreviewService | undefined
  let speechService: SpeechService | undefined
  let weixinServiceForCleanup: WeixinService | undefined
  let automations: Automations | undefined
  let resolveWeixinCapabilityPolicy:
    | ((sessionId: string) => WeixinCapabilityMode | undefined)
    | undefined
  let publishActivity: (() => void) | undefined
  let elicitationsForCleanup:
    | ReturnType<typeof createElicitationBroker>
    | undefined
  const mcpOAuth = createMcpOAuth({ storePath: join(rootDir, "mcp-auth") })
  const closeExtensions = async () => {
    const results = await Promise.allSettled([
      computerPreview?.close(),
      speechService?.close(),
      (async () => {
        await goals?.stop()
        elicitationsForCleanup?.close()
        await mcpOAuth.close()
        await providerRuntime?.closeConnections()
      })(),
    ])
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    )
    if (failures.length > 0)
      throw new AggregateError(
        failures,
        "Failed to close application extensions.",
      )
  }
  const subscribers = new Set<(method: string, params: unknown) => void>()
  const broadcastNotification = (method: string, params: unknown) => {
    for (const publish of subscribers) publish(method, params)
  }
  try {
    await mkdir(configuredSessionStoreRoot, { recursive: true })
    const sessionStoreRoot = await realpath(configuredSessionStoreRoot)
    const userConfigDir = dirname(userConfigPath)
    const internalRoots = [
      rootDir,
      sessionStoreRoot,
      userConfigPath,
      join(userConfigDir, "provider-keys"),
      join(userConfigDir, "subscription-accounts"),
      join(userConfigDir, "chatgpt-connections"),
    ]
    sessionDatabase = await SessionDatabase.open(sessionStoreRoot, {
      ...(options.lockMode === undefined ? {} : { lockMode: options.lockMode }),
    })
    const database = sessionDatabase.connection
    const instanceId = sessionDatabase.instanceId
    initializeAppStateDatabase(database, {
      rootDir,
      sessionStoreRoot,
      mateDatabasePath: options.mateDatabasePath,
      projectDatabasePath: options.projectDatabasePath,
    })
    const mateKernel = createMateKernel(createSqliteMateStore(database))
    const eventHub = createSessionEventHub({
      reportOperationalFailure: reporter,
    })
    const clientStateStore = createClientStateStore(database)
    const activeToolCounts = new Map<string, number>()
    const permissionGate = createPermissionGate({
      publish: () => publishActivity?.(),
    })
    const projectStore = createSqliteProjectStore(database)
    if (options.registerWorkspaceProject !== false) {
      await ensureWorkspaceProject(projectStore, workspace)
    }
    const userConfig = createUserConfigStore({
      workspaceRoot: workspace,
      configPath: userConfigPath,
    })
    computerPreview = new ComputerPreviewService(userConfig, (cause) =>
      reportOperationalFailure(reporter, {
        component: "computer-preview",
        operation: "idle-close",
        cause,
      }),
    )
    const sessionConfigurationPublishers = new Map<
      string,
      () => Promise<void>
    >()
    const publishSessionConfigurations = async () => {
      await Promise.all(
        [...sessionConfigurationPublishers.values()].map((publish) =>
          publish(),
        ),
      )
    }
    const routedUserConfig: UserConfigStore = {
      read: () => userConfig.read(),
      readConfiguration: async (input = {}) => {
        if (input.cwd === undefined) return userConfig.readConfiguration(input)
        const root = await resolveProjectConfigRoot(projectStore, input.cwd)
        return createSessionUserConfig(root).readConfiguration(input)
      },
      readSnapshot: async (input = {}) => {
        if (input.cwd === undefined) return userConfig.readSnapshot(input)
        const root = await resolveProjectConfigRoot(projectStore, input.cwd)
        return createSessionUserConfig(root).readSnapshot(input)
      },
      inspectHooks: async (input = {}) => {
        if (input.cwd === undefined) return userConfig.inspectHooks(input)
        const root = await resolveProjectConfigRoot(projectStore, input.cwd)
        return createSessionUserConfig(root).inspectHooks(input)
      },
      writeHook: async (input) => {
        await userConfig.writeHook(input)
        await publishSessionConfigurations()
        broadcastNotification(configChangedMethod, {})
      },
      readFile: async (cwd) => {
        if (cwd === undefined) return userConfig.readFile()
        const root = await resolveProjectConfigRoot(projectStore, cwd)
        return createSessionUserConfig(root).readFile(cwd)
      },
      writeFile: async (input) => {
        const result =
          input.cwd === undefined
            ? await userConfig.writeFile({
                ...input,
                projectRoots: await registeredProjectRoots(projectStore),
              })
            : await createSessionUserConfig(
                await resolveProjectConfigRoot(projectStore, input.cwd),
              ).writeFile(input)
        if (input.cwd === undefined) {
          preferences = result.configuration.preferences
          publishActivity?.()
          await engineRegistry.reload()
          if (
            result.configuration.mcpServers?.[computerUseServerName]
              ?.enabled === false
          )
            await computerPreview?.stopAll()
        }
        await publishSessionConfigurations()
        broadcastNotification(configChangedMethod, {})
        return result
      },
      write: async (preference) => {
        const result = await userConfig.write(preference)
        await publishSessionConfigurations()
        broadcastNotification(configChangedMethod, {})
        return result
      },
      writeValue: async (input) => {
        const store =
          input.cwd === undefined
            ? userConfig
            : createSessionUserConfig(
                await resolveProjectConfigRoot(projectStore, input.cwd),
              )
        const result = await store.writeValue(
          input.remove && !input.project && input.keyPath[0] === "mcp_servers"
            ? {
                ...input,
                projectRoots: await registeredProjectRoots(projectStore),
              }
            : input,
        )
        if (input.cwd === undefined) {
          if (input.keyPath[0] === "preferences") {
            preferences = result.configuration.preferences
            publishActivity?.()
          }
          if (input.keyPath[0] === "engines") await engineRegistry.reload()
          if (
            input.keyPath[0] === "mcp_servers" &&
            (input.keyPath[1] === undefined ||
              input.keyPath[1] === computerUseServerName)
          )
            await computerPreview?.stopAll()
        }
        await publishSessionConfigurations()
        broadcastNotification(configChangedMethod, {})
        return result
      },
    }
    function createSessionUserConfig(root: string): UserConfigStore {
      return createUserConfigStore({
        workspaceRoot: root,
        configPath: userConfigPath,
      })
    }
    const userConfiguration = await userConfig.readConfiguration()
    let preferences = userConfiguration.preferences
    const configuredShellEnvironmentPolicy =
      options.shellEnvironmentPolicy ?? userConfiguration.shellEnvironmentPolicy
    const defaultUserShellEnv =
      options.userShellEnv ??
      createUserShellEnv({
        log,
        ...(configuredShellEnvironmentPolicy === undefined
          ? {}
          : { shellEnvironmentPolicy: configuredShellEnvironmentPolicy }),
      })
    // Reloading an engine can finish an archive left pending across a restart.
    const { store: threadStore, sidebar } = await createSessionStorage(
      sessionDatabase,
      options.onProjectionProgress,
    )
    threadStoreForCleanup = threadStore
    const notifySession = createSessionNotifications(
      broadcastNotification,
      () => preferences,
    )
    const elicitations = createElicitationBroker(
      (sessionId, request, pending) => {
        publishActivity?.()
        broadcastNotification(sessionElicitationChangedMethod, { sessionId })
        const identity = {
          sessionId,
          requestId: request.requestId,
          ...(request.turn ? { turnId: request.turn.id } : {}),
        }
        if (!pending) {
          notifySession({ kind: "resolved", ...identity })
          return
        }
        const native = threadManager.getThread(sessionId)?.snapshot().metadata
        const external = native ? undefined : engines?.sessionSummary(sessionId)
        if (native ? !isUserSession(native) : !external) return
        const title =
          sidebar.title(sessionId) ??
          native?.title ??
          external?.title ??
          external?.sideActivity?.title
        notifySession({
          kind: "question",
          ...identity,
          preview: request.params.message,
          ...(title ? { title } : {}),
          ...(external ? { engineId: external.engineId } : {}),
        })
      },
    )
    elicitationsForCleanup = elicitations
    // Native and external turns share one physical desktop.
    const computerControl = new ComputerControl()
    const engineRegistry = new EngineRegistry({
      elicitations,
      overrides: engineConfigurations,
      configPath: userConfig.configPath,
      openSessionMcp: async (
        cwd,
        projectId,
        environment,
        signal,
        interaction,
        {
          includeConfigured,
          includeCollaboration,
          readParentHistory,
          supportsHttpMcp,
          computer,
        },
      ) => {
        if (options.mcp === false) return undefined
        let configs: ReturnType<typeof resolveSessionMcpServers> = {}
        let computerOptions: AcpComputerOptions | undefined
        if (includeConfigured || computer) {
          const root = await resolveProjectConfigRoot(
            projectStore,
            cwd,
            projectId,
          )
          const sessionConfig = createSessionUserConfig(root)
          const snapshot = await sessionConfig.readSnapshot({
            cwd,
          })
          if (includeConfigured) configs = resolveSessionMcpServers(snapshot, cwd)
          if (
            computer &&
            !computerControl.admissionPaused &&
            enabledNativeComputer(
              snapshot.configuration.mcpServers?.[computerUseServerName],
            )
          ) {
            // Project overrides can disable tools but cannot select the binary,
            // working directory or environment used by the desktop bridge.
            const config = (await userConfig.readConfiguration()).mcpServers?.[
              computerUseServerName
            ]
            if (enabledNativeComputer(config)) {
              const catalog = await bundledComputerTools(
                computerUseServerName,
                config,
              )
              if (catalog)
                computerOptions = {
                  control: computerControl,
                  config,
                  catalog,
                  images: computer.images,
                  async enabled() {
                    const layers = await Promise.all([
                      userConfig.readConfiguration(),
                      sessionConfig.readConfiguration({ cwd }),
                    ])
                    return layers.every((layer) =>
                      enabledNativeComputer(
                        layer.mcpServers?.[computerUseServerName],
                      ),
                    )
                  },
                }
            }
          }
        }
        if (
          !includeCollaboration &&
          !computerOptions &&
          !readParentHistory &&
          Object.keys(configs).length === 0
        )
          return undefined
        const { openAcpSessionMcp } = await import(
          "./engines/acp/session-mcp.ts"
        )
        return openAcpSessionMcp(
          configs,
          cwd,
          environment,
          mcpOAuth,
          signal,
          interaction,
          readParentHistory,
          {
            ...(supportsHttpMcp && { http: true }),
            ...(computerOptions && { computer: computerOptions }),
            ...(includeCollaboration && { collaboration: threadCollaboration }),
          },
        )
      },
      readSettings: async () => (await userConfig.readConfiguration()).engines,
      database,
      workspace,
      shellEnv: defaultUserShellEnv,
      projectStore,
      rolloutAssets: () => rolloutAssets,
      discardAssets: (id) => discardEngineAssets(id),
      activityChanged: () => publishActivity?.(),
      sessionRemoved: (removedSessionId) => {
        publishActivity?.()
        broadcastNotification(sidebarChangedMethod, {
          removedSessionId,
        } satisfies SidebarChangedNotification)
      },
      sessionArchived: (sessionId) =>
        broadcastNotification(sidebarChangedMethod, {
          sessionId,
          sidebar: sidebar.snapshot(),
        } satisfies SidebarChangedNotification),
      summaryChanged: (session) =>
        broadcastNotification("engineSession/summaryChanged", { session }),
      changed: (sessionId, listChanged) =>
        broadcastNotification("engineSession/changed", {
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(listChanged ? { listChanged } : {}),
        }),
      completed: notifySession,
      attention: notifySession,
      reportReloadError: (cause) =>
        reportOperationalFailure(reporter, {
          component: "acp-engines",
          operation: "reload",
          cause,
        }),
    })
    engines = engineRegistry
    await engineRegistry.reload()
    const mcpManagers = new Map<string, McpConnectionManager>()
    const mcpCatalog = new McpCatalog(bundledComputerTools)
    const desktopBrowser = options.desktopBrowser
      ? new BrowserControl(options.desktopBrowser, (change) =>
          broadcastNotification(browserOwnerChangedMethod, change),
        )
      : undefined
    if (
      userConfiguration.mcpServers?.[computerUseServerName]?.enabled === false
    )
      computerControl.disconnect()
    const desktopMateId = desktopDefaultMate(database)
    const activeMate = await resolveMate(
      mateKernel,
      activeMateId ?? desktopMateId,
    )
    const onMateChange = () => broadcastNotification(mateChangedMethod, {})
    const memoryService = new MemoryService({
      database,
      rootDir,
      projectStore,
      userConfig,
      getActiveMateId: () => activeMate.id,
      broadcastNotification,
      ...(options.memory?.isEphemeralPath === undefined
        ? {}
        : { isEphemeralPath: options.memory.isEphemeralPath }),
    })
    memoryService.recoverPendingOutbox()
    const sessionDefaults: SessionCreateDefaults = {
      workingDirectory: workspace,
      mateId: activeMate.id,
      mateRevisionId: activeMate.currentRevision.id,
    }
    providerRuntime = await createProviderRuntime(
      { ...options, userConfigPath },
      userConfig,
      userConfiguration,
      reporter,
      broadcastNotification,
    )
    const {
      providerConfiguration,
      providerRegistry,
      modelRouter,
      provider,
      injectedProviderNames,
      initialSelection,
      providers,
      subscriptionUsage,
      chatGPTConnections,
    } = providerRuntime
    const {
      rolloutAssets,
      discardEngineAssets,
      releaseDraftRolloutAssets,
      resolveSessionRolloutId,
      attachmentUploads,
    } = await createAssetLeaseCoordinator(
      threadStore,
      engineRegistry,
      sessionStoreRoot,
      options.attachmentUploadOrigins,
    )
    const assetAccess = createAssetAccess({
      internalRoots,
      async resolveSessionFilesRoot(sessionId) {
        const rolloutId = await resolveSessionRolloutId(sessionId)
        return rolloutId === undefined
          ? undefined
          : rolloutAssetDirectory(sessionStoreRoot, rolloutId)
      },
    })
    const agentGraphStore = createSqliteAgentGraphStore(database)
    const goalRuntime = new GoalRuntime({
      store: new SqliteGoalStore(database),
      review: createGoalReviewer({
        store: threadStore,
        providers: providerRegistry,
        resolveNative: (selection) =>
          injectedProviderNames.has(selection.provider)
            ? selection
            : modelRouter.route(selection),
        reviewAcp: createAcpGoalReviewer((id, cwd) =>
          engineRegistry.resolveGoalReviewCommand(id, cwd),
        ),
      }),
      notify: (sessionId, goal) =>
        broadcastNotification(goalChangedMethod, {
          sessionId,
          goal: goal ?? null,
        }),
      report: (cause, sessionId) =>
        reportOperationalFailure(reporter, {
          component: "goal-runtime",
          operation: "continue",
          cause,
          sessionId,
        }),
    })
    goals = goalRuntime
    let threadManager: ThreadManager
    const threadCollaboration = createSessionCollaboration({
      database,
      engines: engineRegistry,
      router: modelRouter,
      collaborationScope: (id, turnId) =>
        weixinServiceForCleanup?.collaborationScope(id, turnId),
      approvalPolicy,
      getHandlers: () => handlers,
      notifyTask: (notice) => {
        weixinServiceForCleanup?.notifyTask(notice)
        notifySession({
          sessionId: notice.source,
          turnId: notice.sourceTurn,
          preview: notice.text,
        })
      },
      onTaskError: (error) => log(`[mate-tasks] ${String(error)}`),
      onMateChange,
      notifyCreated: (sessionId) =>
        broadcastNotification(sidebarChangedMethod, { sessionId }),
      readThreadDefaults: async ({ cwd, projectId }) => {
        if (cwd === undefined)
          return (await userConfig.readConfiguration()).threadDefaults
        const root = await resolveProjectConfigRoot(
          projectStore,
          cwd,
          projectId,
        )
        return (await createSessionUserConfig(root).readConfiguration({ cwd }))
          .threadDefaults
      },
      navigation: sidebar,
      getThreadManager: () => threadManager,
      store: threadStore,
    })
    const agentRuntime = createAgentRuntime({
      graphStore: agentGraphStore,
      getThreadManager: () => threadManager,
      onBackgroundError: (error, threadId, operation) => {
        reportOperationalFailure(reporter, {
          component: "agent-control",
          operation,
          cause: error,
          sessionId: threadId,
        })
      },
    })
    agentRuntimeForCleanup = agentRuntime
    const skillsSource = options.skillsSource ?? createLocalSkillsSource()
    // Naming rides the real provider registry only. Injected streams are the
    // test/embedder path: their scripted responses must not be spent on title
    // calls, and their provider names must not be mistaken for real
    // credentials.
    speechService = createSpeechService({
      yakitoriHome: userConfigDir,
      providerService: providerConfiguration,
      stream: (request) => providerRegistry.stream(request),
    })
    const sessionTitle =
      options.stream === undefined && options.providerStreams === undefined
        ? createSessionTitleGenerator({
            sidebar,
            stream: (request) => providerRegistry.stream(request),
            store: threadStore,
            reportOperationalFailure: reporter,
            resolveSelection(selection) {
              const choice = selection ?? initialSelection
              if (!choice || injectedProviderNames.has(choice.provider))
                return choice
              return modelRouter.routeTitle(choice)
            },
            notifySidebarChanged: () =>
              broadcastNotification(sidebarChangedMethod, {}),
          })
        : undefined
    const { resolveMateWork, mateMode } = createSessionMateMode({
      database,
      store: threadStore,
      mateKernel,
      changed: onMateChange,
      isRestricted(id) {
        const policy = resolveWeixinCapabilityPolicy?.(id)
        return policy !== undefined && policy !== "super_agent"
      },
      isBusy: (id) => threadManager.getThread(id)?.activeTurnId !== undefined,
      withLock: (id, run) => coordinator.queuedItems.withLock(id, run),
    })
    const createSessionProcessor = createSessionTurnFactory({
      resolveMateWork,
      automationManager: (id) => {
        const owner = weixinServiceForCleanup?.automationOwner(id)
        return owner && automations ? { owner, plans: automations } : undefined
      },
      options,
      defaultUserShellEnv,
      workspace,
      projectStore,
      threadStore,
      createSessionUserConfig,
      goalRuntime,
      providerConfiguration,
      computerControl,
      desktopBrowser,
      mcpOAuth,
      elicitations,
      reporter,
      broadcastNotification,
      skillsSource,
      providerRegistry,
      injectedProviderNames,
      modelRouter,
      provider,
      permissionGate,
      ...(options.onDesktopActivity && {
        onActiveToolCount(sessionId: string, count: number) {
          if (count) activeToolCounts.set(sessionId, count)
          else activeToolCounts.delete(sessionId)
          if (
            permissionGate.list(sessionId).length ||
            elicitations.list(sessionId).length
          )
            publishActivity?.()
        },
      }),
      agentRuntime,
      threadCollaboration,
      rolloutAssets,
      assetBaseUrl,
      approvalPolicy,
      mcpManagers,
      mcpCatalog,
      sessionConfigurationPublishers,
      sessionTitle,
      memoryService,
      resolveSessionCapabilityPolicy: (sessionId) =>
        resolveWeixinCapabilityPolicy?.(sessionId),
    })
    threadManager = new ThreadManager({
      store: threadStore,
      // Codex bounds only resumable subagent residency. Yakitori's existing
      // live-tree limit is four agents including the root, so at most three
      // completed child runtimes stay resident; rollouts remain resumable.
      maxResidentSubagentThreads: 3,
      createTurnProcessor: createSessionProcessor,
      onPersistenceError: (error, threadId) => {
        reportOperationalFailure(reporter, {
          component: "thread-store",
          operation: "persist",
          cause: error,
          sessionId: threadId,
        })
      },
      onBackgroundError: (error, threadId, operation) => {
        reportOperationalFailure(reporter, {
          component: "thread-manager",
          operation,
          cause: error,
          sessionId: threadId,
        })
      },
    })
    threadManagerForCleanup = threadManager

    const readActivity = () =>
      desktopActivity(
        database,
        threadManager,
        permissionGate,
        elicitations,
        activeToolCounts,
        preferences,
      )
    if (options.onDesktopActivity) {
      const send = options.onDesktopActivity
      let last = ""
      publishActivity = () => {
        const activity = readActivity()
        const key = JSON.stringify(activity)
        if (key === last) return
        last = key
        send(activity)
      }
      publishActivity()
    }
    threadManager.subscribeRunningTurnCount(() => {
      publishActivity?.()
      broadcastNotification(sessionsActivityMethod, {
        activeSessionIds: threadManager.runningSessionIds,
      })
    })

    const handlerOptions: ThreadServerHandlerOptions = {
      usage: createUsageService({
        database,
        store: threadStore,
        sidebar,
        projects: projectStore,
        providers: providerConfiguration,
        config: userConfig,
        rootDir,
      }),
      workbenchDatabase: database,
      sidebar,
      manager: threadManager,
      mateMode,
      goals: goalRuntime,
      listAgents: (stored) => agentRuntime.listAgents(stored),
      discardThread: async (threadId) => {
        const descendants =
          await agentGraphStore.listThreadSpawnDescendants(threadId)
        await agentRuntime.discardThread(threadId)
        for (const id of descendants) {
          goalRuntime.clear(id)
          memoryService.onThreadDiscarded(id)
        }
        memoryService.onThreadDiscarded(threadId)
      },
      store: threadStore,
      inputQueue: new InputQueue(database),
      eventHub,
      sessionDefaults,
      onTurnRecorded: (sessionId, turnId) =>
        automations?.completed(sessionId, turnId),
      onRootTurnCompleted: notifySession,
      onSessionAttention: notifySession,
      notifySidebarChanged: (sessionId) =>
        broadcastNotification(sidebarChangedMethod, { sessionId }),
      notifySessionHistoryReset: (sessionId) =>
        broadcastNotification(sessionHistoryResetMethod, { sessionId }),
      notifyQueueChanged: (sessionId) =>
        broadcastNotification(sessionQueueChangedMethod, { sessionId }),
      projectStore,
      hasExternalSession: (id) => engineRegistry.hasSession(id),
      readDefaultModelSelection: () => userConfig.read(),
      resolvePermission: (input) => permissionGate.resolve(input),
      listPendingPermissions: (sessionId) => permissionGate.list(sessionId),
      availableProviders: modelRouter.namespaces,
      prepareModelRouting: () => modelRouter.refresh(),
      ...(sessionTitle === undefined ? {} : { sessionTitle }),
      rolloutAssets,
      releaseDraftRolloutAssets,
      listSessionSkills: async ({ workingDirectory, projectId }) => {
        if (options.skills === false) return []
        // Resolve the config root the same way the turn-processor path does:
        // with the session's project, not a roots-only scan.
        const root = await resolveProjectConfigRoot(
          projectStore,
          workingDirectory,
          projectId,
        )
        const snapshot = await createSessionUserConfig(root).readSnapshot({
          cwd: workingDirectory,
        })
        const configuration = snapshot.configuration
        const discovered = await skillsSource.load({
          workingDirectory,
          homeDir: rootDir,
          ...(configuration.projectRootMarkers === undefined
            ? {}
            : { projectRootMarkers: configuration.projectRootMarkers }),
          ...(configuration.skills === undefined
            ? {}
            : { configuration: configuration.skills }),
        })
        return discovered.skills
      },
      readExternalSessionLocation(sessionId) {
        const external = engineRegistry.sessionSummary(sessionId)
        if (external === undefined) return undefined
        return {
          workingDirectory: external.cwd,
          ...(external.projectId === undefined
            ? {}
            : { projectId: external.projectId }),
        }
      },
      reportOperationalFailure: reporter,
    }
    const coordinator = createSessionEventCoordinator(handlerOptions)
    const handlers = createThreadServerHandlers(handlerOptions, coordinator)
    handlers.mates = createMateDirectory({
      database,
      kernel: mateKernel,
      defaultMateId: activeMate.id,
      createSession: handlers.createSession,
      resolveMateWork,
      store: threadStore,
      sidebar,
      tasks: threadCollaboration.mateTasks,
      changed: onMateChange,
      created: (sessionId) =>
        broadcastNotification(sidebarChangedMethod, { sessionId }),
    })
    const sessionGoals = createSessionGoalService(handlerOptions, coordinator)
    closeHandlersForCleanup = handlers.close
    const interactions = createSessionInteractions(
      threadStore,
      handlers,
      elicitations,
    )
    const weixin = createWeixinService({
      directory: join(rootDir, "weixin"),
      getThread: (id) => threadManager.getThread(id),
      mateMode,
      engines: engineRegistry,
      projectStore,
      workspace,
      internalRoots,
      rolloutAssets,
      handlers,
      readDefaultModel: async () =>
        (await userConfig.read()) ?? initialSelection,
      modelRouter,
      listPendingPermissions: (sessionId) => permissionGate.list(sessionId),
      threadStore,
      eventHub,
      onCapabilityPolicyChanged: (sessionId) => {
        onMateChange()
        return agentRuntime.closeTree(sessionId)
      },
      notifyChanged: () => broadcastNotification(weixinChangedMethod, {}),
      log,
      botAgent: serverUserAgent,
      ...(options.weixin === undefined ? {} : options.weixin),
    })
    weixinServiceForCleanup = weixin
    resolveWeixinCapabilityPolicy = (sessionId) =>
      weixin.resolveSessionCapabilityPolicy(sessionId)
    automations = new Automations(join(rootDir, "automations.sqlite"), {
      handlers,
      store: threadStore,
      projects: projectStore,
      log,
      channel: (id) => weixin.resolveSessionCapabilityPolicy(id) !== undefined,
      authorized: (owner) => weixin.automationOwner() === owner,
      deliver: (owner, run, summary) =>
        weixin.deliverAutomation(owner, run.id, summary),
      notify: (run, name) => {
        if (
          run.status !== "completed" &&
          run.status !== "failed" &&
          run.status !== "interrupted"
        )
          return
        notifySession({
          sessionId: run.sessionId ?? "",
          turnId: run.id,
          title: name,
          automationStatus: run.status,
        })
      },
    })
    handlers.automations = automations
    const mcp = createMcpService({
      oauth: mcpOAuth,
      managers: mcpManagers,
      catalog: mcpCatalog,
      async activateSession(sessionId) {
        if ((await threadManager.resumeThread(sessionId)) !== undefined) return
        if (engineRegistry.sessionSummary(sessionId) !== undefined) return
        throw new McpServiceError("Session not found.")
      },
      async readServers(sessionId, projectRoot) {
        if (options.mcp === false) return {}
        if (sessionId === undefined) {
          const config = await routedUserConfig.readSnapshot(
            projectRoot ? { cwd: projectRoot } : {},
          )
          return resolveSessionMcpServers(config, projectRoot ?? workspace)
        }
        const stored = await threadStore.readThread(sessionId)
        const external =
          stored === undefined
            ? engineRegistry.sessionSummary(sessionId)
            : undefined
        if (stored === undefined && external === undefined)
          throw new McpServiceError("Session not found.")
        const cwd =
          stored?.metadata.workingDirectory ?? external?.cwd ?? workspace
        const root = await resolveProjectConfigRoot(
          projectStore,
          cwd,
          stored?.metadata.projectId ?? external?.projectId,
        )
        const config = await createSessionUserConfig(root).readSnapshot({ cwd })
        const servers = resolveSessionMcpServers(config, cwd)
        if (!external) return servers
        const offered =
          !computerControl.admissionPaused &&
          engineRegistry.computerOffered(external) &&
          enabledNativeComputer(
            (await userConfig.readConfiguration()).mcpServers?.[
              computerUseServerName
            ],
          )
        const entry = servers[computerUseServerName]
        return offered && enabledNativeComputer(entry)
          ? { [computerUseServerName]: entry }
          : {}
      },
    })

    const capabilities: ServerCapabilities = {
      sessionExec: true,
      desktopBrowser: desktopBrowser !== undefined,
      computerUse: true,
    }
    const allowedOrigins = [
      ...(options.allowedOrigins ?? []),
      ...(options.attachmentUploadOrigins ?? []),
    ]
    const previewModel = async ({
      selection,
      requirements,
      sessionId,
    }: Parameters<
      import("../protocol/model-routing.ts").ModelRoutePreviewer
    >[0]) => {
      const live =
        sessionId === undefined
          ? undefined
          : threadManager.getThread(sessionId)?.snapshot()
      const runtime = live
      const stored =
        sessionId === undefined || runtime !== undefined
          ? undefined
          : await threadStore.readModelRouting(sessionId)
      const active =
        runtime === undefined
          ? {
              ...(stored?.hasImage
                ? { inputModalities: ["image" as const] }
                : {}),
              ...(stored?.preferredAccount === undefined
                ? {}
                : { preferredAccount: stored.preferredAccount }),
              ...(stored?.contextWindowTokens === undefined
                ? {}
                : { contextWindowTokens: stored.contextWindowTokens }),
            }
          : modelRoutingRequirements({
              history: runtime.context.history.map(({ item }) => item),
              ...(runtime.configuration === undefined
                ? {}
                : { configuration: runtime.configuration }),
            })
      return modelRouter.preview(selection, {
        ...active,
        ...requirements,
        inputModalities: [
          ...new Set([
            ...(active.inputModalities ?? []),
            ...(requirements?.inputModalities ?? []),
          ]),
        ],
        ...(active.contextWindowTokens === undefined
          ? {}
          : {
              contextWindowTokens: Math.max(
                active.contextWindowTokens,
                requirements?.contextWindowTokens ?? 0,
              ),
            }),
      })
    }
    const applicationDiagnostics = (): Readonly<Record<string, number>> => {
      const mcpStatus = [...mcpManagers.values()].flatMap((manager) =>
        manager.status(),
      )
      return {
        resident_threads: threadManager.residentThreadCount,
        active_turns: threadManager.runningTurnCount,
        mcp_ready_servers: mcpStatus.filter((entry) => entry.state === "ready")
          .length,
        mcp_failed_servers: mcpStatus.filter(
          (entry) => entry.state === "failed",
        ).length,
      }
    }
    const subscribeProcessorNotifications = (
      processor: Pick<MessageProcessor, "broadcastNotification">,
    ) => {
      const publish = (method: string, params: unknown) =>
        processor.broadcastNotification(method, params)
      subscribers.add(publish)
      return () => {
        subscribers.delete(publish)
      }
    }

    let closePromise: Promise<void> | undefined
    automations.start()
    threadCollaboration.recover()
    return {
      desktopActivity: readActivity,
      async beginDesktopShutdown() {
        await threadCollaboration.close()
        await automations?.close()
        weixin.beginShutdown()
        threadManager.beginShutdown()
        await Promise.all([coordinator.queuedItems.close(), goalRuntime.stop()])
      },
      instanceId,
      setRuntimeLockMode(mode) {
        return sessionDatabase
          ? sessionDatabase.setLockMode(mode)
          : Promise.resolve()
      },
      goals: sessionGoals,
      memory: memoryService,
      handlers,
      weixin,
      mateKernel,
      appStateDatabasePath: join(sessionStoreRoot, "sessions.sqlite"),
      projectStore,
      threadManager,
      threadStore,
      sidebar,
      rolloutAssets,
      releaseDraftRolloutAssets,
      resolveSessionRolloutId,
      sessionStoreRoot,
      workspace,
      activeMate: {
        mateId: activeMate.id,
        mateRevisionId: activeMate.currentRevision.id,
        name: activeMate.currentRevision.name,
        revision: activeMate.currentRevision.revision,
      },
      createMessageProcessor(processorOptions = {}) {
        const processor = new MessageProcessor({
          engines: engineRegistry,
          mcp,
          memory: memoryService,
          interactions,
          eventHub,
          goals: sessionGoals,
          handlers,
          projectStore,
          providers,
          previewModel,
          providerConfiguration,
          chatgpt: chatGPTConnections,
          weixin,
          subscriptionUsage,
          userConfig: routedUserConfig,
          clientState: clientStateStore,
          computerControl,
          ...(desktopBrowser === undefined
            ? {}
            : { browserControl: desktopBrowser }),
          ...(computerPreview === undefined ? {} : { computerPreview }),
          ...(speechService === undefined ? {} : { speech: speechService }),
          availableProviders: modelRouter.namespaces,
          assetAccess,
          reportOperationalFailure: reporter,
          userAgent: serverUserAgent,
          instanceId,
          protocolVersion: CURRENT_RPC_PROTOCOL_VERSION,
          capabilities,
          ...(processorOptions.requestGate === undefined
            ? {}
            : { requestGate: processorOptions.requestGate }),
          diagnostics: () => ({
            ...applicationDiagnostics(),
            ...processorOptions.diagnostics?.(),
          }),
        })
        const dispose = subscribeProcessorNotifications(processor)
        return { processor, dispose }
      },
      createHttpServer(httpOptions = {}) {
        return createYakitoriHttpServer({
          engines: engineRegistry,
          mcp,
          memory: memoryService,
          interactions,
          eventHub,
          goals: sessionGoals,
          handlers,
          projectStore,
          providers,
          previewModel,
          providerConfiguration,
          chatgpt: chatGPTConnections,
          weixin,
          subscriptionUsage,
          userConfig: routedUserConfig,
          clientState: clientStateStore,
          computerControl,
          ...(desktopBrowser === undefined
            ? {}
            : { browserControl: desktopBrowser }),
          ...(computerPreview === undefined ? {} : { computerPreview }),
          ...(speechService === undefined ? {} : { speech: speechService }),
          availableProviders: modelRouter.namespaces,
          rolloutAssets,
          assetAccess,
          attachmentUploads,
          reportOperationalFailure: reporter,
          userAgent: serverUserAgent,
          instanceId,
          protocolVersion: CURRENT_RPC_PROTOCOL_VERSION,
          capabilities,
          ...(allowedOrigins.length > 0 ? { allowedOrigins } : {}),
          subscribeNotifications: subscribeProcessorNotifications,
          diagnostics: applicationDiagnostics,
          ...httpOptions,
          ...(options.guiStaticDir === undefined
            ? {}
            : { staticAssets: { directory: options.guiStaticDir } }),
        })
      },
      probeUserShellEnv() {
        return defaultUserShellEnv.probe()
      },
      async close() {
        assetAccess.revokeAll()
        await threadCollaboration.close()
        await automations?.close()
        providerRuntime?.stopTimers()
        closePromise ??= closeApplicationResources(
          threadManager,
          threadStore,
          handlers.close,
          agentRuntime.close,
          sessionDatabase,
          closeExtensions,
          goals,
          engines,
          providerRegistry,
          weixinServiceForCleanup,
        )
        await closePromise
      },
    }
  } catch (error) {
    providerRuntime?.stopTimers()
    try {
      await automations?.close()
      await closeApplicationResources(
        threadManagerForCleanup,
        threadStoreForCleanup,
        closeHandlersForCleanup,
        agentRuntimeForCleanup?.close,
        sessionDatabase,
        closeExtensions,
        goals,
        engines,
        providerRuntime?.providerRegistry,
        weixinServiceForCleanup,
      )
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Yakitori application startup and cleanup both failed.",
        { cause: error },
      )
    }
    throw error
  }
}

function resolveApprovalPolicy(value: string | undefined): ApprovalPolicy {
  if (value === undefined || value === "always_approve") {
    return "always_approve"
  }
  if (value === "auto_file_tools") return value
  throw new Error(`Unsupported YAKITORI_APPROVAL_POLICY: ${value}`)
}

async function closeApplicationResources(
  threadManager: ThreadManager | undefined,
  threadStore: ThreadStore | undefined,
  closeHandlers: (() => Promise<void>) | undefined,
  closeAgentRuntime: (() => Promise<void>) | undefined,
  sessionDatabase: SessionDatabase | undefined,
  closeExtensions?: () => Promise<void>,
  goals?: GoalRuntime,
  engines?: EngineRegistry,
  providers?: ProviderRegistry,
  weixin?: WeixinService,
): Promise<void> {
  const errors: unknown[] = []
  try {
    await weixin?.close()
  } catch (error) {
    errors.push(error)
  }
  try {
    await engines?.close()
  } catch (error) {
    errors.push(error)
  }
  try {
    await closeExtensions?.()
  } catch (error) {
    errors.push(error)
  }
  try {
    await closeAgentRuntime?.()
  } catch (error) {
    errors.push(error)
  }
  try {
    await threadManager?.shutdown()
  } catch (error) {
    errors.push(error)
  }
  try {
    await providers?.close()
  } catch (error) {
    errors.push(error)
  }
  try {
    await closeHandlers?.()
  } catch (error) {
    errors.push(error)
  }
  try {
    await threadStore?.close()
  } catch (error) {
    errors.push(error)
  }
  try {
    goals?.close()
  } catch (error) {
    errors.push(error)
  }
  try {
    await sessionDatabase?.close()
  } catch (error) {
    errors.push(error)
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, "Failed to close Yakitori application.")
  }
}

// The workspace root is always a project (C8-D2 startup default), preserving
// the flat registry's "workspace is always listed" behavior. Idempotent by
// root membership; no idempotency key, because a user-deleted workspace
// project is recreated on the next start rather than reported as deleted.
async function ensureWorkspaceProject(
  store: ProjectStore,
  workspace: string,
): Promise<void> {
  let cursor: string | undefined
  for (;;) {
    const page = await store.listProjects({
      limit: 100,
      ...(cursor === undefined ? {} : { cursor }),
    })
    if (page.projects.some((project) => project.roots.includes(workspace))) {
      return
    }
    if (page.nextCursor === undefined) break
    cursor = page.nextCursor
  }
  await store.createProject({
    name: basename(workspace) || workspace,
    roots: [workspace],
  })
}

export async function resolveWorkspaceDirectory(
  workspace: string,
): Promise<string> {
  let resolved: string
  try {
    resolved = await realpath(workspace)
  } catch (error) {
    throw new Error(`Workspace path does not exist: ${workspace}`, {
      cause: error,
    })
  }

  const stats = await stat(resolved)
  if (!stats.isDirectory()) {
    throw new Error(`Workspace path is not a directory: ${workspace}`)
  }
  return resolved
}

async function resolveMate(
  mateKernel: MateKernel,
  configuredMateId: string | undefined,
): Promise<MateProjection> {
  if (configuredMateId !== undefined) {
    const read = await mateKernel.readMate({ mateId: configuredMateId })
    if (!read.mate) {
      throw new Error(`Configured Mate was not found: ${configuredMateId}`)
    }
    return read.mate
  }

  const mateIds = await listAllMateIds(mateKernel)

  if (mateIds.length > 1) {
    throw new Error(
      `Multiple Mates found (${mateIds.join(", ")}). Set YAKITORI_MATE_ID to select one.`,
    )
  }

  const mateId = mateIds[0]
  if (mateId !== undefined) {
    const read = await mateKernel.readMate({ mateId })
    if (!read.mate) {
      throw new Error(`Active Mate was not found: ${mateId}`)
    }
    return read.mate
  }

  const created = await mateKernel.createMate({ ...defaultMateProfile })
  return created.mate
}

async function listAllMateIds(mateKernel: MateKernel): Promise<string[]> {
  const mateIds: string[] = []
  let cursor: string | undefined
  for (;;) {
    const page = await mateKernel.listMates({
      limit: 100,
      ...(cursor === undefined ? {} : { cursor }),
    })
    for (const mate of page.mates) {
      mateIds.push(mate.id)
    }
    if (page.nextCursor === undefined) return mateIds
    cursor = page.nextCursor
  }
}
