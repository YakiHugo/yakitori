import { dirname, isAbsolute, resolve } from "node:path"
import type { StoredThread } from "../core/index.ts"
import type { SessionTaskRunner } from "../core/session.ts"
import { settleTaskResources } from "../core/session-task.ts"
import type { createRolloutAssets } from "../core/rollout-assets.ts"
import { computerUseServerName } from "../protocol/connections.ts"
import { mcpStatusChangedMethod } from "../protocol/rpc-wire.ts"
import {
  type AgentModelOverrides,
  AgentModelSelectionError,
} from "../runtime/agent-model-selection.ts"
import type { GoalRuntime } from "../runtime/extensions/goal-runtime.ts"
import {
  type AgentRuntime,
  type ApprovalPolicy,
  createDefaultTools,
  createHookRunner,
  createMcpExtension,
  type createPermissionGate,
  createToolRegistry,
  createTurnProcessor,
  createUserShellEnv,
  type McpConnectionManager,
  type ProviderRegistry,
  type UserShellEnv,
} from "../runtime/index.ts"
import type { createMcpOAuth } from "../runtime/extensions/mcp-oauth.ts"
import type { SkillsSource } from "../runtime/extensions/skills.ts"
import type { createThreadCollaboration } from "../runtime/thread-collaboration.ts"
import type {
  ToolExecutionContext,
  ToolFailure,
} from "../runtime/tools/types.ts"
import { rolloutAssetUrl } from "../protocol/asset-url.ts"
import { createBrowserActTool } from "./browser-act-tool.ts"
import { createBrowserInspectTool } from "./browser-inspect-tool.ts"
import { createBrowserWaitTool } from "./browser-wait-tool.ts"
import type { ComputerControl, ComputerUseOwner } from "./computer-control.ts"
import type { BrowserControl } from "./browser-control.ts"
import { computerInternalTool, computerModelTools } from "./computer-use.ts"
import { type createModelRouter, ModelRouteError } from "./model-router.ts"
import { createModelSourceTool } from "./model-source-tools.ts"
import {
  type OperationalFailureReporter,
  reportOperationalFailure,
} from "./operational-errors.ts"
import type { createProviderService } from "./provider-service.ts"
import type { createSessionTitleGenerator } from "./session-title.ts"

import type { ProjectStore } from "./sqlite-project-store.ts"
import type { ConfigurationSnapshot, UserConfigStore } from "./user-config.ts"
import type { createElicitationBroker } from "./user-interactions.ts"
import type { YakitoriApplicationOptions } from "./application-options.ts"
import { resolveProjectConfigRoot } from "./session-workspace.ts"
export function createSessionTurnFactory({
  options,
  workspace,
  projectStore,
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
  agentRuntime,
  threadCollaboration,
  rolloutAssets,
  assetBaseUrl,
  approvalPolicy,
  mcpManagers,
  sessionConfigurationPublishers,
  sessionTitle,
}: {
  options: YakitoriApplicationOptions
  workspace: string
  projectStore: ProjectStore
  createSessionUserConfig: (root: string) => UserConfigStore
  goalRuntime: GoalRuntime
  providerConfiguration: ReturnType<typeof createProviderService>
  computerControl: ComputerControl
  desktopBrowser: BrowserControl | undefined
  mcpOAuth: ReturnType<typeof createMcpOAuth>
  elicitations: ReturnType<typeof createElicitationBroker>
  reporter: OperationalFailureReporter
  broadcastNotification: (method: string, params: unknown) => void
  skillsSource: SkillsSource
  providerRegistry: ProviderRegistry
  injectedProviderNames: ReadonlySet<string>
  modelRouter: ReturnType<typeof createModelRouter>
  provider: { provider: string; model: string }
  permissionGate: ReturnType<typeof createPermissionGate>
  agentRuntime: AgentRuntime
  threadCollaboration: ReturnType<typeof createThreadCollaboration>
  rolloutAssets: ReturnType<typeof createRolloutAssets>
  assetBaseUrl: string | undefined
  approvalPolicy: ApprovalPolicy
  mcpManagers: Map<string, McpConnectionManager>
  sessionConfigurationPublishers: Map<string, () => Promise<void>>
  sessionTitle: ReturnType<typeof createSessionTitleGenerator> | undefined
}) {
  const createTrustedTools = (
    userShellEnv: UserShellEnv,
    includeMultiAgent = true,
  ) => [
    ...createDefaultTools({
      userShellEnv,
      includeMultiAgent,
      ...(includeMultiAgent ? { goalService: goalRuntime } : {}),
      execCommandLog: (message) => console.log(message),
    }),
    createModelSourceTool(providerConfiguration),
  ]
  // Sampling consumes the published directory. Catalog owners refresh it;
  // an unrelated provider must not add discovery work to another Turn.
  const readAgentModels = async (
    target: import("../kernel/events.ts").ModelSelection,
  ): Promise<AgentModelOverrides> => ({
    current: modelRouter.selectionFor(target.provider, target.model) ?? target,
    models: modelRouter
      .list()
      .filter((provider) => provider.availability === "available")
      .flatMap((provider) =>
        provider.models
          .filter((model) => model.visible !== false)
          .map((model) => ({
            provider: provider.name,
            model: model.id,
            ...(model.efforts === undefined ? {} : { efforts: model.efforts }),
            ...(model.defaultEffort === undefined
              ? {}
              : { defaultEffort: model.defaultEffort }),
          })),
      ),
    resolve(selection) {
      if (injectedProviderNames.has(selection.provider)) {
        providerRegistry.models(selection.provider).validate(selection)
        return selection
      }
      try {
        return modelRouter.route(selection)
      } catch (error) {
        if (!(error instanceof ModelRouteError)) throw error
        throw new AgentModelSelectionError(error.message)
      }
    },
  })
  return async (stored: StoredThread): Promise<SessionTaskRunner> => {
    const sideConversation = stored.metadata.placement === "side"
    const workingDirectory = stored.metadata.workingDirectory ?? workspace
    const configRoot = await resolveProjectConfigRoot(
      projectStore,
      workingDirectory,
      stored.metadata.projectId,
    )
    const sessionUserConfig = createSessionUserConfig(configRoot)
    const config = await sessionUserConfig.readSnapshot({
      cwd: workingDirectory,
    })
    const sessionConfiguration = config.configuration
    let publishedConfiguration = sessionConfiguration
    const shellEnvironmentPolicy =
      options.shellEnvironmentPolicy ??
      sessionConfiguration.shellEnvironmentPolicy
    const baseInstructions =
      options.baseInstructions ?? sessionConfiguration.baseInstructions
    const modelContextWindowTokens =
      options.modelContextWindowTokens ??
      sessionConfiguration.modelContextWindowTokens
    const sessionShellEnv =
      options.userShellEnv ??
      createUserShellEnv({
        ...(shellEnvironmentPolicy === undefined
          ? {}
          : { shellEnvironmentPolicy }),
      })
    let activeComputerTurn: ComputerUseOwner | undefined
    function claimComputer(
      context: ToolExecutionContext,
    ): ToolFailure | undefined {
      context.signal?.throwIfAborted()
      if (context.turnId === undefined)
        throw new Error("Computer use requires an active turn.")
      if (activeComputerTurn?.turnId !== context.turnId)
        throw new Error("Computer tool has no owning task.")
      const refusal = computerControl.acquire(activeComputerTurn)
      if (!refusal) return
      const message =
        refusal === "computer_taken_over"
          ? "The user took over the computer. Do not retry input until computer use is reconnected."
          : refusal === "computer_disconnected"
            ? "Computer use is disconnected. Reconnect computer use before sending another action."
            : refusal === "computer_cleanup_pending"
              ? "Computer input cleanup is unconfirmed. Do not send more input until the owning turn confirms cleanup."
              : "Computer use is busy in another conversation. Wait for that turn to finish before retrying."
      return { ok: false, code: refusal, message, content: message }
    }
    const toolRegistry = createToolRegistry([
      ...createTrustedTools(sessionShellEnv, !sideConversation).filter(
        (tool) =>
          tool.toolName.name !== "request_user_input_async" ||
          (!sideConversation && !isSubagentThread(stored)),
      ),
      ...(desktopBrowser
        ? [
            createBrowserInspectTool(desktopBrowser),
            createBrowserActTool(desktopBrowser),
            createBrowserWaitTool(desktopBrowser),
          ]
        : []),
    ])
    const mcpExtension =
      options.mcp === false
        ? undefined
        : createMcpExtension({
            registry: toolRegistry,
            connection: {
              authProvider: (name, config) =>
                "url" in config ? mcpOAuth.provider(name, config) : undefined,
              onElicitation: (request, signal) =>
                elicitations.request(
                  stored.metadata.id,
                  request.serverName,
                  request.params,
                  signal,
                ),
              turnEndTools: {
                [computerUseServerName]: {
                  name: computerInternalTool,
                  input: () => ({ action: "turn_ended" }),
                },
              },
              onBackgroundError: (cause) =>
                reportOperationalFailure(reporter, {
                  component: "mcp",
                  operation: "background",
                  cause,
                  sessionId: stored.metadata.id,
                }),
            },
            mapTools: (name, tools) =>
              name !== computerUseServerName
                ? tools
                : tools
                    .filter((tool) =>
                      computerModelTools.includes(tool.toolName.name),
                    )
                    .map((tool) => ({
                      ...tool,
                      approvalRequirement:
                        typeof tool.approvalRequirement === "object" &&
                        tool.approvalRequirement.kind === "approval"
                          ? {
                              ...tool.approvalRequirement,
                              action: "computer_control",
                            }
                          : tool.approvalRequirement,
                      supportsParallelToolCalls: false,
                      async execute(input, context) {
                        const refusal = claimComputer(context)
                        if (refusal) return refusal
                        return tool.execute(input, context)
                      },
                    })),
          })
    const mcpManager = mcpExtension?.manager
    mcpManager?.subscribeStatus(() =>
      broadcastNotification?.(mcpStatusChangedMethod, {
        sessionId: stored.metadata.id,
      }),
    )
    const failPreparation = async (
      cause: unknown,
      hooks?: ReturnType<typeof createHookRunner>,
    ): Promise<never> => {
      const mcpResult = await Promise.allSettled([mcpExtension?.close()])
      const resources = await Promise.allSettled([
        toolRegistry.dispose(),
        hooks?.dispose(),
      ])
      const errors = [...mcpResult, ...resources].flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      )
      if (errors.length > 0)
        throw new AggregateError(
          [cause, ...errors],
          "Session preparation and cleanup failed.",
        )
      throw cause
    }
    try {
      await mcpExtension?.update(
        resolveSessionMcpServers(config, workingDirectory),
      )
    } catch (error) {
      return failPreparation(error)
    }
    let processor: ReturnType<typeof createTurnProcessor>
    let hookRunner: ReturnType<typeof createHookRunner> | undefined
    try {
      hookRunner =
        sessionConfiguration.hooks === undefined
          ? undefined
          : createHookRunner(sessionConfiguration.hooks)
      processor = createTurnProcessor({
        ...(options.skills === undefined ? {} : { skills: options.skills }),
        skillsSource,
        ...(sideConversation
          ? {
              additionalInstructions: {
                id: "side-conversation",
                revision: "1",
                text: "Answer the new side conversation request. Treat inherited material as reference. Make changes only when explicitly requested in this conversation. Do not delegate to subagents.",
              },
            }
          : {}),
        prepareStepExtensions: async (signal) => {
          const snapshot = await sessionUserConfig.readSnapshot({
            cwd: workingDirectory,
          })
          publishedConfiguration = snapshot.configuration
          const servers = resolveSessionMcpServers(snapshot, workingDirectory)
          return {
            ...snapshot.configuration,
            skillMcpServers:
              (await mcpExtension?.prepare(servers, signal)) ?? [],
          }
        },
        readAgentModels,
        readAgentConfiguration: async () =>
          (
            await sessionUserConfig.readConfiguration({
              cwd: workingDirectory,
            })
          ).agents,
        readModelTransport: () => publishedConfiguration.modelTransport,
        loadSessionGoal: async () =>
          sideConversation ? undefined : goalRuntime.get(stored.metadata.id),
        modelClient: providerRegistry.createClient(),
        resolveModelRoute(selection, input, context) {
          // Embedders provide their own model contract. Subagents inherit
          // concrete targets, which are converted back to a model choice here.
          if (injectedProviderNames.has(selection.provider)) return selection
          const choice =
            input.source === "agent"
              ? (modelRouter.selectionFor(
                  selection.provider,
                  selection.model,
                ) ?? selection)
              : selection
          return modelRouter.route(
            { ...selection, ...choice },
            {
              ...(context.requiresImages ? { inputModalities: ["image"] } : {}),
              ...(context.contextWindowTokens === undefined
                ? {}
                : { contextWindowTokens: context.contextWindowTokens }),
              ...(context.preferredAccount === undefined
                ? {}
                : { preferredAccount: context.preferredAccount }),
            },
          )
        },
        provider: provider.provider,
        model: provider.model,
        ...(baseInstructions === undefined ? {} : { baseInstructions }),
        ...(modelContextWindowTokens === undefined
          ? {}
          : { modelContextWindowTokens }),
        ...(sessionConfiguration.modelAutoCompactTokenLimit === undefined
          ? {}
          : {
              modelAutoCompactTokenLimit:
                sessionConfiguration.modelAutoCompactTokenLimit,
            }),
        ...(sessionConfiguration.modelAutoCompactTokenLimitScope === undefined
          ? {}
          : {
              modelAutoCompactTokenLimitScope:
                sessionConfiguration.modelAutoCompactTokenLimitScope,
            }),
        permissionGate,
        resolveShellName: () => sessionShellEnv.shellName(),
        // Each Session owns both its external catalog and process manager.
        toolRegistry,
        waitForConnection: !sideConversation && !isSubagentThread(stored),
        ...(hookRunner === undefined ? {} : { hookRunner }),
        ...(hookRunner === undefined ||
        stored.metadata.workingDirectory === undefined
          ? {}
          : {
              sessionHookContext: {
                sessionId: stored.metadata.id,
                workspaceRoot: stored.metadata.workingDirectory,
                source: stored.rollout.some(
                  ({ item }) => item.type === "turn_started",
                )
                  ? "resume"
                  : "startup",
                isSubagent: isSubagentThread(stored),
              },
            }),
        ...(sideConversation
          ? {}
          : {
              agentControl: agentRuntime.registerThread(
                stored,
                sessionConfiguration.rolloutBudget,
              ),
              threadCollaboration,
            }),
        rolloutAssets,
        ...(assetBaseUrl === undefined
          ? {}
          : {
              assetUrl: (
                source: import("../protocol/asset-types.ts").RolloutAssetReference,
              ) => rolloutAssetUrl(source, assetBaseUrl),
            }),
        approvalPolicy,
        onOperationalFailure: (failure) => {
          reportOperationalFailure(reporter, {
            component: "turn-processor",
            operation: failure.operation,
            cause: failure.cause,
            sessionId: stored.metadata.id,
          })
        },
      })
    } catch (error) {
      return failPreparation(error, hookRunner)
    }
    if (mcpManager !== undefined)
      mcpManagers.set(stored.metadata.id, mcpManager)
    const ownedProcessor: SessionTaskRunner = {
      ...(processor.prepareSteering === undefined
        ? {}
        : { prepareSteering: processor.prepareSteering }),
      createTask(snapshot, input) {
        const task = processor.createTask(snapshot, input)
        return {
          ...task,
          async run(session, execution) {
            const released = Promise.withResolvers<void>()
            // Cleanup failures also flow through task settlement; retain a
            // rejection handler when no takeover caller is waiting on it.
            void released.promise.catch(() => {})
            const identity = {
              sessionId: stored.metadata.id,
              turnId: input.submissionId,
            }
            const interrupt = async (reason: string) => {
              goalRuntime.pauseForInterrupt(
                stored.metadata.id,
                input.submissionId,
              )
              await session.endpoints.send({
                type: "interrupt",
                expectedTurnId: input.submissionId,
                reason,
              })
            }
            const owner: ComputerUseOwner = {
              ...identity,
              released: released.promise,
              interrupt: () => interrupt("User took over the computer."),
            }
            desktopBrowser?.track(identity, () =>
              interrupt("User took over the browser tab."),
            )
            activeComputerTurn = owner
            const releaseComputer = async () => {
              try {
                if (computerControl.owner === owner) {
                  await mcpManager?.finishTurn()
                  computerControl.release(owner)
                }
                released.resolve()
              } catch (cause) {
                computerControl.markCleanupPending(owner)
                released.reject(cause)
                throw cause
              } finally {
                if (activeComputerTurn === owner) activeComputerTurn = undefined
              }
            }
            try {
              return await task.run(session, execution)
            } finally {
              await settleTaskResources(async () => {
                const results = await Promise.allSettled([
                  releaseComputer(),
                  desktopBrowser?.finishTurn(identity),
                ])
                const errors = results.flatMap((result) =>
                  result.status === "rejected" ? [result.reason] : [],
                )
                if (errors.length)
                  throw new AggregateError(errors, "Turn input cleanup failed.")
              })
            }
          },
        }
      },
      async dispose() {
        sessionConfigurationPublishers.delete(stored.metadata.id)
        await sessionTitle?.closeSession(stored.metadata.id)
        elicitations.cancelSession(stored.metadata.id)
        if (mcpManagers.get(stored.metadata.id) === mcpManager)
          mcpManagers.delete(stored.metadata.id)
        const mcpResult = await Promise.allSettled([
          mcpExtension?.close(),
          desktopBrowser?.closeSession(stored.metadata.id),
        ])
        const processorResult = await Promise.allSettled([
          processor.dispose?.(),
        ])
        const resourceResults = await Promise.allSettled([
          hookRunner?.dispose(),
        ])
        if (mcpResult[0]?.status === "fulfilled")
          computerControl.releaseSession(stored.metadata.id)
        const results = [...mcpResult, ...processorResult, ...resourceResults]
        const errors = results.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        )
        if (errors.length > 0) {
          throw new AggregateError(
            errors,
            `Failed to dispose Session ${stored.metadata.id}.`,
          )
        }
      },
    }
    // Publish disk/config changes at the host boundary. Task admission reads
    // this stable value synchronously; its captured transport never follows a
    // later settings update while model discovery is in flight.
    sessionConfigurationPublishers.set(stored.metadata.id, async () => {
      publishedConfiguration = (
        await sessionUserConfig.readSnapshot({ cwd: workingDirectory })
      ).configuration
    })
    sessionTitle?.openSession(stored.metadata.id)
    return sideConversation
      ? ownedProcessor
      : goalRuntime.wrapProcessor(stored.metadata, ownedProcessor)
  }
}
export function resolveSessionMcpServers(
  snapshot: ConfigurationSnapshot,
  workingDirectory: string,
): Readonly<
  Record<
    string,
    import("../runtime/extensions/mcp-connection-manager.ts").McpServerConfig
  >
> {
  return Object.fromEntries(
    Object.entries(snapshot.configuration.mcpServers ?? {}).map(
      ([name, config]) => {
        if (!("command" in config)) return [name, config]
        const origin = snapshot.origins[`mcp_servers.${name}.cwd`]
        const baseDirectory =
          origin === undefined ? workingDirectory : dirname(origin.path)
        return [
          name,
          {
            ...config,
            cwd:
              config.cwd === undefined
                ? workingDirectory
                : isAbsolute(config.cwd)
                  ? config.cwd
                  : resolve(baseDirectory, config.cwd),
          },
        ]
      },
    ),
  )
}

function isSubagentThread(stored: StoredThread): boolean {
  const agent = stored.metadata.metadata?.agent
  return isRecord(agent) && agent.kind === "subagent"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
