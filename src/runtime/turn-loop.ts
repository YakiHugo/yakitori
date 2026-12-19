import { clippedFileObservations } from "../core/context-manager.ts"
import { retainDesktopFailureCodes } from "../core/desktop-failures.ts"
import { ToolResultBatch } from "./tool-result-batch.ts"
import { isDeepStrictEqual } from "node:util"
import type { ResponseItemEnvelope, TurnContextItem } from "../core/rollout.ts"
import type {
  Session,
  SessionTaskRunner,
  TurnCompletion,
} from "../core/session.ts"
import type { TurnInput } from "../core/session-io.ts"
import type { ExecutionContext, TurnControl } from "../core/session-task.ts"
import { settleTaskResources, TaskCleanupError } from "../core/session-task.ts"
import {
  inputSource,
  turnInputSubmissionMetadata,
} from "../core/turn-input-metadata.ts"
import {
  inputContentText,
  inputContentToModelMessage,
} from "../core/user-input.ts"
import {
  createCompactionId,
  type ModelSelection,
  type ModelTransportPolicy,
  type SessionConfigurationSnapshot,
  type StartedExecutionItem,
  type TokenUsage,
  type TurnLatency,
} from "../kernel/index.ts"
import { answerTextParts } from "../protocol/model-output.ts"
import type { AgentModelOverrides } from "./agent-model-selection.ts"
import { readAssetSource } from "./models/asset-media.ts"
import {
  CompactionPreparation,
  canCompactPrefix,
  createBackgroundCompaction,
} from "./background-compaction.ts"
import {
  buildCompactionRequest,
  isContextOverflowError,
  isRejectedContextInput,
} from "./compaction.ts"
import {
  isMediaBudgetFailure,
  mediaBudgetCheckpoint,
  withCheckpointResources,
} from "./compaction-media.ts"
import {
  type CompactionRunInput,
  compactLiveHistory,
  compactModelHandoff,
  completeCompactionItem,
  rejectedInputPrefix,
} from "./compaction-runner.ts"
import { ModelNotConfiguredError } from "./models/configured-models-manager.ts"
import { observeEnvironment } from "./environment-context.ts"
import { isAbortError, ModelFailureError } from "./errors.ts"
import { HookEvent } from "./extensions/hooks.ts"
import {
  createRunnerTimingPolicy,
  createSessionExecutionPolicy,
  type RunnerTimingPolicy,
} from "./limits.ts"
import {
  type ModelContentBlock,
  type ModelNativeItem,
  type ModelRequest,
  ModelStopReason,
  type ModelToolCallBlock,
  type ModelToolDefinition,
  type ModelUsage,
  type StreamFn,
} from "./models/model.ts"
import { createModelAttemptTracker } from "./models/model-attempt.ts"
import { createCompactionReplacementHistory } from "./models/model-context.ts"
import {
  completeToolCallHistory,
  envelope,
  historyMessageForRequest,
} from "./models/model-history.ts"
import { prepareModelMedia } from "./models/model-media.ts"
import type { ModelClientSession } from "./models/model-provider.ts"
import { prepareModelRequestPlan } from "./models/model-request-plan.ts"
import { modelRoutingRequirements } from "./models/model-routing-requirements.ts"
import { consumeModelWarmup } from "./models/model-warmup.ts"
import { createPermissionGate, type PermissionGate } from "./permission-gate.ts"
import {
  createTurnContext,
  resolveModelRequestPolicy,
  SessionConfiguration,
  toolHistoryOutputBudget,
} from "./session-configuration.ts"
import {
  completeToolItem,
  executeToolCalls,
  toolFileObservations,
} from "./tool-execution.ts"
import {
  createToolExecutionGate,
  type ToolExecutionGate,
} from "./tool-execution-gate.ts"
import { resolveWorkspaceRoot } from "./tools/path-policy.ts"
import type { ToolRegistry } from "./tools/registry.ts"
import { finalizeToolOutput } from "./tools/result-output.ts"
import { captureStepContext, type StepContext } from "./tools/spec-plan.ts"
import { createVisibleFileObservationsFromMessages } from "./tools/visible-file-observations.ts"
import { waitForTurnReadiness } from "./turn-readiness.ts"
import { buildWorldState, diffWorldState } from "./world-state.ts"
import { createTurnHooks, recordHookContext } from "./turn-hooks.ts"
import {
  type TurnLoopOptions,
  reportOperationalFailure,
} from "./turn-loop-options.ts"
import {
  consumeModelStream,
  completedResponseItems,
  throwIfAborted,
} from "./model-stream-consumer.ts"
import {
  assessModelRequest,
  estimateCheckpointTokens,
  stepMediaOptions,
} from "./model-request-preflight.ts"
import { RepeatedToolCalls } from "./repeated-tool-calls.ts"
// Follow grok-build's bounded Length salvage, enabled by default in Yakitori.
// Ordinary tool progress has no step limit. Unlike grok's adapters, Yakitori
// retains Length alongside complete calls across providers, so its tool streak
// guard also covers paths grok normalizes to ToolUse. Stop before another sample
// can stream more tool effects. These are recovery safety bounds, not quotas.
const MAX_LENGTH_CONTINUATIONS = 2
const MAX_LENGTH_TOOL_STREAK = 5
// Local safety boundary: server-tool pauses must not spin forever without a
// user-visible completed answer. This is not an Anthropic product quota.
const MAX_SERVER_TOOL_PAUSES = 8
const LENGTH_CONTINUE_REMINDER =
  "Your previous answer was cut off by a generation limit. Continue exactly where it stopped, without repeating it. If a newer user message follows this reminder, answer that message instead."

export function createTurnLoop(options: TurnLoopOptions): SessionTaskRunner {
  if (options.modelClient === undefined && options.stream === undefined) {
    throw new Error("Turn processor requires a model client or stream.")
  }
  const toolRegistry = options.toolRegistry
  const permissionGate = options.permissionGate ?? createPermissionGate()
  const executionPolicy =
    options.executionPolicy ?? createSessionExecutionPolicy()
  const runtimeTiming = options.runtimeTiming ?? createRunnerTimingPolicy()
  const approvalPolicy = options.approvalPolicy ?? "always_approve"
  const provider = options.provider ?? "faux"
  const model = options.model ?? "scripted"
  const toolExecutionGate = createToolExecutionGate(options.onActiveToolCount)
  const { ensureSessionHooks, lifecycle } = createTurnHooks(options)
  let firstSampling = true
  return {
    async dispose() {
      const lifecycleResults = await Promise.allSettled([lifecycle()])
      const resourceResults = await Promise.allSettled([
        Promise.resolve().then(() => options.modelClient?.close()),
        Promise.resolve().then(() => toolRegistry.dispose()),
      ])
      const errors = [...lifecycleResults, ...resourceResults].flatMap(
        (result) => (result.status === "rejected" ? [result.reason] : []),
      )
      if (errors.length > 0) {
        throw new AggregateError(errors, "Failed to dispose Turn processor.")
      }
    },
    createTask(snapshot, input) {
      const metadata = snapshot.metadata
      if (
        metadata.mateId === undefined ||
        metadata.mateRevisionId === undefined
      ) {
        throw new Error("Thread is missing Mate attribution for execution.")
      }
      if (metadata.workingDirectory === undefined) {
        throw new Error("Thread is missing a working directory for execution.")
      }
      const modelChoice: ModelSelection = input.modelSelection ??
        snapshot.configuration?.modelChoice ??
        snapshot.configuration?.defaultTarget ??
        snapshot.inheritedModelChoice ?? { provider, model }
      const selection =
        options.resolveModelRoute?.(
          modelChoice,
          input,
          modelRouteContext(snapshot, input),
        ) ?? modelChoice
      const modelTransport = structuredClone(
        options.readModelTransport === undefined
          ? snapshot.configuration?.modelTransport
          : options.readModelTransport(),
      )
      const resolveConfiguration = (
        models: import("./models/models-manager.ts").ModelsManager | undefined,
      ) => {
        return snapshot.configuration === undefined
          ? SessionConfiguration.create(
              {
                selection,
                workspaceRoot: requireValue(
                  metadata.workingDirectory,
                  "Working directory",
                ),
                enabledTools: toolRegistry.trustedToolNames(),
                approvalPolicy,
                promptCacheKey: metadata.conversationId,
                ...(options.baseInstructions === undefined
                  ? {}
                  : { baseInstructions: options.baseInstructions }),
                executionPolicy,
                ...(options.modelContextWindowTokens === undefined
                  ? {}
                  : {
                      modelContextWindowTokens:
                        options.modelContextWindowTokens,
                    }),
                ...(options.modelAutoCompactTokenLimit === undefined
                  ? {}
                  : {
                      modelAutoCompactTokenLimit:
                        options.modelAutoCompactTokenLimit,
                    }),
                ...(options.modelAutoCompactTokenLimitScope === undefined
                  ? {}
                  : {
                      modelAutoCompactTokenLimitScope:
                        options.modelAutoCompactTokenLimitScope,
                    }),
                ...(modelTransport === undefined ? {} : { modelTransport }),
              },
              models,
            )
          : SessionConfiguration.restore(
              replaceModelTransport(
                snapshot.configuration,
                selection,
                modelTransport,
              ),
              models,
            )
      }
      let capturedConfiguration: SessionConfiguration | undefined
      try {
        capturedConfiguration = resolveConfiguration(
          options.modelClient?.models(selection.provider),
        )
      } catch (error) {
        if (!(error instanceof ModelNotConfiguredError)) throw error
      }
      // The provider's synchronous start captures its transport/capabilities
      // before host reloads. Discovery is a shared catalog service, not a Turn effect.
      const modelSession = options.modelClient?.startTurn(
        selection.provider,
        resolveModelRequestPolicy(modelTransport, selection.provider),
      )
      let closeActiveStream: (() => Promise<void>) | undefined
      let closePromise: Promise<void> | undefined
      const closeModelSession = () =>
        (closePromise ??= Promise.resolve().then(() => modelSession?.close()))
      return {
        async run(session, execution) {
          try {
            throwIfAborted(execution.signal)
            const models = modelSession?.models
            // Cancellation detaches only our wait on this Session-owned catalog;
            // discovery can safely finish for the other consumers of that service.
            await waitForTurnReadiness(
              Promise.resolve().then(() => models?.refresh()),
              execution.signal,
            )
            const configuration =
              capturedConfiguration ??
              resolveConfiguration(modelSession?.models)
            const { serviceId: _previousService, ...snapshotConfiguration } =
              configuration.snapshot
            const context = {
              turnId: input.submissionId,
              configuration: {
                ...snapshotConfiguration,
                ...(modelSession?.serviceId === undefined
                  ? {}
                  : { serviceId: modelSession.serviceId }),
                ...(options.resolveModelRoute ? { modelChoice } : {}),
              },
              selection,
            }
            await session.beginExecution(execution, context)
            await ensureSessionHooks(
              session,
              execution,
              input.submissionId,
              execution.signal,
            )
            return await executeTurn({
              session,
              execution,
              input,
              context,
              modelSession,
              beginSampling() {
                const loaded =
                  firstSampling && snapshot.context.history.length > 0
                firstSampling = false
                return loaded
              },
              control: {
                signal: execution.signal,
                takeSteering: () => session.takeSteering(execution),
                takeSteeringOrComplete: () =>
                  session.takeSteeringOrComplete(execution),
              },
              signal: execution.signal,
              toolRegistry,
              permissionGate,
              runtimeTiming,
              toolExecutionGate,
              options,
              setStreamCleanup(close) {
                closeActiveStream = close
              },
            })
          } finally {
            await settleTaskResources(closeModelSession)
          }
        },
        async abort() {
          const results = await Promise.allSettled([
            Promise.resolve()
              .then(() => closeActiveStream?.())
              .catch((cause: unknown) => {
                reportOperationalFailure(options.onOperationalFailure, {
                  operation: "abort-model-stream",
                  cause,
                })
                throw cause
              }),
            closeModelSession().catch((cause: unknown) => {
              reportOperationalFailure(options.onOperationalFailure, {
                operation: "close-model-session",
                cause,
              })
              throw cause
            }),
          ])
          const errors = results.flatMap((result) =>
            result.status === "rejected" ? [result.reason] : [],
          )
          if (errors.length > 0)
            throw new TaskCleanupError(
              new AggregateError(errors, "Failed to stop model resources."),
            )
        },
      }
    },

    prepareSteering(snapshot, input) {
      if (
        snapshot.configuration === undefined ||
        input.modelSelection === undefined
      ) {
        return undefined
      }
      const selection =
        options.resolveModelRoute?.(
          input.modelSelection,
          input,
          modelRouteContext(snapshot, input),
        ) ?? input.modelSelection
      return SessionConfiguration.restore(
        {
          ...snapshot.configuration,
          defaultTarget: selection,
          ...(options.resolveModelRoute
            ? { modelChoice: input.modelSelection }
            : {}),
        },
        options.modelClient?.models(selection.provider),
      ).snapshot
    },
  }
}

function modelRouteContext(
  snapshot: import("../core/session.ts").SessionSnapshot,
  input: TurnInput,
) {
  const requirements = modelRoutingRequirements({
    history: snapshot.context.history.map(({ item }) => item),
    attachments: input.content.attachments,
    ...(snapshot.configuration === undefined
      ? {}
      : { configuration: snapshot.configuration }),
  })
  return {
    ...requirements,
    requiresImages: requirements.inputModalities?.includes("image") ?? false,
  }
}

function replaceModelTransport(
  snapshot: SessionConfigurationSnapshot,
  selection: ModelSelection,
  modelTransport: ModelTransportPolicy | undefined,
): SessionConfigurationSnapshot {
  const { modelTransport: _previous, ...rest } = snapshot
  return {
    ...rest,
    defaultTarget: selection,
    ...(modelTransport === undefined ? {} : { modelTransport }),
  }
}

async function executeTurn(input: {
  readonly session: Session
  readonly execution: ExecutionContext
  readonly modelSession: ModelClientSession | undefined
  readonly beginSampling: () => boolean
  readonly input: TurnInput
  readonly context: TurnContextItem
  readonly control: TurnControl
  readonly signal: AbortSignal
  readonly toolRegistry: ToolRegistry
  readonly permissionGate: PermissionGate
  readonly runtimeTiming: RunnerTimingPolicy
  readonly toolExecutionGate: ToolExecutionGate
  readonly options: TurnLoopOptions
  readonly setStreamCleanup: (close: (() => Promise<void>) | undefined) => void
}): Promise<TurnCompletion | undefined> {
  const processorStartedAt = Date.now()
  let admittedAt: number | undefined
  const metadata = input.session.executionSnapshot(input.execution).metadata
  const modelSession = input.modelSession
  try {
    const models = modelSession?.models
    await waitForTurnReadiness(
      Promise.resolve().then(() => models?.refresh()),
      input.signal,
    )
    const requestSettings = SessionConfiguration.restore(
      input.context.configuration,
      models,
    ).resolveStep(input.context.selection, models)
    const turn = createTurnContext({
      requestSettings,
      mateId: requireValue(metadata.mateId, "Mate id"),
      mateRevisionId: requireValue(metadata.mateRevisionId, "Mate revision id"),
    })
    if (turn.requestSettings.modelInfo.usedFallbackModelMetadata) {
      input.session.emitWarning(
        input.execution,
        `Complete model metadata for ${turn.requestSettings.target.provider}/${turn.requestSettings.target.model} was not found. Yakitori is using defaults for unreported settings.`,
      )
    }
    const stream = modelSession?.stream ?? input.options.stream
    if (stream === undefined) {
      throw new Error("Turn has no model stream.")
    }
    let initialInputHandled = false
    const admitInitialInput = async (): Promise<boolean> => {
      if (initialInputHandled) return true
      initialInputHandled = true
      const promptHook =
        inputSource(input.input) === "human"
          ? await input.options.hookRunner?.run({
              event: HookEvent.UserPromptSubmit,
              payload: {
                session_id: metadata.id,
                turn_id: input.input.submissionId,
                prompt: inputContentText(input.input.content),
              },
              cwd: requireValue(metadata.workingDirectory, "Working directory"),
              signal: input.signal,
            })
          : undefined
      if (promptHook?.continue === false) {
        await recordHookContext(
          input.session,
          input.execution,
          input.input.submissionId,
          promptHook.additionalContext ?? [],
        )
        return false
      }
      await input.session.recordInitialInput(input.execution)
      admittedAt = Date.now()
      await recordHookContext(
        input.session,
        input.execution,
        input.input.submissionId,
        promptHook?.additionalContext ?? [],
      )
      return true
    }
    const loop: { finalize?: () => Promise<void> } = {}
    try {
      return await executeTurnModelLoop(
        input,
        turn,
        stream,
        modelSession,
        loop,
        admitInitialInput,
        {
          startedAt: processorStartedAt,
          get admittedAt() {
            return admittedAt
          },
        },
      )
    } finally {
      await loop.finalize?.()
    }
  } catch (error) {
    if (input.signal.aborted || isAbortError(error)) {
      try {
        await input.options.hookRunner?.run({
          event: HookEvent.Interrupt,
          payload: {
            session_id: metadata.id,
            turn_id: input.input.submissionId,
            reason: error instanceof Error ? error.message : String(error),
          },
          cwd: requireValue(metadata.workingDirectory, "Working directory"),
        })
      } catch (cause) {
        reportOperationalFailure(input.options.onOperationalFailure, {
          operation: "execute-hook",
          cause,
        })
      }
    }
    throw error
  }
}

async function executeTurnModelLoop(
  input: Parameters<typeof executeTurn>[0],
  turn: ReturnType<typeof createTurnContext>,
  stream: StreamFn,
  modelSession: ModelClientSession | undefined,
  loop: { finalize?: () => Promise<void> },
  admitInitialInput: () => Promise<boolean>,
  timing: Readonly<{ startedAt: number; admittedAt: number | undefined }>,
): Promise<TurnCompletion | undefined> {
  const compactionStrategy = modelSession?.compactionStrategy
  const wireApi = modelSession?.wireApi
  const nativePdf = modelSession?.nativePdf === true
  const metadata = input.session.executionSnapshot(input.execution).metadata
  const latency: { -readonly [K in keyof TurnLatency]: TurnLatency[K] } = {
    setupMs: Math.max(0, Date.now() - timing.startedAt),
    compactionWaitMs: 0,
    backgroundCompactionMs: 0,
    backgroundCompactionOverlapMs: 0,
    backgroundCompactionsApplied: 0,
    backgroundCompactionsDiscarded: 0,
  }
  const elapsed = () => Math.max(0, Date.now() - timing.startedAt)
  const usages: ModelUsage[] = []
  let serverToolPauses = 0
  let modelCalls = 0
  let compactionModelCalls = 0
  let warmupStarted = false
  let warmupModelCalls = 0
  let toolCalls = 0
  let modelDurationMs = 0
  let toolDurationMs = 0
  let timeToFirstTokenTotalMs = 0
  let timeToFirstTokenSamples = 0
  let lengthContinuations = 0
  let lengthToolStreak = 0
  const repeatedTools = new RepeatedToolCalls()
  const checkRepeatedTools = async () => {
    const repeatedToolReminder = repeatedTools.beforeSampling()
    if (repeatedToolReminder) {
      await input.session.recordConversationItems(input.execution, [
        envelope(input.input.submissionId, {
          role: "developer",
          content: [{ type: "text", text: repeatedToolReminder }],
        }),
      ])
    }
  }
  let continuingAnswer = false
  let continuationReminderNeeded = true
  let continuationNeedsCompaction = false
  const answerItemIds: string[] = []
  const backgroundUsage: ModelUsage[] = []
  const discardedUsage: ModelUsage[] = []
  let firstRequestUsage: TokenUsage | undefined
  let firstRequestAfterLoad = false
  let firstRequestIndex = 1
  let preparedThisCycle = false
  const background: { current?: CompactionPreparation } = {}
  const settlePreparation = async (discard: boolean) => {
    const job = background.current
    if (!job) return
    delete background.current
    const stop = discard
      ? undefined
      : input.session.observeSteering(input.execution, () =>
          job.controller.abort(),
        )
    const startedAt = Date.now()
    try {
      const candidate = await job.settle(discard)
      const end = job.finishedAt ?? Date.now()
      latency.backgroundCompactionMs += Math.max(0, end - job.startedAt)
      latency.backgroundCompactionOverlapMs += Math.max(
        0,
        Math.min(end, job.toolsDrainedAt ?? startedAt) - job.startedAt,
      )
      latency.compactionWaitMs =
        (latency.compactionWaitMs ?? 0) + Math.max(0, end - startedAt)
      backgroundUsage.push(...job.usage)
      if (!candidate) {
        latency.backgroundCompactionsDiscarded++
        discardedUsage.push(...job.usage)
      }
      return candidate
    } finally {
      stop?.()
    }
  }
  const finish = (reason?: TurnCompletion["reason"]): TurnCompletion => ({
    answerItemIds: [...answerItemIds],
    ...(reason ? { reason } : {}),
  })
  // Failed and interrupted Turns can still have measured usage, including
  // a discarded draft. Settle all producers before taking the final snapshot.
  loop.finalize = async () => {
    await settlePreparation(true)
    if (modelCalls + compactionModelCalls + warmupModelCalls === 0) return
    const prepared = aggregateTokenUsage(backgroundUsage)
    const discarded = aggregateTokenUsage(discardedUsage)
    input.session.recordTurnMetrics(input.execution, {
      modelCalls: modelCalls + compactionModelCalls + warmupModelCalls,
      ...(firstRequestUsage ? { firstRequestUsage } : {}),
      ...(modelCalls === 0 ? {} : { firstRequestAfterLoad }),
      ...(prepared ? { backgroundCompactionUsage: prepared } : {}),
      ...(discarded ? { discardedCompactionUsage: discarded } : {}),
      toolCalls,
      modelDurationMs,
      toolDurationMs,
      latency: {
        ...latency,
        ...(timing.admittedAt === undefined
          ? {}
          : { admissionMs: Math.max(0, timing.admittedAt - timing.startedAt) }),
      },
      ...(timeToFirstTokenSamples === 0
        ? {}
        : {
            averageTimeToFirstTokenMs: Math.round(
              timeToFirstTokenTotalMs / timeToFirstTokenSamples,
            ),
          }),
    })
  }
  const onCompactionModelTiming = (
    durationMs: number,
    timeToFirstTokenMs: number | undefined,
  ) => {
    // modelCalls also controls normal-step admission and context injection.
    // Compaction shares usage and metrics, but must not advance that counter.
    compactionModelCalls += 1
    modelDurationMs += durationMs
    if (timeToFirstTokenMs !== undefined) {
      timeToFirstTokenTotalMs += timeToFirstTokenMs
      timeToFirstTokenSamples += 1
    }
  }
  let sampledThrough: string | undefined
  async function checkpointMedia(
    history: readonly ResponseItemEnvelope[],
    olderOnly: boolean,
  ) {
    const checkpoint = mediaBudgetCheckpoint(
      history,
      sampledThrough,
      input.input.submissionId,
      input.options.rolloutAssets,
      olderOnly,
    )
    if (!checkpoint) return false
    await settlePreparation(true)
    const startedAt = Date.now()
    throwIfAborted(input.signal)
    if (
      !(await input.session.checkpointHistory(input.execution, {
        ...checkpoint,
        worldState: "preserve",
      }))
    )
      return false
    const item: StartedExecutionItem = {
      type: "context_compaction",
      itemId: createCompactionId(),
    }
    input.session.emitItemStarted(input.execution, item)
    await input.session.recordItemCompletions(input.execution, [
      completeCompactionItem(item, "completed"),
    ])
    latency.compactionWaitMs =
      (latency.compactionWaitMs ?? 0) + Math.max(0, Date.now() - startedAt)
    preparedThisCycle = false
    return true
  }
  let compactedAtModelCall = -1
  let preserveBatchAtModelCall = -1
  const pendingContextInputs = [input.input]
  const pendingSteering: TurnInput[] = []
  let previousDiagnostics = new Set<string>()
  for (;;) {
    let step: StepContext | undefined
    let pendingRequest: CompactionRunInput | undefined
    const pendingTools: Promise<PromiseSettledResult<void>>[] = []
    let resultBatch = new ToolResultBatch()
    let pendingToolBatches = 0
    let warmupStartedAt: number | undefined
    let warmupEndedAt: number | undefined
    let warmupController: AbortController | undefined
    let warmupWork: Promise<PromiseSettledResult<void>> | undefined
    const samplingAbort = new AbortController()
    let stopObservingSteering: (() => void) | undefined
    try {
      throwIfAborted(input.signal)
      if (!continuingAnswer) answerItemIds.length = 0
      const budget = input.options.agentControl?.rolloutBudget
      budget?.assertAvailable()
      const reminder = budget?.pendingReminder(metadata.id)
      if (reminder !== undefined) {
        await input.session.recordConversationItems(input.execution, [
          envelope(input.input.submissionId, {
            role: "developer",
            content: [
              {
                type: "text",
                text: `<rollout_budget>\nShared session budget remaining: ${reminder.remainingTokens} weighted tokens.\n</rollout_budget>`,
              },
            ],
          }),
        ])
        budget?.markDelivered(metadata.id, reminder)
      }
      pendingSteering.push(...input.control.takeSteering())
      const preparedContext =
        (await input.options.prepareStepContext?.({
          workingDirectory: turn.requestSettings.workspaceRoot,
          signal: input.signal,
        })) ?? {}
      const readModelCatalog = async (
        target: import("../kernel/events.ts").ModelSelection,
      ): Promise<AgentModelOverrides> => {
        if (input.options.readAgentModels !== undefined)
          return waitForTurnReadiness(
            input.options.readAgentModels(target),
            input.signal,
          )
        const models =
          input.options.modelClient?.models(target.provider) ??
          modelSession?.models
        return {
          current: target,
          models:
            models === undefined
              ? []
              : (
                  await waitForTurnReadiness(models.listModels(), input.signal)
                ).map((model) => ({ ...model, provider: target.provider })),
          resolve(selection) {
            models?.validate(selection)
            return selection
          },
        }
      }
      const multiAgent = input.options.agentControl?.runtimeContext(metadata.id)
      // Depth is fixed for this agent. Temporary slot pressure is checked at spawn.
      const settings =
        multiAgent !== undefined && multiAgent.depth >= multiAgent.maxDepth
          ? {
              ...turn.requestSettings,
              enabledTools: turn.requestSettings.enabledTools.filter(
                (name) => name !== "spawn_agent",
              ),
            }
          : turn.requestSettings
      const modelCatalog =
        multiAgent !== undefined &&
        preparedContext.agents?.exposeModelOverrides === true &&
        settings.enabledTools.includes("spawn_agent") &&
        input.toolRegistry.trustedToolNames().includes("spawn_agent")
          ? await readModelCatalog(settings.target)
          : undefined
      step = captureStepContext({
        ...(preparedContext.skillTool ? { skillTool: preparedContext.skillTool } : {}),
        ...(modelCatalog === undefined
          ? {}
          : { agentModelOverrides: modelCatalog }),
        registry: input.toolRegistry,
        configuration: settings,
        ...(wireApi === undefined ? {} : { wireApi }),
        nativePdf,
        ...(modelSession?.serviceId === undefined
          ? {}
          : { serviceId: modelSession.serviceId }),
        ...(modelSession?.toolCapabilities === undefined
          ? {}
          : { toolCapabilities: modelSession.toolCapabilities }),
      })
      const configuration = step.configuration
      const toolPlan = step.toolRouter
      const workspaceRoot = await resolveWorkspaceRoot(
        configuration.workspaceRoot,
      )
      const currentDiagnostics = new Set<string>()
      for (const diagnostic of preparedContext.diagnostics ?? []) {
        const key = JSON.stringify(diagnostic)
        if (currentDiagnostics.has(key)) continue
        currentDiagnostics.add(key)
        if (previousDiagnostics.has(key)) continue
        const message = `${diagnostic.path}: ${diagnostic.message}`
        input.session.emitWarning(input.execution, message)
        reportOperationalFailure(input.options.onOperationalFailure, {
          operation: "load-instructions",
          cause: new Error(message),
        })
      }
      previousDiagnostics = currentDiagnostics
      const environment = observeEnvironment({
        workspaceRoot,
        workingDirectory: configuration.workspaceRoot,
        ...(input.options.resolveShellName === undefined
          ? {}
          : { shell: await input.options.resolveShellName() }),
        ...(input.options.now === undefined
          ? {}
          : { now: input.options.now() }),
      })
      const beforeStep = input.session.executionSnapshot(input.execution)
      const currentInputIndex = beforeStep.context.history.findIndex(
        (entry) => entry.turnId === input.input.submissionId,
      )
      const compactionHistory =
        (modelCalls === 0 || input.input.manualCompact) &&
        currentInputIndex >= 0
          ? beforeStep.context.history.slice(0, currentInputIndex)
          : beforeStep.context.history
      let sharedPdfLimit = false
      const mediaOptions = {
        ...stepMediaOptions(step, input.options.rolloutAssets, input.signal),
        onSharedPdfLimit() {
          sharedPdfLimit = true
        },
      }
      const preflightSource = completeToolCallHistory(
        compactionHistory.map(historyMessageForRequest),
        toolPlan.exposes,
      )
      const preparedMessages = await prepareModelMedia(
        preflightSource,
        mediaOptions,
      )
      const admission = assessModelRequest({
        history: compactionHistory,
        messages: preparedMessages,
        activeContextTokens:
          beforeStep.context.contextTokenHistoryAnchorTokens ??
          beforeStep.context.activeContextTokens,
        autoCompactPrefillTokens: beforeStep.context.autoCompactPrefillTokens,
        historyAnchorItemId: beforeStep.context.contextTokenHistoryAnchorItemId,
        baselineProvider: beforeStep.context.contextTokenProvider,
        baselineModel: beforeStep.context.contextTokenModel,
        step,
      })
      const priorModelId = previousModelId(
        beforeStep.context.history,
        input.context,
      )
      const worldState = buildWorldState({
        configuration,
        enabledToolNames: new Set(
          [...toolPlan.definitions, ...toolPlan.deferredDefinitions].map(
            (definition) => definition.name,
          ),
        ),
        ...(baseModelId(input.context) === undefined
          ? {}
          : { baseModelId: baseModelId(input.context) }),
        ...(priorModelId === undefined
          ? {}
          : { previousModelId: priorModelId }),
        environment,
        ...(preparedContext.sections === undefined
          ? {}
          : { extensionSections: preparedContext.sections }),
        ...(multiAgent === undefined ? {} : { multiAgent }),
      })
      const compactionEpoch = JSON.stringify([
        configuration,
        step.toolRouter.modelDefinitions,
        step.toolWireProtocol,
        preparedContext.compactionKey,
        input.options.additionalInstructions,
      ])
      const job = background.current
      const due = admission.shouldCompact || continuationNeedsCompaction
      const stale =
        job &&
        (job.epoch !== compactionEpoch ||
          pendingSteering.length > 0 ||
          job.controller.signal.aborted ||
          !isDeepStrictEqual(
            compactionHistory.slice(0, job.prefix.length),
            job.prefix,
          ))
      if (job && (stale || due || job.failure)) {
        const candidate = await settlePreparation(Boolean(stale))
        throwIfAborted(input.signal)
        if (candidate && due) {
          const applied = await input.session.checkpointHistory(
            input.execution,
            {
              replacement: candidate.replacement,
              summary: candidate.summary,
              baseHistoryLength: candidate.prefix.length,
              expectedPrefix: candidate.prefix,
              worldState: "preserve",
            },
          )
          if (applied) {
            latency.backgroundCompactionsApplied += 1
            preserveBatchAtModelCall = modelCalls
            preparedThisCycle = false
            continuationNeedsCompaction = false
            const item: StartedExecutionItem = {
              type: "context_compaction",
              itemId: createCompactionId(),
            }
            input.session.emitItemStarted(input.execution, item)
            await input.session.recordItemCompletions(input.execution, [
              completeCompactionItem(item, "completed"),
            ])
            const history = input.session.executionSnapshot(input.execution)
              .context.history
            const tokens = await estimateCheckpointTokens(
              history,
              step,
              input.options.rolloutAssets,
              input.signal,
            )
            await input.session.recordContextTokens(input.execution, {
              activeContextTokens: tokens,
              inputTokens: tokens,
              estimatedPrefill: true,
              historyAnchorItemId:
                history.at(-1)?.id ?? input.input.submissionId,
              provider: step.target.provider,
              model: step.target.model,
            })
            continuationReminderNeeded = true
            budget?.rearm(metadata.id)
            continue
          }
          latency.backgroundCompactionsDiscarded += 1
          discardedUsage.push(...job.usage)
        }
      }
      const compactionRun: CompactionRunInput = {
        session: input.session,
        execution: input.execution,
        turnId: input.input.submissionId,
        step,
        worldState,
        history: compactionHistory,
        injectWorldState: modelCalls !== 0,
        stream,
        strategy: compactionStrategy,
        wireApi,
        scope: modelSession?.continuationScope,
        signal: input.signal,
        rolloutAssets: input.options.rolloutAssets,
        assetUrl: input.options.assetUrl,
        rolloutBudget: budget,
        hookRunner: input.options.hookRunner,
        onHookContext: (context) =>
          recordHookContext(
            input.session,
            input.execution,
            input.input.submissionId,
            context,
          ),
        async sample(request, stream, wireApi, toolPolicy) {
          const modelStartedAt = Date.now()
          input.session.recordRequestStartedAt(input.execution, modelStartedAt)
          let firstTokenAt: number | undefined
          return consumeModelStream({
            request,
            stream,
            wireApi,
            toolPolicy,
            recordModelAttempt: (attempt) =>
              input.session.recordModelAttempt(input.execution, attempt),
            emitWarning: (message, diagnostic) =>
              input.session.emitWarning(input.execution, message, diagnostic),
            onOperationalFailure: input.options.onOperationalFailure,
            onRetry: () =>
              input.session.invalidateRequestStartedAt(input.execution),
            onFirstToken() {
              firstTokenAt ??= Date.now()
            },
            async onUsage(usage) {
              usages.push(usage)
              const aggregate = aggregateTokenUsage(usages)
              if (aggregate !== undefined)
                await input.session.checkpointUsage(input.execution, aggregate)
              budget?.recordUsage(usage)
            },
            setStreamCleanup: input.setStreamCleanup,
          }).finally(() => {
            onCompactionModelTiming(
              Date.now() - modelStartedAt,
              firstTokenAt === undefined
                ? undefined
                : firstTokenAt - modelStartedAt,
            )
          })
        },
      }
      if (input.input.manualCompact) {
        const startedAt = Date.now()
        await input.session.recordModelContext(input.execution, {
          provider: step.target.provider,
          model: step.target.model,
          ...(step.modelInfo.compactionHash === undefined
            ? {}
            : { compactionHash: step.modelInfo.compactionHash }),
        })
        const compacted = await compactLiveHistory({
          ...compactionRun,
          injectWorldState: true,
          baseHistoryLength: beforeStep.context.history.length,
          trigger: "manual",
        })
        if (!compacted)
          throw new Error("There is no conversation history to compact.")
        latency.compactionWaitMs = Math.max(0, Date.now() - startedAt)
        return
      }
      const handoffStartedAt = Date.now()
      if (
        await compactModelHandoff({
          ...compactionRun,
          client: input.options.modelClient,
          selectedSession: modelSession,
          configuration: input.context.configuration,
          previousModel: beforeStep.context.previousModel,
          checkPreviousModel:
            modelCalls === 0 && compactedAtModelCall !== modelCalls,
          activeTokens: admission.activeTokens,
          registry: input.toolRegistry,
        })
      ) {
        latency.compactionWaitMs =
          (latency.compactionWaitMs ?? 0) +
          Math.max(0, Date.now() - handoffStartedAt)
        compactedAtModelCall = modelCalls
        continue
      }
      // A fresh tool batch can exceed the soft trigger by itself or after
      // applying a draft. Sample it once before summarizing. Hard limits and
      // explicit provider rejections still need their own recovery path.
      const inputLimit =
        configuration.modelCapacity?.inputContextLimitTokens ?? Infinity
      if (
        due &&
        (preserveBatchAtModelCall !== modelCalls ||
          admission.activeTokens >= inputLimit ||
          continuationNeedsCompaction) &&
        compactedAtModelCall !== modelCalls
      ) {
        const startedAt = Date.now()
        const compacted = await compactLiveHistory(compactionRun)
        latency.compactionWaitMs =
          (latency.compactionWaitMs ?? 0) + Math.max(0, Date.now() - startedAt)
        if (compacted) {
          preparedThisCycle = false
          compactedAtModelCall = modelCalls
          continuationNeedsCompaction = false
          // The previous reminder may have been replaced by the checkpoint.
          continuationReminderNeeded = true
          continue
        }
        if (continuingAnswer && answerItemIds.length > 0) {
          if (pendingSteering.length === 0) {
            const completion = input.control.takeSteeringOrComplete()
            if (completion.type === "complete") return finish("truncated")
            pendingSteering.push(...completion.inputs)
          }
          continuationNeedsCompaction = false
          continuingAnswer = false
        } else {
          throw new Error(
            "Context limit reached with no history available to compact.",
          )
        }
      }
      if (
        continuingAnswer &&
        pendingSteering.length === 0 &&
        admission.shouldCompact &&
        compactedAtModelCall === modelCalls
      ) {
        const completion = input.control.takeSteeringOrComplete()
        if (completion.type === "steering") {
          pendingSteering.push(...completion.inputs)
          continuingAnswer = false
          continue
        }
        return finish("truncated")
      }
      if (modelCalls === 0 && !input.input.manualCompact) {
        if (!(await admitInitialInput())) return
      }
      const acceptedSteering = await recordSteering(
        input,
        pendingSteering.splice(0),
      )
      pendingContextInputs.push(...acceptedSteering)
      if (acceptedSteering.length > 0) {
        repeatedTools.reset()
        answerItemIds.length = 0
        continuingAnswer = false
        continuationReminderNeeded = true
        continuationNeedsCompaction = false
      }
      await checkRepeatedTools()
      if (continuingAnswer && continuationReminderNeeded) {
        await input.session.recordConversationItems(input.execution, [
          envelope(input.input.submissionId, {
            role: "developer",
            content: [{ type: "text", text: LENGTH_CONTINUE_REMINDER }],
          }),
        ])
        continuationReminderNeeded = false
      }
      for (const submitted of pendingContextInputs.splice(0)) {
        const messages =
          (await preparedContext.prepareInput?.(
            submitted,
            input.session.executionSnapshot(input.execution).context.history,
            (message) => input.session.emitWarning(input.execution, message),
          )) ?? []
        if (messages.length > 0)
          await input.session.recordConversationItems(
            input.execution,
            messages.map((message) =>
              envelope(submitted.submissionId, message),
            ),
          )
      }
      const worldDiff = diffWorldState(
        beforeStep.context.worldStateBaseline,
        worldState,
      )
      if (worldDiff !== undefined) {
        await input.session.recordWorldStateUpdate(
          input.execution,
          worldDiff.fragments.map((fragment) =>
            envelope(input.input.submissionId, {
              role: fragment.role,
              content: [{ type: "text", text: fragment.text }],
              context: {
                type: "world_state",
                sectionId: fragment.id,
                revision: fragment.revision,
              },
            }),
          ),
          {
            full: worldDiff.full,
            state: worldDiff.state,
            snapshot: worldDiff.snapshot,
          },
        )
      }

      const stablePrefix = input.session.executionSnapshot(input.execution)
        .context.history
      const messages = completeToolCallHistory(
        stablePrefix.map(historyMessageForRequest),
        toolPlan.exposes,
      )
      let visibleFileObservations =
        createVisibleFileObservationsFromMessages(messages)
      let requestHistoryAnchorItemId = input.session
        .executionSnapshot(input.execution)
        .context.history.at(-1)?.id
      const rawRequest: ModelRequest = {
        waitForConnection:
          input.options.waitForConnection === true &&
          (inputSource(input.input) === "human" ||
            input.input.purpose === "continuation"),
        assets: {
          read: (source, signal) =>
            readAssetSource(source, input.options.rolloutAssets, signal),
          ...(input.options.assetUrl === undefined
            ? {}
            : { url: input.options.assetUrl }),
        },
        streamOutputItems: true,
        async rebuildMessagesAfterOutput() {
          // Codex rebuilds retry input from history after draining in-flight
          // tools. Replaying the original prompt would hide completed effects.
          const outcomes = await Promise.all(pendingTools)
          for (const outcome of outcomes) {
            if (outcome.status === "rejected") throw outcome.reason
          }
          resultBatch = new ToolResultBatch()
          await checkRepeatedTools()
          throwIfAborted(input.signal)
          const currentHistory = input.session.executionSnapshot(
            input.execution,
          ).context.history
          requestHistoryAnchorItemId = currentHistory.at(-1)?.id
          const history = completeToolCallHistory(
            currentHistory.map(historyMessageForRequest),
            toolPlan.exposes,
          )
          // The retry can now act on newly visible reads. Reads completed
          // during the previous attempt did not authorize that attempt's tools.
          visibleFileObservations =
            createVisibleFileObservationsFromMessages(history)
          return prepareModelMedia(history, mediaOptions)
        },
        target: step.target,
        cacheKey: configuration.promptCacheKey,
        system: [
          configuration.baseInstructions,
          ...(input.options.additionalInstructions === undefined
            ? []
            : [input.options.additionalInstructions]),
        ],
        messages: isDeepStrictEqual(messages, preflightSource)
          ? preparedMessages
          : await prepareModelMedia(messages, mediaOptions),
        tools: toolPlan.modelDefinitions,
        toolWireProtocol: step.toolWireProtocol,
        ...(configuration.maxOutputTokens === undefined
          ? {}
          : { maxOutputTokens: configuration.maxOutputTokens }),
        signal: input.signal,
      }
      const plan = prepareModelRequestPlan(rawRequest, {
        model: step.modelInfo,
        imageTokenEstimator: step.imageTokenEstimator,
        wireApi: wireApi ?? "unknown",
        ...(modelSession?.toolCapabilities === undefined
          ? {}
          : { toolCapabilities: modelSession.toolCapabilities }),
        ...(configuration.modelCapacity?.inputContextLimitTokens === undefined
          ? {}
          : {
              inputLimitTokens:
                configuration.modelCapacity.inputContextLimitTokens,
            }),
      })
      const request = plan.request
      // PDF projection already provides a page-selection notice for a new
      // batch. Relieve pressure from older media first, if there is any.
      if (sharedPdfLimit && (await checkpointMedia(stablePrefix, true)))
        continue
      if (modelCalls === 0) {
        await input.session.recordModelContext(input.execution, {
          provider: step.target.provider,
          model: step.target.model,
          ...(step.modelInfo.compactionHash === undefined
            ? {}
            : { compactionHash: step.modelInfo.compactionHash }),
        })
      }
      let responseItemId = `message_${globalThis.crypto.randomUUID()}`
      const estimatedInputTokens = plan.budget.estimatedInputTokens
      // Recovery must also fit newly injected instructions and tool schemas.
      // Fresh user requests retain provider admission; a continuation must not
      // repeatedly spend its budget on a request we already know cannot fit.
      if (continuingAnswer && plan.inputBudgetExceeded) {
        if (compactedAtModelCall !== modelCalls) {
          continuationNeedsCompaction = true
          continue
        }
        const completion = input.control.takeSteeringOrComplete()
        if (completion.type === "steering") {
          pendingSteering.push(...completion.inputs)
          continuingAnswer = false
          continue
        }
        return finish("truncated")
      }
      let sampledContext:
        | Readonly<{
            activeContextTokens: number
            inputTokens: number
            estimatedPrefill: boolean
          }>
        | undefined
      const modelStartedAt = Date.now()
      latency.firstRequestMs ??= elapsed()
      input.session.recordRequestStartedAt(input.execution, modelStartedAt)
      let firstTokenAt: number | undefined
      const executionStep = step
      const callIndex = modelCalls + 1
      const attempt = createModelAttemptTracker(
        (attempt) => input.session.recordModelAttempt(input.execution, attempt),
        executionStep.target,
        wireApi,
      )
      let scheduled = Promise.resolve()
      let drained = Promise.resolve()
      const dispatchedCallIds = new Set<string>()
      const startCalls = (calls: readonly ModelToolCallBlock[]) => {
        if (calls.length === 0) return
        const modelCallId = attempt.origin.callId
        for (const call of calls) {
          if (dispatchedCallIds.has(call.id))
            throw new Error("Model repeated an executed tool call id.")
          dispatchedCallIds.add(call.id)
        }
        let resolveScheduled!: () => void
        const ready = {
          promise: new Promise<void>((resolve) => {
            resolveScheduled = resolve
          }),
          resolve: () => resolveScheduled(),
        }
        const previousSchedule = scheduled
        const previousResults = drained
        scheduled = ready.promise
        pendingToolBatches += 1
        const work = previousSchedule
          .then(async () => {
            const onScheduled = () => ready.resolve()
            const toolsStartedAt = Date.now()
            const historyOutputBudget = toolHistoryOutputBudget(
              executionStep.configuration,
            )
            const results = executeToolCalls({
              historyOutputBudget,
              calls,
              startSignal: samplingAbort.signal,
              onScheduled,
              threadId: metadata.id,
              rolloutId: metadata.rolloutId,
              turnId: input.input.submissionId,
              workspaceRoot,
              signal: input.signal,
              documentReading: executionStep.documentReading,
              toolPlan,
              permissionGate: input.permissionGate,
              recordToolStarted: async (item) => {
                latency.firstToolMs ??= elapsed()
                await input.session.recordToolStarted(input.execution, {
                  ...item,
                  modelCallId,
                })
              },
              publishToolOutput: (itemId, delta) =>
                input.session.emitToolOutput(input.execution, itemId, delta),
              recordNestedToolResult: (completion) =>
                input.session.recordNestedToolResult(input.execution, {
                  ...completion,
                  modelCallId,
                }),
              publishPermissionEvent: (event) =>
                input.session.emitPermissionEvent(input.execution, event),
              permissionTimeoutMs: input.runtimeTiming.permissionWaitTimeoutMs,
              approvalPolicy: configuration.approvalPolicy,
              rolloutAssets: input.options.rolloutAssets,
              visibleFileObservations,
              toolExecutionGate: input.toolExecutionGate,
              reportOperationalFailure: (cause) =>
                reportOperationalFailure(input.options.onOperationalFailure, {
                  operation: "execute-tool",
                  cause,
                }),
              ...(input.options.hookRunner === undefined
                ? {}
                : { hookRunner: input.options.hookRunner }),
              ...(input.options.agentControl === undefined
                ? {}
                : {
                    agentControl: input.options.agentControl.bind(
                      metadata.id,
                      executionStep.target,
                      async () => {
                        const agents =
                          input.options.readAgentConfiguration === undefined
                            ? preparedContext.agents
                            : await input.options.readAgentConfiguration()
                        return agents?.exposeModelOverrides === true
                          ? readModelCatalog(executionStep.target)
                          : undefined
                      },
                    ),
                  }),
              ...(input.options.threadCollaboration === undefined
                ? {}
                : {
                    threadCollaboration:
                      input.options.threadCollaboration.bind(
                        metadata.id,
                        input.input.submissionId,
                      ),
                  }),
            })
            toolCalls += calls.length
            for await (const { call, item, result } of results) {
              await previousResults
              const projectionContext = {
                workspaceRoot,
                rolloutId: metadata.rolloutId,
                toolCallId: call.id,
                ...(input.options.rolloutAssets
                  ? { rolloutAssets: input.options.rolloutAssets }
                  : {}),
              }
              const original = envelope(input.input.submissionId, {
                role: "tool",
                toolCallId: call.id,
                content: [],
                ...(!result.ok ? { isError: true } : {}),
                ...(call.toolKind === "tool_search"
                  ? {
                      toolSearch: {
                        tools: result.ok
                          ? (
                              result.output as {
                                tools: readonly ModelToolDefinition[]
                              }
                            ).tools
                          : [],
                      },
                    }
                  : {}),
              })
              const desktopFailureCodes = retainDesktopFailureCodes(
                result.desktopFailureCodes ?? [],
              )
              const project = async (budget: typeof historyOutputBudget) => {
                const {
                  toolContentTruncated,
                  retainedReadText,
                  recoveryControls,
                  recoveryFiles,
                  toolContentBlockCount,
                  content,
                } = await finalizeToolOutput(
                  result,
                  budget,
                  projectionContext,
                  "result.txt",
                  item.name,
                )
                const grants = toolFileObservations(result)
                const fileObservations = toolContentTruncated
                  ? clippedFileObservations(grants, retainedReadText === true)
                  : grants
                return {
                  // A complete recovery address has no smaller representation.
                  // Keep later arrivals from rewriting the same disk artifact.
                  indivisible:
                    Boolean(recoveryControls?.length) &&
                    content.every(
                      (part) =>
                        part.type !== "text" ||
                        recoveryControls?.includes(part.text),
                    ),
                  envelope: {
                    ...original,
                    ...(recoveryFiles?.length
                      ? { checkpointResources: recoveryFiles }
                      : {}),
                    ...(desktopFailureCodes.length
                      ? { desktopFailureCodes }
                      : {}),
                    item: {
                      ...original.item,
                      role: "tool" as const,
                      toolCallId: call.id,
                      content,
                      ...(fileObservations.length ? { fileObservations } : {}),
                    },
                    ...(toolContentBlockCount === undefined
                      ? {}
                      : { toolContentBlockCount }),
                  },
                }
              }
              const resultItem = await resultBatch.record(
                await project(historyOutputBudget),
                project,
                historyOutputBudget,
                async (current, previous) =>
                  input.session.recordToolResult(
                    input.execution,
                    current,
                    await completeToolItem(
                      toolPlan,
                      { ...item, modelCallId },
                      current.id,
                      result,
                      { content: current.item.content },
                      {
                        historyOutputBudget,
                        rolloutAssets: input.options.rolloutAssets,
                        rolloutId: metadata.rolloutId,
                      },
                    ),
                    previous,
                  ),
              )
              repeatedTools.observe(
                item.name,
                item.input,
                toolPlan.get(item.name)?.effect,
                result,
                resultItem.item,
              )
            }
            toolDurationMs += Date.now() - toolsStartedAt
          })
          .finally(() => {
            pendingToolBatches -= 1
            ready.resolve()
          })
        const outcome = work.then(
          () => ({ status: "fulfilled" as const, value: undefined }),
          (reason: unknown) => ({ status: "rejected" as const, reason }),
        )
        pendingTools.push(outcome)
        drained = outcome.then(() => {})
      }
      const committedContent: ModelContentBlock[] = []
      const committedNative: ModelNativeItem[] = []
      const committedCallIds = new Set<string>()
      const reasoningTimes = new Map<
        string,
        { startedAt: string; monotonicStart: number }
      >()
      if (!continuingAnswer) answerItemIds.length = 0
      let answerStartIndex = answerItemIds.length
      let explicitAnswer = false
      const recordOutput = async (
        content: readonly ModelContentBlock[],
        itemId: string,
        providerRequestId?: string,
        native?: readonly ModelNativeItem[],
      ) => {
        if (
          content.some(
            (block) =>
              block.type === "tool_call" ||
              block.type === "image_output" ||
              (block.type === "text" && block.text.trim().length > 0),
          )
        )
          latency.firstUsefulOutputMs ??= elapsed()
        const portable = content.some((block) => block.type === "image_output")
          ? await Promise.all(
              content.map(async (block, index): Promise<ModelContentBlock> => {
                if (
                  block.type !== "image_output" ||
                  block.image.data === undefined
                )
                  return block
                const assets = input.options.rolloutAssets
                if (assets === undefined)
                  throw new Error(
                    "Provider image output requires rollout asset storage.",
                  )
                const bytes = Buffer.from(block.image.data, "base64")
                const { reference } = await assets.saveToolFile(
                  input.session.executionSnapshot(input.execution).metadata
                    .rolloutId,
                  itemId,
                  `generated-image-${index + 1}.${block.image.mediaType.split("/")[1]}`,
                  bytes,
                )
                return {
                  type: "image_output",
                  image: {
                    type: "image",
                    mediaType: block.image.mediaType,
                    file: reference,
                    sizeBytes: bytes.length,
                  },
                }
              }),
            )
          : content
        const item = envelope(
          input.input.submissionId,
          {
            role: "assistant",
            content: portable,
            response: attempt.origin,
            ...(native === undefined ? {} : { native }),
          },
          {
            provider: executionStep.target.provider,
            model: executionStep.target.model,
            callIndex,
            ...(providerRequestId === undefined
              ? {}
              : { requestId: providerRequestId }),
          },
          itemId,
        )
        await input.session.recordConversationItems(input.execution, [item])
        await input.session.recordItemCompletions(
          input.execution,
          completedResponseItems(item, responseItemId, reasoningTimes),
        )
        if (content.some((block) => block.type === "tool_call")) {
          answerItemIds.length = 0
          answerStartIndex = 0
          continuationReminderNeeded = true
        } else {
          const text = content
            .filter((block) => block.type === "text")
            .filter((block) => block.text.length > 0)
          const hasFinal = text.some(
            (block) => block.purpose === "final_answer",
          )
          if (hasFinal && !explicitAnswer) {
            answerItemIds.length = answerStartIndex
            explicitAnswer = true
          }
          if (answerTextParts(text).length > 0 && (!explicitAnswer || hasFinal))
            answerItemIds.push(item.id)
        }
      }
      // Steering cancels this sampling attempt, not the Turn or tool effects.
      // Completed streamed calls retain matching tool results before resampling.
      stopObservingSteering = input.session.observeSteering(
        input.execution,
        () => samplingAbort.abort(),
      )
      const samplingSignal = AbortSignal.any([
        input.signal,
        samplingAbort.signal,
      ])
      throwIfAborted(samplingSignal)
      modelCalls += 1
      if (modelCalls === 1) firstRequestAfterLoad = input.beginSampling()
      pendingRequest = { ...compactionRun, history: stablePrefix }
      const response = await consumeModelStream({
        request: { ...request, signal: samplingSignal },
        discardOutput: (itemIds) => {
          for (const itemId of itemIds) reasoningTimes.delete(itemId)
          // Steering replaces provisional output in the same Turn. Explicit
          // interruption retains its partial prefix for the stopped transcript.
          if (!input.signal.aborted)
            input.session.discardModelOutput(input.execution, itemIds)
        },
        stream,
        attempt,
        async onOutputItem(content, itemId, native) {
          pendingRequest = undefined
          throwIfAborted(samplingSignal)
          for (const block of content) {
            if (block.type !== "tool_call") continue
            if (committedCallIds.has(block.id))
              throw new Error("Model repeated a committed tool call id.")
            committedCallIds.add(block.id)
          }
          await recordOutput(content, itemId, undefined, native)
          committedContent.push(...content)
          committedNative.push(...(native ?? []))
          startCalls(
            content.filter(
              (block): block is ModelToolCallBlock =>
                block.type === "tool_call",
            ),
          )
        },
        get itemId() {
          return responseItemId
        },
        emitHostedTool: (item) => {
          pendingRequest = undefined
          input.session.emitItemStarted(input.execution, item)
        },
        emitModelStream: (event) => {
          if (event.kind === "assistant" && event.delta.trim().length > 0)
            latency.firstUsefulOutputMs ??= elapsed()
          if (event.kind === "reasoning" && !reasoningTimes.has(event.itemId))
            reasoningTimes.set(event.itemId, {
              startedAt: new Date().toISOString(),
              monotonicStart: performance.now(),
            })
          input.session.emitModelStream(input.execution, event)
        },
        emitWarning: (message, diagnostic) =>
          input.session.emitWarning(input.execution, message, diagnostic),
        onOperationalFailure: input.options.onOperationalFailure,
        onRetry(committed) {
          if (committed) pendingRequest = undefined
          reasoningTimes.clear()
          input.session.invalidateRequestStartedAt(input.execution)
          if (committed) {
            // A transport retry starts another attempt, not a Length answer
            // fragment. Earlier Length continuations still belong to the answer.
            answerItemIds.length = Math.min(
              answerItemIds.length,
              answerStartIndex,
            )
            committedContent.length = 0
            committedNative.length = 0
            sampledContext = undefined
            explicitAnswer = false
            responseItemId = `message_${globalThis.crypto.randomUUID()}`
          }
        },
        onFirstToken: () => {
          pendingRequest = undefined
          firstTokenAt ??= Date.now()
        },
        async onUsage(usage) {
          if (usage.outputTokens) pendingRequest = undefined
          usages.push(usage)
          const aggregate = aggregateTokenUsage(usages)
          if (aggregate !== undefined)
            await input.session.checkpointUsage(input.execution, aggregate)
          if (
            modelCalls === firstRequestIndex &&
            usage.inputTokens !== undefined
          ) {
            firstRequestUsage ??= {
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens ?? 0,
              ...(usage.cacheReadInputTokens === undefined
                ? {}
                : { cacheReadInputTokens: usage.cacheReadInputTokens }),
              ...(usage.cacheWriteInputTokens === undefined
                ? {}
                : { cacheWriteInputTokens: usage.cacheWriteInputTokens }),
            }
          }
          const contextTokens =
            usage.activeContextTokens ??
            (usage.inputTokens === undefined
              ? undefined
              : usage.inputTokens + (usage.outputTokens ?? 0))
          if (contextTokens !== undefined) {
            sampledContext = {
              activeContextTokens: contextTokens,
              inputTokens: usage.inputTokens ?? estimatedInputTokens,
              estimatedPrefill: usage.inputTokens === undefined,
            }
          }
          budget?.recordUsage(usage)
        },
        setStreamCleanup: input.setStreamCleanup,
      }).finally(() => {
        modelDurationMs += Date.now() - modelStartedAt
        if (firstTokenAt !== undefined) {
          timeToFirstTokenTotalMs += firstTokenAt - modelStartedAt
          timeToFirstTokenSamples += 1
        }
      })
      sampledThrough = requestHistoryAnchorItemId
      pendingRequest = undefined
      throwIfAborted(samplingSignal)

      const calls = response.content.filter(
        (block): block is ModelToolCallBlock => block.type === "tool_call",
      )
      if (new Set(calls.map((call) => call.id)).size !== calls.length) {
        throw new Error("Model repeated a tool call id.")
      }
      if (
        response.stopReason === ModelStopReason.ToolUse &&
        calls.length === 0
      ) {
        throw new Error(
          "tool_use stop reason requires at least one complete tool call.",
        )
      }
      if (
        response.stopReason !== ModelStopReason.ToolUse &&
        response.stopReason !== ModelStopReason.Length &&
        calls.length > 0
      ) {
        throw new Error("Non-tool_use responses must not include tool calls.")
      }
      if (
        response.stopReason !== ModelStopReason.EndTurn &&
        response.stopReason !== ModelStopReason.ToolUse &&
        response.stopReason !== ModelStopReason.Length &&
        response.stopReason !== ModelStopReason.ContentFilter &&
        response.stopReason !== ModelStopReason.PauseTurn
      ) {
        throw new Error("Model response has an unsupported stop reason.")
      }
      // Terminal output includes completed items; never record or execute them twice.
      if (
        !isDeepStrictEqual(
          response.content.slice(0, committedContent.length),
          committedContent,
        )
      ) {
        throw new Error("Terminal model output disagrees with committed items.")
      }
      const remaining = response.content.slice(committedContent.length)
      const remainingNative = response.native?.slice(committedNative.length)
      if (
        !isDeepStrictEqual(
          response.native?.slice(0, committedNative.length) ?? [],
          committedNative,
        )
      )
        throw new Error(
          "Terminal native output disagrees with committed items.",
        )
      if (remaining.length > 0 || (remainingNative?.length ?? 0) > 0)
        await recordOutput(
          remaining,
          responseItemId,
          response.providerRequestId,
          remainingNative,
        )
      // GUI shows the model's full usage sample. Streaming tools can interleave
      // unseen results in history: budget calibration instead anchors input
      // tokens at the exact request prefix, then estimates the appended tail.
      if (sampledContext !== undefined) {
        const streamedTools = committedContent.some(
          (block) => block.type === "tool_call",
        )
        const historyAnchorItemId = streamedTools
          ? requestHistoryAnchorItemId
          : input.session
              .executionSnapshot(input.execution)
              .context.history.at(-1)?.id
        if (historyAnchorItemId !== undefined) {
          await input.session.recordContextTokens(input.execution, {
            ...sampledContext,
            ...(streamedTools
              ? { historyAnchorTokens: sampledContext.inputTokens }
              : {}),
            historyAnchorItemId,
            provider: step.target.provider,
            model: step.target.model,
            ...(step.configuration.modelCapacity
              ?.effectiveContextWindowTokens === undefined
              ? {}
              : {
                  capacityTokens:
                    step.configuration.modelCapacity
                      .effectiveContextWindowTokens,
                }),
          })
        }
      }
      if (
        response.incompleteToolCalls &&
        response.stopReason !== ModelStopReason.ContentFilter
      ) {
        // Complete streamed calls may already have run. Preserve their results,
        // but never start any additional calls from an incomplete terminal batch.
        throw new Error("Model response contained an incomplete tool call.")
      }
      const lengthStopped = response.stopReason === ModelStopReason.Length
      // On a new conversation the first tool exchange is the only work we
      // could summarize. Use the model's measurement before tool results,
      // independent of whether a streamed tool finished before the response.
      if (
        calls.length > 0 &&
        !lengthStopped &&
        !compactionStrategy &&
        configuration.modelCapacity?.inputContextLimitTokens !== undefined &&
        sampledContext &&
        sampledContext.activeContextTokens <
          (configuration.autoCompact.limitTokens ?? 0) &&
        !stablePrefix.some(
          ({ item }) => item.role === "assistant" || item.role === "compaction",
        )
      )
        preserveBatchAtModelCall = modelCalls
      lengthToolStreak =
        lengthStopped && calls.length > 0 ? lengthToolStreak + 1 : 0
      startCalls(
        remaining.filter(
          (block): block is ModelToolCallBlock => block.type === "tool_call",
        ),
      )
      // Predict one more step of similar growth. A prediction never admits a
      // checkpoint. Only the next real preflight can do that.
      const afterResponse = input.session.executionSnapshot(
        input.execution,
      ).context
      const pressure = assessModelRequest({
        history: afterResponse.history,
        messages: [
          ...rawRequest.messages,
          ...afterResponse.history
            .slice(stablePrefix.length)
            .map(historyMessageForRequest),
        ],
        activeContextTokens:
          afterResponse.contextTokenHistoryAnchorTokens ??
          afterResponse.activeContextTokens,
        autoCompactPrefillTokens: afterResponse.autoCompactPrefillTokens,
        historyAnchorItemId: afterResponse.contextTokenHistoryAnchorItemId,
        baselineProvider: afterResponse.contextTokenProvider,
        baselineModel: afterResponse.contextTokenModel,
        step,
      })
      // Include the previous tool batch. Preflight alone already counted
      // these images, so subtracting it would predict only model output.
      const previousTokens =
        beforeStep.context.contextTokenProvider === step.target.provider &&
        beforeStep.context.contextTokenModel === step.target.model
          ? beforeStep.context.contextTokenHistoryAnchorTokens
          : undefined
      const growth = Math.max(
        0,
        pressure.activeTokens - (previousTokens ?? admission.activeTokens),
      )
      if (
        calls.length > 0 &&
        pendingToolBatches > 0 &&
        !preparedThisCycle &&
        background.current === undefined &&
        compactionStrategy === undefined &&
        input.options.hookRunner === undefined &&
        !lengthStopped &&
        (pressure.shouldCompact ||
          (!budget?.limited && pressure.remainingTokens <= growth)) &&
        canCompactPrefix(stablePrefix)
      ) {
        const prefix = stablePrefix
        preparedThisCycle = true
        background.current = new CompactionPreparation(
          compactionEpoch,
          prefix,
          async (preparation) => {
            const signal = AbortSignal.any([
              input.signal,
              preparation.controller.signal,
            ])
            let firstTokenAt: number | undefined
            let requestStartedAt: number | undefined
            let channel: ModelClientSession | undefined
            let closing: Promise<void> | undefined
            let closeStream: (() => Promise<void>) | undefined
            const closeChannel = () =>
              (closing ??= settleTaskResources(() =>
                channel === modelSession ? undefined : channel?.close(),
              ))
            const interrupt = () => {
              // Some providers release pending reads only when the transport
              // closes. Both cleanup promises are joined by their owners below.
              void Promise.allSettled([closeStream?.(), closeChannel()])
            }
            const stop = input.session.observeSteering(input.execution, () =>
              preparation.controller.abort(),
            )
            try {
              throwIfAborted(signal)
              // Never share the foreground iterator, socket or retry state.
              channel = input.options.modelClient?.startTurn(
                executionStep.target.provider,
                resolveModelRequestPolicy(
                  input.context.configuration.modelTransport,
                  executionStep.target.provider,
                ),
              )
              if (
                channel &&
                (channel === modelSession ||
                  channel.continuationScope !==
                    modelSession?.continuationScope ||
                  channel.wireApi !== wireApi ||
                  channel.serviceId !== modelSession?.serviceId ||
                  channel.compactionStrategy !== undefined)
              )
                return
              signal.addEventListener("abort", interrupt, { once: true })
              requestStartedAt = Date.now()
              const result = await consumeModelStream({
                toolPolicy: executionStep.modelInfo.toolPolicy,
                request: buildCompactionRequest({
                  assets: {
                    read: (source, signal) =>
                      readAssetSource(
                        source,
                        input.options.rolloutAssets,
                        signal,
                      ),
                    ...(input.options.assetUrl === undefined
                      ? {}
                      : { url: input.options.assetUrl }),
                  },
                  source: [{ messages: rawRequest.messages }],
                  target: executionStep.target,
                  baseInstructions: configuration.baseInstructions,
                  cacheKey: configuration.promptCacheKey,
                  ...(configuration.maxOutputTokens === undefined
                    ? {}
                    : { maxOutputTokens: configuration.maxOutputTokens }),
                  signal,
                }),
                stream: channel?.stream ?? stream,
                recordModelAttempt: (attempt) =>
                  input.session.recordModelAttempt(input.execution, attempt),
                ...(wireApi === undefined ? {} : { wireApi }),
                emitWarning: (message, diagnostic) =>
                  input.session.emitWarning(
                    input.execution,
                    message,
                    diagnostic,
                  ),
                onOperationalFailure: input.options.onOperationalFailure,
                onFirstToken() {
                  firstTokenAt ??= Date.now()
                },
                async onUsage(usage) {
                  preparation.usage.push(usage)
                  usages.push(usage)
                  const aggregate = aggregateTokenUsage(usages)
                  if (aggregate !== undefined)
                    await input.session.checkpointUsage(
                      input.execution,
                      aggregate,
                    )
                  budget?.recordUsage(usage)
                },
                setStreamCleanup(close) {
                  closeStream = close
                },
              })
              if (
                result.stopReason !== ModelStopReason.EndTurn ||
                result.incompleteToolCalls ||
                result.content.some(
                  (block) =>
                    block.type !== "text" && block.type !== "reasoning",
                )
              )
                return
              const text = result.content
                .flatMap((block) => (block.type === "text" ? [block.text] : []))
                .join("")
                .trim()
              if (text.length === 0 || signal.aborted) return
              const { summary, resources } = withCheckpointResources(
                text,
                prefix,
                input.options.rolloutAssets,
                metadata.rolloutId,
                toolHistoryOutputBudget(configuration).maxBytes,
              )
              const checkpoint = createCompactionReplacementHistory({
                summary,
              })[0]
              if (checkpoint === undefined) return
              return createBackgroundCompaction({
                prefix,
                epoch: compactionEpoch,
                summary,
                checkpoint: {
                  ...envelope(input.input.submissionId, checkpoint),
                  ...(resources ? { checkpointResources: resources } : {}),
                },
              })
            } catch (error) {
              if (error instanceof TaskCleanupError) throw error
              if (!signal.aborted && !isAbortError(error)) {
                if (
                  error instanceof ModelFailureError ||
                  error instanceof ModelNotConfiguredError ||
                  isContextOverflowError(error)
                ) {
                  // Operational provider failures leave the source untouched;
                  // ordinary foreground compaction can retry at the checkpoint.
                  reportOperationalFailure(input.options.onOperationalFailure, {
                    operation: "compact",
                    cause: error,
                  })
                } else {
                  // Persistence and invariant failures must not be hidden by the
                  // optimization. Capture immediately to avoid an unhandled
                  // rejection while tools drain, then fail at the safe boundary.
                  throw error
                }
              }
            } finally {
              stop()
              signal.removeEventListener("abort", interrupt)
              if (requestStartedAt !== undefined)
                onCompactionModelTiming(
                  Date.now() - requestStartedAt,
                  firstTokenAt === undefined
                    ? undefined
                    : firstTokenAt - requestStartedAt,
                )
              await closeChannel()
            }
          },
        )
      }
      if (
        calls.length > 0 &&
        pendingToolBatches > 0 &&
        background.current === undefined &&
        !warmupStarted &&
        modelSession?.warmup !== undefined
      ) {
        warmupStarted = true
        warmupModelCalls += 1
        const startedAt = Date.now()
        warmupStartedAt = startedAt
        warmupController = new AbortController()
        // Warm only a known, complete prefix while tools drain. The provider
        // requires the next request to extend this exact prompt and tool set;
        // compaction, changed settings or an unfinished warmup use full HTTP.
        warmupWork = consumeModelWarmup({
          stream: modelSession.warmup,
          request: {
            ...request,
            signal: AbortSignal.any([input.signal, warmupController.signal]),
          },
          async onUsage(usage) {
            usages.push(usage)
            const aggregate = aggregateTokenUsage(usages)
            if (aggregate !== undefined)
              await input.session.checkpointUsage(input.execution, aggregate)
            budget?.recordUsage(usage)
          },
        })
          .finally(() => {
            warmupEndedAt = Date.now()
            const duration = Math.max(0, warmupEndedAt - startedAt)
            modelDurationMs += duration
            latency.warmupMs = (latency.warmupMs ?? 0) + duration
          })
          .then(
            () => ({ status: "fulfilled" as const, value: undefined }),
            (reason: unknown) => ({ status: "rejected" as const, reason }),
          )
      }
      const outcomes = await Promise.all(pendingTools)
      for (const outcome of outcomes) {
        if (outcome.status === "rejected") throw outcome.reason
      }
      const toolsDrainedAt = Date.now()
      if (background.current && pressure.shouldCompact)
        background.current.toolsDrainedAt ??= toolsDrainedAt
      // A speculative preparation must never delay the next request. Abort
      // pending I/O immediately; completed warmups retain their cached prefix.
      warmupController?.abort()
      const warmed = await warmupWork
      if (warmed?.status === "rejected") throw warmed.reason
      if (warmupStartedAt !== undefined && warmupEndedAt !== undefined)
        latency.warmupOverlapMs =
          (latency.warmupOverlapMs ?? 0) +
          Math.max(0, Math.min(toolsDrainedAt, warmupEndedAt) - warmupStartedAt)

      if (response.stopReason === ModelStopReason.PauseTurn) {
        if (response.native === undefined || response.native.length === 0)
          throw new Error(
            "A server tool pause requires native continuation history.",
          )
        serverToolPauses += 1
        if (serverToolPauses > MAX_SERVER_TOOL_PAUSES)
          throw new Error(
            "Server tools repeatedly paused without completing the answer.",
          )
        continue
      }
      serverToolPauses = 0
      if (calls.length > 0) {
        // Stop before another request can start early streamed tools. Both
        // streamed and terminal-only providers execute the same bounded streak.
        if (lengthToolStreak >= MAX_LENGTH_TOOL_STREAK) {
          throw new Error(
            "Model repeatedly hit its generation limit during tool calls.",
          )
        }
        answerItemIds.length = 0
        continuingAnswer = false
        continuationReminderNeeded = true
        continue
      }

      let reason: TurnCompletion["reason"]
      if (lengthStopped) {
        const hasText = response.content.some(
          (block) => block.type === "text" && block.text.trim().length > 0,
        )
        if (!hasText && (!continuingAnswer || answerItemIds.length === 0)) {
          throw new Error("Model response was truncated without usable text.")
        }
        if (hasText && lengthContinuations < MAX_LENGTH_CONTINUATIONS) {
          lengthContinuations += 1
          continuingAnswer = true
          continuationNeedsCompaction = response.lengthReason === "context"
          input.session.emitWarning(
            input.execution,
            `Model answer reached its generation limit; continuing (${lengthContinuations}/${MAX_LENGTH_CONTINUATIONS}).`,
            {
              code: "model_length_continuation",
              message: "Continuing a partial model answer.",
              details: {
                provider: step.target.provider,
                model: step.target.model,
                maxOutputTokens: request.maxOutputTokens ?? null,
                stopReason: response.rawStopReason ?? response.stopReason,
                lengthReason: response.lengthReason ?? "unknown",
                inputTokens: response.usage?.inputTokens ?? null,
                outputTokens: response.usage?.outputTokens ?? null,
                continuation: lengthContinuations,
              },
            },
          )
          continue
        }
        reason = "truncated"
      } else if (response.stopReason === ModelStopReason.ContentFilter) {
        reason = "refused"
      }
      continuingAnswer = false

      // Stop hooks may await or request another step. Keep admission open
      // until their decision and context writes are complete, then atomically
      // consume any steering that arrived during the hook or finish the Turn.
      pendingSteering.push(...input.control.takeSteering())
      if (pendingSteering.length > 0) continue
      if (reason === undefined) {
        const stopHook = await input.options.hookRunner?.run({
          event:
            input.options.sessionHookContext?.isSubagent === true
              ? HookEvent.SubagentStop
              : HookEvent.Stop,
          payload: {
            session_id: metadata.id,
            turn_id: input.input.submissionId,
          },
          cwd: workspaceRoot,
          signal: input.signal,
        })
        if (stopHook?.continue === false) {
          await recordHookContext(
            input.session,
            input.execution,
            input.input.submissionId,
            [
              ...(stopHook.additionalContext ?? []),
              stopHook.reason ?? "Stop hook requested another model step.",
            ],
          )
          answerItemIds.length = 0
          continuationReminderNeeded = true
          continue
        }
        await recordHookContext(
          input.session,
          input.execution,
          input.input.submissionId,
          stopHook?.additionalContext ?? [],
        )
      }
      const completion = input.control.takeSteeringOrComplete()
      if (completion.type === "steering") {
        pendingSteering.push(...completion.inputs)
        continue
      }
      return finish(reason)
    } catch (error) {
      if (
        pendingRequest &&
        !input.signal.aborted &&
        !samplingAbort.signal.aborted &&
        pendingTools.length === 0
      ) {
        if (isMediaBudgetFailure(error)) {
          if (await checkpointMedia(pendingRequest.history, false)) {
            // Request construction failed locally. The provider has not seen
            // a first request whose cache reads we could measure yet.
            if (modelCalls === firstRequestIndex) firstRequestIndex++
            continue
          }
        } else if (
          !continuingAnswer &&
          compactedAtModelCall !== modelCalls - 1 &&
          isRejectedContextInput(error)
        ) {
          const history = rejectedInputPrefix(
            pendingRequest.history,
            pendingRequest.turnId,
            sampledThrough,
            pendingRequest.strategy,
          )
          if (history) {
            await settlePreparation(true)
            throwIfAborted(input.signal)
            const startedAt = Date.now()
            const compacted = await compactLiveHistory({
              ...pendingRequest,
              history,
              baseHistoryLength: history.length,
              injectWorldState: true,
            })
            latency.compactionWaitMs =
              (latency.compactionWaitMs ?? 0) + Math.max(0, Date.now() - startedAt)
            if (compacted) {
              preparedThisCycle = false
              compactedAtModelCall = modelCalls
              continue
            }
          }
        }
      }
      if (
        samplingAbort.signal.aborted &&
        !input.signal.aborted &&
        isAbortError(error)
      ) {
        // Already-started side effects must settle once with their real result.
        const outcomes = await Promise.all(pendingTools)
        for (const outcome of outcomes) {
          if (outcome.status === "rejected") throw outcome.reason
        }
        continuingAnswer = false
        continuationNeedsCompaction = false
        continue
      }
      if (
        modelCalls === 0 &&
        !input.input.manualCompact &&
        !input.signal.aborted
      )
        await admitInitialInput()
      if (!input.signal.aborted && isContextOverflowError(error)) {
        const capacity =
          step?.configuration.modelCapacity?.effectiveContextWindowTokens
        if (capacity !== undefined && step !== undefined)
          await input.session.recordContextTokens(input.execution, {
            activeContextTokens: capacity,
            capacityTokens: capacity,
            historyAnchorItemId:
              input.session
                .executionSnapshot(input.execution)
                .context.history.at(-1)?.id ?? input.input.submissionId,
            provider: step.target.provider,
            model: step.target.model,
          })
      }
      throw error
    } finally {
      stopObservingSteering?.()
      warmupController?.abort()
      await warmupWork
      const stoppedTools = await Promise.all(pendingTools)
      await settleTaskResources(async () => {
        await step?.toolRouter.release()
        const failedStop = stoppedTools.find(
          (result) =>
            result.status === "rejected" &&
            result.reason instanceof TaskCleanupError,
        )
        if (failedStop?.status === "rejected") throw failedStop.reason
      })
    }
  }
}

async function recordSteering(
  input: Parameters<typeof executeTurn>[0],
  steering: readonly TurnInput[],
): Promise<readonly TurnInput[]> {
  const accepted: TurnInput[] = []
  if (steering.length === 0) return accepted
  const metadata = input.session.executionSnapshot(input.execution).metadata
  for (const item of steering) {
    const hook =
      item.goalId === undefined && item.provenance === undefined
        ? await input.options.hookRunner?.run({
            event: HookEvent.UserPromptSubmit,
            payload: {
              session_id: metadata.id,
              turn_id: input.input.submissionId,
              prompt: inputContentText(item.content),
            },
            cwd: requireValue(metadata.workingDirectory, "Working directory"),
            signal: input.signal,
          })
        : undefined
    if (hook?.continue !== false) {
      if (item.provenance !== undefined)
        await input.session.recordThreadMessageInput(input.execution, item)
      else
        await input.session.recordConversationItems(input.execution, [
          inputEnvelope(item, item.submissionId),
        ])
      accepted.push(item)
    }
    await recordHookContext(
      input.session,
      input.execution,
      input.input.submissionId,
      hook?.additionalContext ?? [],
    )
  }
  return accepted
}

function inputEnvelope(input: TurnInput, turnId: string): ResponseItemEnvelope {
  return {
    ...envelope(
      turnId,
      inputContentToModelMessage(input.content, input.goalId),
    ),
    ...turnInputSubmissionMetadata(input),
  }
}

function aggregateTokenUsage(
  usages: readonly ModelUsage[],
): TokenUsage | undefined {
  if (usages.length === 0) return undefined
  return usages.reduce<TokenUsage>(
    (total, usage) => ({
      inputTokens: total.inputTokens + (usage.inputTokens ?? 0),
      outputTokens: total.outputTokens + (usage.outputTokens ?? 0),
      ...(total.cacheReadInputTokens === undefined &&
      usage.cacheReadInputTokens === undefined
        ? {}
        : {
            cacheReadInputTokens:
              (total.cacheReadInputTokens ?? 0) +
              (usage.cacheReadInputTokens ?? 0),
          }),
      cacheWriteInputTokens:
        (total.cacheWriteInputTokens ?? 0) + (usage.cacheWriteInputTokens ?? 0),
      ...(usage.activeContextTokens === undefined
        ? total.activeContextTokens === undefined
          ? {}
          : { activeContextTokens: total.activeContextTokens }
        : { activeContextTokens: usage.activeContextTokens }),
    }),
    { inputTokens: 0, outputTokens: 0 },
  )
}

function previousModelId(
  history: readonly ResponseItemEnvelope[],
  context: TurnContextItem,
): string | undefined {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const item = history[index]
    if (item?.item.role !== "assistant") continue
    const provider = item.providerMetadata?.provider
    const model = item.providerMetadata?.model
    if (typeof provider === "string" && typeof model === "string") {
      return `${provider}/${model}`
    }
  }
  const provenance = context.configuration.baseInstructions.provenance
  return provenance.type === "model"
    ? `${provenance.provider}/${provenance.model}`
    : undefined
}

function baseModelId(context: TurnContextItem): string | undefined {
  const provenance = context.configuration.baseInstructions.provenance
  return provenance.type === "model"
    ? `${provenance.provider}/${provenance.model}`
    : undefined
}

function requireValue(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`${name} is required.`)
  return value
}
