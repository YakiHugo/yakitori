import type { RolloutAssets } from "../core/rollout-assets.ts"
import { retainDesktopFailureCodes } from "../core/desktop-failures.ts"
import { TaskCleanupError } from "../core/session-task.ts"
import type {
  CompletedExecutionItem,
  JsonValue,
  RolloutAssetReference,
  ToolExecutionItem,
} from "../kernel/index.ts"
import type { SessionPermissionEvent } from "../protocol/permissions.ts"
import type { BoundAgentControl } from "./agent-control.ts"
import { isAbortError } from "./errors.ts"
import {
  HookCommandError,
  HookEvent,
  type HookRunner,
} from "./extensions/hooks.ts"
import type { ModelToolCallBlock } from "./models/model.ts"
import { toolContentText } from "./models/model-tool-content.ts"
import type { PermissionGate } from "./permission-gate.ts"
import type { ApprovalPolicy } from "./session-configuration.ts"
import type { BoundThreadCollaboration } from "./thread-collaboration.ts"
import {
  createToolExecutionGate,
  type ToolExecutionGate,
  type ToolExecutionReservation,
} from "./tool-execution-gate.ts"
import type { NonInteractiveApprovalMode } from "../protocol/input-queue.ts"
import {
  evaluateNonInteractiveToolPermission,
  resolveToolPermissionRequest,
} from "./tool-permissions.ts"
import type { ToolRegistry } from "./tools/registry.ts"
import {
  createContentProjector,
  createToolOutputProjector,
  finalizeToolOutput,
  textPreview,
} from "./tools/result-output.ts"
import type {
  ComposedToolResult,
  ToolApprovalRequirement,
  ToolExecutionContext,
  ToolExecutionResult,
  ToolOutputBudget,
  ToolPermissionRequest,
} from "./tools/types.ts"
import {
  grantsFromToolOutput,
  type VisibleFileObservations,
} from "./tools/visible-file-observations.ts"
import { waitForTurnReadiness } from "./turn-readiness.ts"

export type ToolExecutionScope = Readonly<{
  historyOutputBudget: ToolOutputBudget
  documentReading: { nativePdf: boolean; images: boolean }
  threadId: string
  rolloutId: string
  turnId: string
  workspaceRoot: string
  signal: AbortSignal
  startSignal?: AbortSignal | undefined
  toolPlan: ReturnType<ToolRegistry["finalize"]>
  permissionGate: PermissionGate
  recordToolStarted: (item: ToolExecutionItem) => Promise<void>
  publishToolOutput?: (itemId: string, delta: string) => void
  recordNestedToolResult: (
    item: Extract<CompletedExecutionItem, { toolCallId: string }>,
  ) => Promise<void>
  parentToolCallId?: string
  publishPermissionEvent: (event: SessionPermissionEvent) => void
  permissionTimeoutMs: number
  approvalPolicy: ApprovalPolicy
  nonInteractiveApprovalMode?: NonInteractiveApprovalMode
  rolloutAssets: RolloutAssets | undefined
  visibleFileObservations: VisibleFileObservations
  toolExecutionGate: ToolExecutionGate
  reportOperationalFailure: (cause: unknown) => void
  agentControl?: BoundAgentControl
  threadCollaboration?: BoundThreadCollaboration
  hookRunner?: HookRunner
}>

type PreparedToolCall = Readonly<{
  call: ModelToolCallBlock
  invocation: Readonly<{
    name: string
    input: JsonValue
  }>
  item: ToolExecutionItem
  approvalRequirement?: ToolApprovalRequirement
  permission?: ToolPermissionRequest
  preparationError?: unknown
  hookBlockedReason?: string
  hookContext?: readonly string[]
}>

type ToolDurations = { approvalMs: number; queueMs: number; executionMs: number }
type SettledTiming = Readonly<ToolDurations & { readyAt: number }>

export type ExecutedToolCall = Readonly<{
  call: ModelToolCallBlock
  item: ToolExecutionItem
  result: ToolExecutionResult
  timing: SettledTiming
}>

// Bound live display traffic independently of the stored command log and model result.
const maxLiveToolOutputCharacters = 16 * 1024

export async function* executeToolCalls(
  input: ToolExecutionScope &
    Readonly<{
      calls: readonly ModelToolCallBlock[]
      onScheduled?: () => void
    }>,
): AsyncGenerator<ExecutedToolCall> {
  const startSignal =
    input.startSignal === undefined
      ? input.signal
      : AbortSignal.any([input.signal, input.startSignal])
  const prepared = await Promise.all(
    input.calls.map(async (call): Promise<PreparedToolCall> => {
      let invocation = input.toolPlan.resolveInvocation(call.name, call.input)
      let descriptor = input.toolPlan.describeExecution(
        invocation.name,
        invocation.input,
      )
      try {
        const hookOutcome = await input.hookRunner?.run({
          event: HookEvent.PreToolUse,
          matcher: invocation.name,
          payload: {
            session_id: input.threadId,
            turn_id: input.turnId,
            tool_name: invocation.name,
            tool_use_id: call.id,
            tool_input: invocation.input,
          },
          cwd: input.workspaceRoot,
          signal: startSignal,
        })
        if (hookOutcome?.updatedInput !== undefined) {
          invocation = input.toolPlan.resolveInvocation(
            invocation.name,
            hookOutcome.updatedInput,
          )
          descriptor = input.toolPlan.describeExecution(
            invocation.name,
            invocation.input,
          )
        }
        const requirement = await input.toolPlan.approvalRequirement(
          invocation.name,
          invocation.input,
          {
            workspaceRoot: input.workspaceRoot,
            signal: startSignal,
            threadId: input.threadId,
            turnId: input.turnId,
            invocationKey: invocation,
          },
        )
        const permission =
          input.nonInteractiveApprovalMode !== undefined
            ? undefined
            : resolveToolPermissionRequest(requirement, input.approvalPolicy)
        return {
          call,
          invocation,
          item: {
            itemId: `tool_${globalThis.crypto.randomUUID()}`,
            toolCallId: call.id,
            ...(input.parentToolCallId
              ? { parentToolCallId: input.parentToolCallId }
              : {}),
            name: invocation.name,
            input: invocation.input,
            requiresPermission: permission !== undefined,
            ...descriptor,
          },
          approvalRequirement: requirement,
          ...(permission === undefined ? {} : { permission }),
          ...(hookOutcome?.continue === false
            ? {
                hookBlockedReason:
                  hookOutcome.reason ??
                  "PreToolUse hook blocked the tool call.",
              }
            : {}),
          ...(hookOutcome === undefined ||
          hookOutcome.additionalContext.length === 0
            ? {}
            : { hookContext: hookOutcome.additionalContext }),
        }
      } catch (error) {
        return {
          call,
          invocation,
          item: {
            itemId: `tool_${globalThis.crypto.randomUUID()}`,
            toolCallId: call.id,
            ...(input.parentToolCallId
              ? { parentToolCallId: input.parentToolCallId }
              : {}),
            name: invocation.name,
            input: invocation.input,
            requiresPermission: false,
            ...descriptor,
          },
          preparationError: error,
        }
      }
    }),
  )
  for (const item of prepared) await input.recordToolStarted(item.item)
  const scheduled = prepared.map((item) => ({
    item,
    reservation: input.toolExecutionGate.reserve(
      input.toolPlan.supportsParallelToolCalls(item.invocation.name),
      startSignal,
    ),
  }))
  // Like Codex's ordered in-flight drain, commit each available result in call
  // order and drain past cancellation before propagating it to the Turn.
  const inFlight = scheduled.map(({ item, reservation }) => {
    const durations = { approvalMs: 0, queueMs: 0, executionMs: 0 }
    return executePreparedTool(input, item, reservation, durations).then(
      (result) => ({
        status: "fulfilled" as const,
        value: {
          call: item.call,
          item: item.item,
          result,
          timing: { ...durations, readyAt: performance.now() },
        },
      }),
      (reason: unknown) => ({ status: "rejected" as const, reason }),
    )
  })
  input.onScheduled?.()
  let failure: PromiseRejectedResult | undefined
  try {
    for (const pending of inFlight) {
      const outcome = await pending
      if (outcome.status === "fulfilled") yield outcome.value
      else failure ??= outcome
    }
    if (failure !== undefined) throw failure.reason
  } finally {
    // Also drain scheduled work when the consumer exits early.
    await Promise.all(inFlight)
  }
}

function completeToolExecution(
  toolPlan: ReturnType<ToolRegistry["finalize"]>,
  started: ToolExecutionItem,
  result: ToolExecutionResult,
): ToolExecutionItem {
  if (result.output === undefined) return started
  const descriptor = toolPlan.completeExecution(
    started.name,
    started,
    result.output,
    result.ok,
  )
  if (descriptor.type !== started.type) {
    throw new Error(
      `Tool ${started.name} changed execution type from ${started.type} to ${descriptor.type}.`,
    )
  }
  // The runtime check preserves the discriminated-union member while the
  // registry's provider-neutral return type intentionally erases that link.
  return { ...started, ...descriptor } as ToolExecutionItem
}

async function executeComposedTool(
  input: ToolExecutionScope,
  prepared: PreparedToolCall,
  context: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const gate = createToolExecutionGate(),
    children = new Set<Promise<ComposedToolResult>>()
  let accepting = true
  const persist = async (
    item: ToolExecutionItem,
    result: ToolExecutionResult,
    timing?: SettledTiming,
  ): Promise<ComposedToolResult> => {
    const projected = await finalizeToolOutput(
      result,
      input.historyOutputBudget,
      {
        workspaceRoot: input.workspaceRoot,
        rolloutId: input.rolloutId,
        toolCallId: item.toolCallId,
        ...(input.rolloutAssets ? { rolloutAssets: input.rolloutAssets } : {}),
      },
      "result.txt",
      item.name,
    )
    await input.recordNestedToolResult(
      await completeToolItem(
        input.toolPlan,
        item,
        `nested_result_${crypto.randomUUID()}`,
        result,
        projected,
        input,
        timing,
      ),
    )
    return {
      toolCallId: item.toolCallId,
      invocation: {
        name: item.name,
        input: item.input,
        effect: input.toolPlan.get(item.name)?.effect,
      },
      result,
      content: projected.content,
      ...(projected.recoveryFiles?.length
        ? { recoveryFiles: projected.recoveryFiles }
        : {}),
    }
  }
  const execute = async (
    name: string,
    arguments_: JsonValue,
    signal?: AbortSignal,
  ): Promise<ComposedToolResult> => {
    if (!accepting)
      throw new Error("The parent tool has closed its child execution scope.")
    const lifetime = signal
      ? AbortSignal.any([input.signal, signal])
      : input.signal
    lifetime.throwIfAborted()
    const call: ModelToolCallBlock = {
      type: "tool_call",
      id: `call_nested_${crypto.randomUUID()}`,
      name,
      input: arguments_,
    }
    let started: ToolExecutionItem | undefined,
      completed:
        | {
            item: ToolExecutionItem
            result: ToolExecutionResult
            timing: SettledTiming
          }
        | undefined,
      failure: unknown
    try {
      for await (const outcome of executeToolCalls({
        ...input,
        startSignal: undefined,
        signal: lifetime,
        calls: [call],
        parentToolCallId: prepared.call.id,
        toolExecutionGate: gate,
        recordToolStarted: async (item) => {
          await input.recordToolStarted(item)
          started = item
        },
      }))
        completed = outcome
    } catch (cause) {
      failure = cause
    }
    if (completed) {
      const recorded = await persist(
        completed.item,
        completed.result,
        completed.timing,
      )
      if (failure !== undefined) throw failure
      return recorded
    }
    if (lifetime.aborted && isAbortError(failure) && started) {
      return persist(started, {
        ok: false,
        code: "tool_cancelled_unconfirmed",
        message:
          "This child tool was cancelled without a confirmed result. Effects may have occurred; inspect the owned target before continuing and do not replay automatically.",
        content:
          "This child tool was cancelled without a confirmed result. Effects may have occurred; inspect the owned target before continuing and do not replay automatically.",
      })
    }
    if (failure !== undefined) throw failure
    throw new Error("A composed child tool returned no execution result.")
  }
  const parent = await Promise.allSettled([
    input.toolPlan.execute(
      prepared.invocation.name,
      prepared.invocation.input,
      {
        ...context,
        toolCalls: {
          execute(name, arguments_, signal) {
            const pending = execute(name, arguments_, signal)
            children.add(pending)
            // Observe early rejections even if the caller did not await its call.
            // The owned drain below still propagates every unexpected failure.
            void pending.catch(() => {})
            return pending
          },
        },
      },
    ),
  ])
  accepting = false
  const settled = await Promise.allSettled([...children]),
    failures = [...parent, ...settled].flatMap((outcome) =>
      outcome.status === "rejected" ? [outcome.reason as unknown] : [],
    )
  if (failures.some((cause) => cause instanceof TaskCleanupError))
    throw new TaskCleanupError(
      new AggregateError(
        failures,
        "A composed tool cannot settle its owned resources.",
      ),
    )
  if (failures.length === 1) throw failures[0]
  if (failures.length)
    throw new AggregateError(failures, "A composed tool or child failed.")
  const result = parent[0]
  if (result?.status !== "fulfilled")
    throw new Error("Missing composed tool result.")
  const codes = retainDesktopFailureCodes([
    ...(result.value.desktopFailureCodes ?? []),
    ...settled.flatMap((child) =>
      child.status === "fulfilled"
        ? (child.value.result.desktopFailureCodes ?? [])
        : [],
    ),
  ])
  return codes.length
    ? { ...result.value, desktopFailureCodes: codes }
    : result.value
}

export async function completeToolItem(
  toolPlan: ReturnType<ToolRegistry["finalize"]>,
  started: ToolExecutionItem,
  resultItemId: string,
  result: ToolExecutionResult,
  modelContent: import("./tools/types.ts").ToolModelContent,
  storage: Pick<
    ToolExecutionScope,
    "rolloutAssets" | "rolloutId" | "historyOutputBudget"
  >,
  timing?: SettledTiming,
): Promise<Extract<CompletedExecutionItem, { toolCallId: string }>> {
  const completed = completeToolExecution(toolPlan, started, result)
  let output = result.output
  let error = result.ok
    ? undefined
    : { code: result.code, message: result.message }
  let receiptFile: RolloutAssetReference | undefined
  if (storage.rolloutAssets && started.name !== "read_file") {
    const budget = storage.historyOutputBudget
    const encoded =
      result.receipt?.storage === "spillable" && output !== undefined
        ? JSON.stringify({ output, error })
        : undefined
    const oversized =
      encoded !== undefined &&
      (Buffer.byteLength(encoded) > budget.maxBytes ||
        result.content.split("\n", budget.maxLines + 1).length > budget.maxLines)
    const message =
      error && textPreview(error.message, budget, "[Error message truncated.]")
    if (oversized || message !== error?.message) {
      const saved = await storage.rolloutAssets.saveToolFile(
        storage.rolloutId,
        // Keep the host receipt outside the publicly linked text asset directory.
        resultItemId,
        "receipt.json",
        Buffer.from(encoded ?? JSON.stringify({ error })),
      )
      receiptFile = saved.reference
      if (encoded !== undefined) output = undefined
      if (error && message !== undefined) error = { ...error, message }
    }
  }
  return {
    ...completed,
    resultItemId,
    content: { kind: "tool_result", parts: modelContent.content },
    ...(timing && {
      timing: {
        approvalMs: timing.approvalMs,
        queueMs: timing.queueMs,
        executionMs: timing.executionMs,
        deliveryMs: Math.round(performance.now() - timing.readyAt),
      },
    }),
    ...(output === undefined ? {} : { output }),
    ...(receiptFile === undefined ? {} : { receiptFile }),
    ...(error === undefined ? {} : { error }),
  }
}

async function executePreparedTool(
  input: ToolExecutionScope,
  prepared: PreparedToolCall,
  reservation: ToolExecutionReservation,
  durations: ToolDurations,
): Promise<ToolExecutionResult> {
  const startSignal =
    input.startSignal === undefined
      ? input.signal
      : AbortSignal.any([input.signal, input.startSignal])
  let started = false
  let queuedAt: number | undefined
  let executingAt: number | undefined
  try {
    const hookContext = [...(prepared.hookContext ?? [])]
    if (prepared.preparationError !== undefined) {
      throw prepared.preparationError
    }
    if (prepared.hookBlockedReason !== undefined) {
      reservation.cancel()
      return {
        ok: false,
        code: "hook_blocked",
        message: prepared.hookBlockedReason,
        content: `hook_blocked: ${prepared.hookBlockedReason}`,
      }
    }
    if (
      input.parentToolCallId &&
      input.toolPlan.get(prepared.invocation.name)?.composesTools
    ) {
      reservation.cancel()
      return {
        ok: false,
        code: "nested_composition_disabled",
        message: "A composed tool cannot invoke another composed tool.",
        content: "A composed tool cannot invoke another composed tool.",
      }
    }
    if (
      input.nonInteractiveApprovalMode !== undefined &&
      prepared.approvalRequirement !== undefined &&
      prepared.approvalRequirement.kind !== "none"
    ) {
      const permissionHook = await input.hookRunner?.run({
        event: HookEvent.PermissionRequest,
        matcher: prepared.invocation.name,
        payload: {
          session_id: input.threadId,
          turn_id: input.turnId,
          tool_name: prepared.invocation.name,
          tool_use_id: prepared.call.id,
          tool_input: prepared.invocation.input,
          permission_mode: input.nonInteractiveApprovalMode,
        },
        cwd: input.workspaceRoot,
        signal: startSignal,
      })
      hookContext.push(...(permissionHook?.additionalContext ?? []))
      if (permissionHook?.continue === false) {
        reservation.cancel()
        const message =
          permissionHook.reason ?? "PermissionRequest hook denied the tool."
        return {
          ok: false,
          code: "permission_denied",
          message,
          content: message,
        }
      }
      const decision = evaluateNonInteractiveToolPermission(
        prepared.approvalRequirement,
        input.nonInteractiveApprovalMode,
      )
      if (decision.decision === "deny") {
        reservation.cancel()
        return {
          ok: false,
          code: "permission_denied",
          message: decision.reason,
          content: decision.reason,
        }
      }
    }
    if (prepared.permission !== undefined) {
      const permissionHook = await input.hookRunner?.run({
        event: HookEvent.PermissionRequest,
        matcher: prepared.invocation.name,
        payload: {
          session_id: input.threadId,
          turn_id: input.turnId,
          tool_name: prepared.invocation.name,
          tool_use_id: prepared.call.id,
          tool_input: prepared.invocation.input,
          permission_mode: input.approvalPolicy,
        },
        cwd: input.workspaceRoot,
        signal: startSignal,
      })
      hookContext.push(...(permissionHook?.additionalContext ?? []))
      if (permissionHook?.continue === false) {
        reservation.cancel()
        const message =
          permissionHook.reason ?? "PermissionRequest hook denied the tool."
        return {
          ok: false,
          code: "permission_denied",
          message,
          content: message,
        }
      }
      const requestedAt = performance.now()
      const outcome = await input.permissionGate.request({
        sessionId: input.threadId,
        turnId: input.turnId,
        toolCallId: prepared.call.id,
        action: prepared.permission.action,
        ...(prepared.permission.subject === undefined
          ? {}
          : { subject: prepared.permission.subject }),
        ...(prepared.permission.workingDirectory === undefined
          ? {}
          : { workingDirectory: prepared.permission.workingDirectory }),
        ...(prepared.permission.reason === undefined
          ? {}
          : { reason: prepared.permission.reason }),
        signal: startSignal,
        timeoutMs: input.permissionTimeoutMs,
        publish: input.publishPermissionEvent,
      })
      durations.approvalMs = Math.round(performance.now() - requestedAt)
      // The permission gate settles cancellation as an outcome. Route a
      // pre-start steer through the same path as a cancelled reservation.
      if (
        outcome.kind === "aborted" &&
        input.startSignal?.aborted &&
        !input.signal.aborted
      )
        throw abortError()
      if (outcome.kind !== "allow") {
        reservation.cancel()
        const message =
          outcome.reason?.message ?? `Tool permission ${outcome.kind}.`
        return {
          ok: false,
          code: `permission_${outcome.kind}`,
          message,
          content: message,
        }
      }
    }
    // Queue time starts after permission and includes tool readiness and the gate.
    const queueStart = performance.now()
    queuedAt = queueStart
    await waitForTurnReadiness(
      input.toolPlan.waitUntilReady(prepared.invocation.name, {
        workspaceRoot: input.workspaceRoot,
        signal: startSignal,
      }),
      startSignal,
    )
    return await reservation.run(async () => {
      // Steering cancels waiting calls, not already-started tool effects.
      if (startSignal.aborted) throw abortError()
      durations.queueMs = Math.round(performance.now() - queueStart)
      queuedAt = undefined
      started = true
      let streamedCharacters = 0
      const publish = input.publishToolOutput
      const context: ToolExecutionContext = {
        workspaceRoot: input.workspaceRoot,
        invocationKey: prepared.invocation,
        threadId: input.threadId,
        rolloutId: input.rolloutId,
        toolCallId: prepared.call.id,
        ...(input.parentToolCallId === undefined
          ? {}
          : { parentToolCallId: input.parentToolCallId }),
        turnId: input.turnId,
        signal: input.signal,
        ...(publish === undefined
          ? {}
          : {
              onOutput: (delta: string) => {
                const remaining =
                  maxLiveToolOutputCharacters - streamedCharacters
                if (remaining === 0 || delta.length === 0) return
                const preview = delta
                  .slice(0, remaining)
                  .replace(/[\uD800-\uDBFF]$/u, "")
                streamedCharacters +=
                  delta.length > remaining ? remaining : preview.length
                if (preview) publish(prepared.item.itemId, preview)
              },
            }),
        documentReading: input.documentReading,
        ...(input.rolloutAssets === undefined
          ? {}
          : { rolloutAssets: input.rolloutAssets }),
        visibleFileObservations: input.visibleFileObservations,
        ...(input.agentControl === undefined
          ? {}
          : { agentControl: input.agentControl }),
        ...(input.threadCollaboration === undefined
          ? {}
          : { threadCollaboration: input.threadCollaboration }),
      }
      executingAt = performance.now()
      const result = input.toolPlan.get(prepared.invocation.name)?.composesTools
        ? await executeComposedTool(input, prepared, context)
        : await input.toolPlan.execute(
            prepared.invocation.name,
            prepared.invocation.input,
            context,
          )
      durations.executionMs = Math.round(performance.now() - executingAt)
      executingAt = undefined
      let postHook: Awaited<ReturnType<HookRunner["run"]>> | undefined
      try {
        postHook = await input.hookRunner?.run({
          event: HookEvent.PostToolUse,
          matcher: prepared.invocation.name,
          payload: {
            session_id: input.threadId,
            turn_id: input.turnId,
            tool_name: prepared.invocation.name,
            tool_use_id: prepared.call.id,
            tool_input: prepared.invocation.input,
            tool_response: result.output ?? result.content,
          },
          cwd: input.workspaceRoot,
          signal: input.signal,
        })
      } catch (cause) {
        // A later hook failure cannot undo effects already confirmed by the tool.
        if (input.signal.aborted && isAbortError(cause)) {
          hookContext.push(
            "PostToolUse was interrupted after the tool completed. The result records the completed effect; do not replay it automatically.",
          )
        } else if (cause instanceof HookCommandError) {
          input.reportOperationalFailure(cause)
          hookContext.push(
            `PostToolUse failed after the tool completed: ${cause.message}`,
          )
        } else {
          throw cause
        }
      }
      if (postHook?.continue === false) {
        const reason =
          postHook.reason ?? "PostToolUse hook rejected the tool result."
        // Post-execution feedback cannot undo the effect or change its status.
        hookContext.push(
          `PostToolUse check reported a problem after the tool executed: ${reason}`,
        )
      }
      if (input.toolPlan.get(prepared.invocation.name)?.effect !== "observe") {
        const observations = toolFileObservations(result)
        for (const observation of observations) {
          input.visibleFileObservations.apply(observation)
        }
      }
      hookContext.push(...(postHook?.additionalContext ?? []))
      if (hookContext.length === 0) return result
      const contextText = `<hook_context>\n${hookContext.join("\n\n")}\n</hook_context>`
      const projectionContext = {
        workspaceRoot: input.workspaceRoot,
        rolloutId: input.rolloutId,
        toolCallId: prepared.call.id,
        ...(input.rolloutAssets === undefined
          ? {}
          : { rolloutAssets: input.rolloutAssets }),
      }
      const projectHook = createContentProjector(
        [{ type: "text", text: contextText }],
        projectionContext,
        "hook-context.txt",
      )
      const projectBody = createToolOutputProjector(
        result,
        projectionContext,
        "result.txt",
        prepared.invocation.name,
      )
      return {
        ...result,
        content: `${result.content}\n\n${contextText}`,
        presentation: {
          async toModelContent(budget) {
            // Auxiliary hook text may consume at most half the preview, leaving
            // room for the tool's status and recovery metadata.
            const hook = await projectHook({
              maxBytes: Math.floor(budget.maxBytes / 2),
              maxLines: Math.max(1, Math.floor(budget.maxLines / 2)),
            })
            const hookText = toolContentText(hook.content)
            const body = await projectBody({
              maxBytes: Math.max(
                0,
                budget.maxBytes - utf8Bytes(hookText) - (hookText ? 1 : 0),
              ),
              maxLines: Math.max(
                0,
                budget.maxLines - (hookText ? hookText.split("\n").length : 0),
              ),
            })
            return {
              ...body,
              recoveryControls: [
                ...(body.recoveryControls ?? []),
                ...(hook.recoveryControls ?? []),
              ],
              recoveryFiles: [
                ...(body.recoveryFiles ?? []),
                ...(hook.recoveryFiles ?? []),
              ],
              toolContentBlockCount: body.content.filter(
                (part) => part.type !== "text" || part.text !== "",
              ).length,
              content: [...body.content, ...hook.content].filter(
                (part) => part.type !== "text" || part.text !== "",
              ),
            }
          },
        },
      }
    })
  } catch (error) {
    if (queuedAt !== undefined)
      durations.queueMs = Math.round(performance.now() - queuedAt)
    if (executingAt !== undefined)
      durations.executionMs = Math.round(performance.now() - executingAt)
    reservation.cancel()
    if (error instanceof TaskCleanupError) throw error
    if (
      !started &&
      input.startSignal?.aborted &&
      !input.signal.aborted &&
      isAbortError(error)
    ) {
      return {
        ok: false,
        code: "steered_before_start",
        message:
          "Tool skipped because new user input changed the current direction.",
        content:
          "Tool was not executed: new user input arrived before it started.",
      }
    }
    if (input.signal.aborted || isAbortError(error)) throw abortError()
    input.reportOperationalFailure(error)
    const message = error instanceof Error ? error.message : "Tool failed."
    return {
      ok: false,
      code: "tool_execution_failed",
      message,
      content: `tool_execution_failed: ${message}`,
    }
  }
}

export function toolFileObservations(result: ToolExecutionResult) {
  return result.output === undefined ? [] : grantsFromToolOutput(result.output)
}

function abortError(): Error {
  return new DOMException("Turn aborted.", "AbortError")
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8")
}
