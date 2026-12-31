import {
  frozenParentNotice,
  retainDesktopFailuresInCheckpoint,
} from "../core/context-manager.ts"
import type {
  ModelContextSettings,
  ResponseItemEnvelope,
} from "../core/rollout.ts"
import type { Session } from "../core/session.ts"
import {
  type ExecutionContext,
  settleTaskResources,
  TaskCleanupError,
} from "../core/session-task.ts"
import {
  type ContextCompactionCompletedItem,
  createCompactionId,
  isModelMessage,
  type KernelError,
  type SessionConfigurationSnapshot,
  type StartedExecutionItem,
} from "../kernel/index.ts"
import type { RolloutAssets } from "../core/rollout-assets.ts"
import { readAssetSource } from "./models/asset-media.ts"
import { canCompactPrefix } from "./background-compaction.ts"
import {
  isMediaBudgetFailure,
  mediaAsReferences,
  withCheckpointResources,
} from "./compaction-media.ts"
import {
  buildCompactionRequest,
  canRetryCompactionWithCurrentModel,
  isContextOverflowError,
  trimRemoteCompactionToolTail,
} from "./compaction.ts"
import { ModelNotConfiguredError } from "./models/configured-models-manager.ts"
import { isAbortError } from "./errors.ts"
import { HookEvent, type HookRunner } from "./extensions/hooks.ts"
import {
  type ModelMessage,
  type ModelRequest,
  type ModelResponse,
  ModelStopReason,
  type ModelWireApi,
  type StreamFn,
} from "./models/model.ts"
import {
  createCompactionReplacementHistory,
  retainCompactionUserMessages,
  retainRemoteCompactionMessages,
} from "./models/model-context.ts"
import { completeToolCallHistory, envelope } from "./models/model-history.ts"
import { prepareModelMedia } from "./models/model-media.ts"
import { matchesCompactionOwner } from "./models/model-native.ts"
import type {
  ModelClient,
  ModelClientSession,
} from "./models/model-provider.ts"
import { estimateHistoryTokens } from "./models/model-request-budget.ts"
import {
  estimateCheckpointTokens,
  stepMediaOptions,
} from "./model-request-preflight.ts"
import type { RolloutBudget } from "./rollout-budget.ts"
import {
  type ResolvedStepConfiguration,
  resolveModelRequestPolicy,
  SessionConfiguration,
  toolHistoryOutputBudget,
} from "./session-configuration.ts"
import type { ToolRegistry } from "./tools/registry.ts"
import { captureStepContext, type StepContext } from "./tools/spec-plan.ts"
import { waitForTurnReadiness } from "./turn-readiness.ts"
import { diffWorldState, type WorldState } from "./world-state.ts"

export async function compactModelHandoff(
  input: CompactionRunInput &
    Readonly<{
      client: ModelClient | undefined
      selectedSession: ModelClientSession | undefined
      configuration: SessionConfigurationSnapshot
      previousModel: ModelContextSettings | undefined
      checkPreviousModel: boolean
      activeTokens: number
      registry: ToolRegistry
    }>,
): Promise<boolean> {
  const target = {
    ...input.step.target,
    wireApi: input.wireApi,
    scope: input.scope,
  }
  const foreign = input.history
    .map(({ item }) => item)
    .find(
      (item) =>
        item.role === "compaction" &&
        item.mode === "opaque" &&
        !matchesCompactionOwner(item.owner, target),
    )
  const owner =
    foreign?.role === "compaction" && foreign.mode === "opaque"
      ? foreign.owner
      : undefined
  const previous = input.previousModel
  const source = owner ?? (input.checkPreviousModel ? previous : undefined)
  if (source === undefined) return false
  const baseHistoryLength = input.baseHistoryLength ?? input.history.length
  const fallback = () =>
    owner === undefined
      ? false
      : compactLiveHistory({
          ...input,
          baseHistoryLength,
          strategy: undefined,
          history: historyReadableBy(input.history, target),
        })
  const sameProvider = source.provider === target.provider
  if (!sameProvider && !input.client?.hasProvider(source.provider))
    return fallback()
  const sourceSession = sameProvider
    ? input.selectedSession
    : input.client?.startTurn(
        source.provider,
        resolveModelRequestPolicy(
          input.configuration.modelTransport,
          source.provider,
        ),
      )
  try {
    if (
      owner !== undefined &&
      !matchesCompactionOwner(owner, {
        ...source,
        wireApi: sourceSession?.wireApi,
        scope: sourceSession?.continuationScope,
      })
    )
      return await fallback()
    const sourceModels = sourceSession?.models
    await waitForTurnReadiness(
      Promise.resolve().then(() => sourceModels?.refresh()),
      input.signal,
    )
    const { modelContextWindowTokens: _windowOverride, ...sourceSnapshot } =
      input.configuration
    let configuration: ResolvedStepConfiguration
    try {
      configuration = SessionConfiguration.restore(
        {
          ...(sameProvider ? input.configuration : sourceSnapshot),
          defaultTarget: { provider: source.provider, model: source.model },
        },
        sourceModels,
      ).resolveStep(source, sourceModels)
    } catch (error) {
      if (!(error instanceof ModelNotConfiguredError)) throw error
      return await fallback()
    }
    const oldWindow = configuration.modelCapacity?.effectiveContextWindowTokens
    const newWindow =
      input.step.configuration.modelCapacity?.effectiveContextWindowTokens
    const limit = input.step.configuration.autoCompact
    const hashChanged =
      previous?.provider === target.provider &&
      previous.compactionHash !== undefined &&
      input.step.modelInfo.compactionHash !== undefined &&
      previous.compactionHash !== input.step.modelInfo.compactionHash
    const differentModel = !sameProvider || source.model !== target.model
    const downshift =
      differentModel &&
      oldWindow !== undefined &&
      newWindow !== undefined &&
      oldWindow > newWindow &&
      (input.activeTokens >= newWindow ||
        (limit.scope === "total" &&
          limit.limitTokens !== undefined &&
          input.activeTokens > limit.limitTokens))
    if (owner === undefined && !hashChanged && !downshift) return false
    const step = captureStepContext({
      registry: input.registry,
      configuration,
      ...(sourceSession?.wireApi === undefined
        ? {}
        : { wireApi: sourceSession.wireApi }),
      nativePdf: sourceSession?.nativePdf === true,
      ...(sourceSession?.serviceId === undefined
        ? {}
        : { serviceId: sourceSession.serviceId }),
      ...(sourceSession?.toolCapabilities === undefined
        ? {}
        : { toolCapabilities: sourceSession.toolCapabilities }),
    })
    try {
      const wireApi = sourceSession?.wireApi ?? input.wireApi
      const scope = sourceSession?.continuationScope
      return await compactLiveHistory({
        ...input,
        baseHistoryLength,
        step,
        stream: sourceSession?.stream ?? input.stream,
        wireApi,
        scope,
        history: historyReadableBy(input.history, {
          ...step.target,
          wireApi,
          scope,
        }),
        strategy:
          differentModel || owner !== undefined
            ? undefined
            : sourceSession?.compactionStrategy,
        ...(differentModel || owner !== undefined
          ? {
              fallback: {
                step: input.step,
                stream: input.stream,
                wireApi: input.wireApi,
                scope: input.scope,
                history: input.history,
              },
            }
          : {}),
      })
    } finally {
      await settleTaskResources(() => step.toolRouter.release())
    }
  } finally {
    if (sourceSession !== input.selectedSession)
      await settleTaskResources(() => sourceSession?.close())
  }
}

export type CompactionRunInput = Readonly<{
  trigger?: "manual" | "auto"
  wireApi: ModelWireApi | undefined
  scope: string | undefined
  strategy: ModelClientSession["compactionStrategy"]
  fallback?: Readonly<{
    step: StepContext
    stream: StreamFn
    wireApi: ModelWireApi | undefined
    scope: string | undefined
    history: readonly ResponseItemEnvelope[]
  }>
  injectWorldState?: boolean
  session: Session
  execution: ExecutionContext
  turnId: string
  step: StepContext
  worldState: WorldState
  history: readonly ResponseItemEnvelope[]
  baseHistoryLength?: number
  stream: StreamFn
  signal: AbortSignal
  rolloutAssets: RolloutAssets | undefined
  assetUrl: NonNullable<ModelRequest["assets"]>["url"]
  hookRunner: HookRunner | undefined
  rolloutBudget: RolloutBudget | undefined
  onHookContext: (context: readonly string[]) => Promise<void>
  sample: (
    request: ModelRequest,
    stream: StreamFn,
    wireApi: ModelWireApi | undefined,
    toolPolicy: ModelRequest["toolPolicy"],
  ) => Promise<ModelResponse>
}>

// Keep everything admitted since the last successful request intact, including
// steering and the latest tools. Prefer earlier Turns so even the active user's
// attachments stay outside the checkpoint. Never guess a native window boundary.
export function rejectedInputPrefix(
  history: readonly ResponseItemEnvelope[],
  priorItemIds: ReadonlySet<string>,
  sampledThrough: string | undefined,
  strategy: CompactionRunInput["strategy"],
) {
  const start = history.findIndex((entry) => !priorItemIds.has(entry.id))
  if (start > 0) {
    const previous = history.slice(0, start)
    if (
      previous.some(
        ({ item, frozenParent }) =>
          item.role === "assistant" || (!strategy && frozenParent),
      )
    )
      return previous
  }
  if (strategy || !sampledThrough) return
  const anchor = history.findIndex(({ id }) => id === sampledThrough)
  if (anchor < 0) return
  const sampled = history.slice(0, anchor + 1)
  if (canCompactPrefix(sampled, "foreground")) return sampled
}

// Keep the latest complete exchange verbatim when there is earlier work to
// summarize. Never split interleaved outputs from one sampling attempt.
function localCheckpointPrefix(input: CompactionRunInput) {
  const history = input.history
  if (
    input.strategy ||
    input.fallback ||
    input.baseHistoryLength !== undefined ||
    history.at(-1)?.item.role !== "tool"
  )
    return history
  let start = history.findLastIndex(({ item }) => item.role === "assistant")
  const last = history[start]?.item
  if (last?.role !== "assistant") return history
  if (last.response) {
    const attemptId = last.response.attemptId
    start = history.findIndex(
      ({ item }) =>
        item.role === "assistant" && item.response?.attemptId === attemptId,
    )
  }
  const tail = history.slice(start)
  const prefix = history.slice(0, start)
  if (!canCompactPrefix(tail) || !canCompactPrefix(prefix, "foreground"))
    return history
  const tokens = estimateHistoryTokens(
    tail.map(({ item }) => item),
    input.step.imageTokenEstimator,
  )
  // The soft trigger decides when to summarize, not how much room the model
  // has. Reserve at least half the input window for the checkpoint and
  // continuation, using the trigger as a fallback only for unknown windows.
  const limit =
    input.step.configuration.modelCapacity?.inputContextLimitTokens ??
    input.step.configuration.autoCompact.limitTokens ??
    Infinity
  return tokens < limit / 2 ? prefix : history
}

// A provider can interleave results and assistant items from the same attempt.
// Cut only between whole exchanges, even when a retry skips multiple groups.
function shorterSummarySource(source: readonly ModelMessage[], groups: number) {
  const attemptEnds = new Map<string, number>()
  const resultEnds = new Map<string, number>()
  for (const [index, item] of source.entries()) {
    if (item.role === "assistant" && item.response)
      attemptEnds.set(item.response.attemptId, index)
    if (item.role === "tool") resultEnds.set(item.toolCallId, index)
  }
  let through = 0
  let cut = 0
  for (const [index, item] of source.entries()) {
    if (index > through && item.role !== "tool") {
      cut = index
      if (--groups === 0) break
    }
    // Only the owning model can translate an opaque checkpoint.
    if (item.role === "compaction" && item.mode === "opaque") break
    if (item.role !== "assistant") continue
    if (item.response)
      through = Math.max(
        through,
        attemptEnds.get(item.response.attemptId) ?? index,
      )
    for (const block of item.content)
      if (block.type === "tool_call")
        through = Math.max(through, resultEnds.get(block.id) ?? index)
  }
  return cut > 0 ? source.slice(cut) : undefined
}

export async function compactLiveHistory(
  input: CompactionRunInput,
): Promise<boolean> {
  let compactionStep = input.step
  let compactionStream = input.stream
  let wireApi = input.wireApi
  let scope = input.scope
  let usedFallback = false
  let fallbackSourceError: unknown
  let groupsToSkip = 1
  const prefix = localCheckpointPrefix(input)
  let source = prefix.map((item) => item.item)
  if (source.length === 0) return false

  const preHook = await input.hookRunner?.run({
    event: HookEvent.PreCompact,
    matcher: input.strategy ? "remote" : "local",
    payload: {
      session_id: input.session.executionMetadata(input.execution).id,
      turn_id: input.turnId,
      trigger: input.trigger ?? "auto",
      custom_instructions: null,
    },
    cwd: input.step.configuration.workspaceRoot,
    signal: input.signal,
  })
  if (preHook?.continue === false) {
    throw new Error(preHook.reason ?? "PreCompact hook blocked compaction.")
  }
  await input.onHookContext(preHook?.additionalContext ?? [])

  const compactionItem: StartedExecutionItem = {
    type: "context_compaction",
    itemId: createCompactionId(),
  }
  input.session.emitItemStarted(input.execution, compactionItem)
  let completed = false

  try {
    const compact = async (request: ModelRequest) => {
      const response = await input.sample(
        request,
        compactionStream,
        wireApi,
        compactionStep.modelInfo.toolPolicy,
      )
      if (response.stopReason === ModelStopReason.Length) {
        // Provider-owned streams retry truncated compaction before returning.
        // Keep the replacement guard for directly injected ModelClients too.
        throw new Error("Compaction was truncated by a generation limit.")
      }
      if (
        response.stopReason !== ModelStopReason.EndTurn ||
        response.incompleteToolCalls ||
        response.content.some((block) => block.type === "tool_call")
      ) {
        throw new Error("Compaction did not produce a complete summary.")
      }
      if (input.strategy !== undefined) {
        const checkpoint = response.checkpoint
        if (
          checkpoint === undefined ||
          response.providerResponseId === undefined ||
          !isModelMessage(checkpoint) ||
          !matchesCompactionOwner(checkpoint.owner, {
            ...compactionStep.target,
            wireApi,
            scope,
          })
        ) {
          throw new Error(
            "Remote compaction requires one valid native checkpoint with a completed response id.",
          )
        }
        return {
          summary: "",
          checkpoint: {
            ...checkpoint,
            ...(response.origin === undefined
              ? {}
              : { response: response.origin }),
          },
        }
      }
      if (response.checkpoint !== undefined)
        throw new Error(
          "Local compaction returned opaque context instead of a summary.",
        )
      const summary = response.content
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("")
        .trim()
      if (summary.length === 0)
        throw new Error("Compaction produced an empty checkpoint.")
      const notices = []
      if (prefix.every((entry) => entry.frozenParent))
        notices.push(frozenParentNotice("summary"))
      if (groupsToSkip > 1)
        notices.push("Earlier messages were omitted from the summary request after a context limit rejection. Verify earlier effects before repeating them.")
      return withCheckpointResources(
        [...notices, summary].join("\n\n"),
        prefix,
        input.rolloutAssets,
        input.session.executionMetadata(input.execution).rolloutId,
        toolHistoryOutputBudget(compactionStep.configuration).maxBytes,
      )
    }
    let result: Awaited<ReturnType<typeof compact>> | undefined
    while (result === undefined) {
      const messages = await prepareModelMedia(
        completeToolCallHistory(source, compactionStep.toolRouter.exposes),
        {
          ...stepMediaOptions(compactionStep, input.rolloutAssets, input.signal),
          // Background summarization must not initiate new video uploads.
          nativeVideo: undefined,
        },
      )
      try {
        result = await compact(
          input.strategy
            ? {
                compaction: "provider",
                assets: {
                  read: (source, signal) =>
                    readAssetSource(source, input.rolloutAssets, signal),
                  ...(input.assetUrl === undefined
                    ? {}
                    : { url: input.assetUrl }),
                },
                target: compactionStep.target,
                cacheKey: compactionStep.configuration.promptCacheKey,
                system: [compactionStep.configuration.baseInstructions],
                messages: trimRemoteCompactionToolTail(
                  messages,
                  compactionStep.configuration.baseInstructions.text,
                  compactionStep.configuration.modelCapacity
                    ?.effectiveContextWindowTokens,
                ),
                tools: compactionStep.toolRouter.modelDefinitions,
                toolWireProtocol: compactionStep.toolWireProtocol,
                signal: input.signal,
              }
            : buildCompactionRequest({
                assets: {
                  read: (source, signal) =>
                    readAssetSource(source, input.rolloutAssets, signal),
                  ...(input.assetUrl === undefined
                    ? {}
                    : { url: input.assetUrl }),
                },
                source: [{ messages }],
                target: compactionStep.target,
                baseInstructions: compactionStep.configuration.baseInstructions,
                cacheKey: compactionStep.configuration.promptCacheKey,
                ...(compactionStep.configuration.maxOutputTokens === undefined
                  ? {}
                  : {
                      maxOutputTokens:
                        compactionStep.configuration.maxOutputTokens,
                    }),
                signal: input.signal,
              }),
        )
      } catch (error) {
        if (input.signal.aborted || isAbortError(error)) throw error
        if (isMediaBudgetFailure(error)) {
          // Retry the summary with references only. The durable source and
          // any concurrent tail stay unchanged until a valid checkpoint.
          const refs = source.map((message) =>
            mediaAsReferences(message, input.rolloutAssets),
          )
          if (refs.some((message, index) => message !== source[index])) {
            source = refs
            continue
          }
        }
        if (
          !usedFallback &&
          input.fallback !== undefined &&
          canRetryCompactionWithCurrentModel(error)
        ) {
          usedFallback = true
          groupsToSkip = 1
          fallbackSourceError = error
          compactionStep = input.fallback.step
          compactionStream = input.fallback.stream
          wireApi = input.fallback.wireApi
          scope = input.fallback.scope
          source = historyReadableBy(input.fallback.history, {
            ...compactionStep.target,
            wireApi,
            scope,
          }).map(({ item }) => item)
          continue
        }
        // A selected-model fallback still trims an over-long portable history.
        // Any other fallback failure keeps the source model's error.
        if (
          usedFallback &&
          fallbackSourceError !== undefined &&
          (input.strategy || !isContextOverflowError(error))
        ) {
          throw fallbackSourceError
        }
        if (
          input.strategy ||
          !isContextOverflowError(error) ||
          source.length <= 1
        )
          throw error
        // Start with the smallest cut. Double it only after further rejections
        // so a long history costs logarithmic requests, not one per message.
        const shorter = shorterSummarySource(source, groupsToSkip)
        if (!shorter) throw error
        source = shorter
        groupsToSkip *= 2
      }
    }
    const fullWorldState = diffWorldState(undefined, input.worldState)
    if (fullWorldState === undefined) {
      throw new Error(
        "World-state snapshot could not be rendered for compaction.",
      )
    }
    const generated = createCompactionReplacementHistory({
      summary: result.summary,
      ...(input.injectWorldState === false
        ? {}
        : { worldStateFragments: fullWorldState.fragments }),
    }).map((message) => envelope(input.turnId, message))
    const retained =
      input.strategy?.replacement === "native_window"
        ? []
        : input.strategy
          ? retainRemoteCompactionMessages(input.history)
          : retainCompactionUserMessages(prefix)
    // Codex keeps its checkpoint last. The public compact API instead supplies
    // an entire canonical window, followed by fresh harness context.
    let summaryItem =
      "checkpoint" in result && result.checkpoint
        ? envelope(input.turnId, result.checkpoint)
        : generated.at(-1)
    if (summaryItem === undefined)
      throw new Error("Missing compaction checkpoint.")
    if ("resources" in result && result.resources)
      summaryItem = { ...summaryItem, checkpointResources: result.resources }
    const replacement = [
      ...(input.strategy?.replacement === "native_window"
        ? [summaryItem, ...generated.slice(0, -1)]
        : [
            ...retained.slice(0, -1),
            ...generated.slice(0, -1),
            ...retained.slice(-1),
            summaryItem,
          ]),
      ...(hasOmittedCheckpoint(source)
        ? [
            envelope(input.turnId, {
              role: "developer",
              content: [{ type: "text", text: OMITTED_ENCRYPTED_CONTEXT }],
            }),
          ]
        : []),
    ]
    await input.session.checkpointHistory(input.execution, {
      replacement: retainDesktopFailuresInCheckpoint(
        prefix,
        replacement,
        summaryItem,
        input.strategy?.replacement === "native_window",
      ),
      summary: result.summary,
      baseHistoryLength: input.baseHistoryLength ?? prefix.length,
      ...(input.injectWorldState === false
        ? {}
        : { worldState: fullWorldState.snapshot }),
    })
    const checkpointHistory = input.session.executionSnapshot(input.execution)
      .context.history
    const estimatedContextTokens = await estimateCheckpointTokens(
      checkpointHistory,
      compactionStep,
      input.rolloutAssets,
      input.signal,
    )
    await input.session.recordContextTokens(input.execution, {
      activeContextTokens: estimatedContextTokens,
      inputTokens: estimatedContextTokens,
      estimatedPrefill: true,
      historyAnchorItemId: checkpointHistory.at(-1)?.id ?? input.turnId,
      provider: compactionStep.target.provider,
      model: compactionStep.target.model,
      ...(compactionStep.configuration.modelCapacity
        ?.effectiveContextWindowTokens === undefined
        ? {}
        : {
            capacityTokens:
              compactionStep.configuration.modelCapacity
                .effectiveContextWindowTokens,
          }),
    })
    await input.session.recordItemCompletions(input.execution, [
      completeCompactionItem(compactionItem, "completed"),
    ])
    completed = true
    const postHook = await input.hookRunner?.run({
      event: HookEvent.PostCompact,
      matcher: input.strategy ? "remote" : "local",
      payload: {
        session_id: input.session.executionMetadata(input.execution).id,
        turn_id: input.turnId,
        trigger: input.trigger ?? "auto",
      },
      cwd: input.step.configuration.workspaceRoot,
      signal: input.signal,
    })
    if (postHook?.continue === false) {
      throw new Error(postHook.reason ?? "PostCompact hook blocked the Turn.")
    }
    await input.onHookContext(postHook?.additionalContext ?? [])
    input.rolloutBudget?.rearm(input.session.id)
    return true
  } catch (error) {
    if (error instanceof TaskCleanupError) throw error
    if (input.signal.aborted || isAbortError(error))
      throw new DOMException("Turn aborted.", "AbortError")
    if (!completed) {
      await input.session.recordItemCompletions(input.execution, [
        completeCompactionItem(compactionItem, "failed", error),
      ])
    }
    throw error
  }
}

export function completeCompactionItem(
  started: Extract<
    StartedExecutionItem,
    { readonly type: "context_compaction" }
  >,
  status: ContextCompactionCompletedItem["status"],
  error?: unknown,
): ContextCompactionCompletedItem {
  const kernelError: KernelError | undefined =
    error === undefined
      ? undefined
      : { message: error instanceof Error ? error.message : String(error) }
  return {
    ...started,
    status,
    ...(kernelError === undefined ? {} : { error: kernelError }),
  }
}

const OMITTED_ENCRYPTED_CONTEXT =
  "<filtered_context>\nSome earlier context was filtered out because it was stored in an encrypted checkpoint that this model cannot read.\n</filtered_context>"

function hasOmittedCheckpoint(messages: readonly ModelMessage[]): boolean {
  return messages.some(
    (message) =>
      message.role === "developer" &&
      message.content.some((block) => block.text === OMITTED_ENCRYPTED_CONTEXT),
  )
}

function historyReadableBy(
  history: readonly ResponseItemEnvelope[],
  target: Parameters<typeof matchesCompactionOwner>[1],
): readonly ResponseItemEnvelope[] {
  const readable = history.filter(
    ({ item }) =>
      item.role !== "compaction" ||
      item.mode !== "opaque" ||
      matchesCompactionOwner(item.owner, target),
  )
  if (
    readable.length === history.length ||
    hasOmittedCheckpoint(readable.map(({ item }) => item))
  )
    return readable
  return [
    ...readable,
    envelope(history.at(-1)?.turnId ?? "turn", {
      role: "developer",
      content: [{ type: "text", text: OMITTED_ENCRYPTED_CONTEXT }],
    }),
  ]
}
