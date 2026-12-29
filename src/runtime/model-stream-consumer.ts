import type { ResponseItemEnvelope } from "../core/rollout.ts"
import type { Session } from "../core/session.ts"
import type { ExecutionContext } from "../core/session-task.ts"
import { settleTaskResources, TaskCleanupError } from "../core/session-task.ts"
import type { CompletedExecutionItem } from "../kernel/index.ts"
import { modelOutputItemId } from "../protocol/model-output.ts"
import { isPortableChatOnlyNative } from "./models/chat-only-native.ts"
import { ModelFailureError } from "./errors.ts"
import type {
  ModelContentBlock,
  ModelNativeItem,
  ModelRequest,
  ModelResponse,
  ModelUsage,
  ModelWireApi,
  StreamFn,
} from "./models/model.ts"
import { createModelAttemptTracker } from "./models/model-attempt.ts"
import { ModelStreamCleanupError } from "./models/model-request.ts"
import { validateChatOnlyRequest } from "./models/model-request-plan.ts"
import {
  type TurnLoopOperationalFailureReporter,
  reportOperationalFailure,
} from "./turn-loop-options.ts"
type WithoutExecution<T> = T extends (
  execution: ExecutionContext,
  ...args: infer A
) => infer R
  ? (...args: A) => R
  : never

export async function consumeModelStream(
  input: Readonly<{
    discardOutput?: (itemIds: readonly string[]) => void
    request: ModelRequest
    toolPolicy?: "chat_only" | undefined
    stream: StreamFn
    itemId?: string
    emitModelStream?: WithoutExecution<Session["emitModelStream"]>
    emitHostedTool?: WithoutExecution<Session["emitItemStarted"]>
    emitWarning?: WithoutExecution<Session["emitWarning"]>
    onOperationalFailure: TurnLoopOperationalFailureReporter | undefined
    onOutputItem?: (
      content: readonly ModelContentBlock[],
      itemId: string,
      native?: readonly ModelNativeItem[],
    ) => Promise<void>
    attempt?: ReturnType<typeof createModelAttemptTracker>
    recordModelAttempt?: (
      attempt: import("../core/rollout.ts").ModelAttemptRecord,
    ) => Promise<void>
    wireApi?: ModelWireApi | undefined
    onFirstToken?: () => void
    onRetry?: (committedOutput: boolean, nextAttempt: number) => void
    onUsage: (usage: ModelUsage) => void | Promise<void>
    setStreamCleanup: (close: (() => Promise<void>) | undefined) => void
  }>,
): Promise<ModelResponse> {
  const attempt =
    input.attempt ??
    (input.recordModelAttempt === undefined
      ? undefined
      : createModelAttemptTracker(
          input.recordModelAttempt,
          input.request.target,
          input.wireApi,
        ))
  const chatOnly =
    input.toolPolicy === "chat_only" || input.request.toolPolicy === "chat_only"
  if (chatOnly) validateChatOnlyRequest(input.request)
  const iterator = input
    .stream({
      ...input.request,
      onRequestTiming(event) {
        attempt?.observe(event)
        input.request.onRequestTiming?.(event)
      },
      onWarning(warning) {
        input.request.onWarning?.(warning)
        input.emitWarning?.(warning.message, warning)
      },
    })
    [Symbol.asyncIterator]()
  // Abort may have to unblock next() before we reach finally. Join that
  // cleanup there without invoking a provider's return() twice.
  let closing: Promise<void> | undefined
  const close = () =>
    (closing ??= Promise.resolve().then(async () => {
      await iterator.return?.()
    }))
  input.setStreamCleanup(close)
  let terminal: ModelResponse | undefined
  let exhausted = false
  const provisionalItems = new Set<string>()
  const displayItemId = (providerItemId?: string) =>
    input.itemId === undefined || providerItemId === undefined
      ? input.itemId
      : `${input.itemId}_${providerItemId}`
  try {
    for (;;) {
      const next = await iterator.next()
      if (next.done) {
        if (input.request.signal?.aborted) throw abortError()
        exhausted = true
        break
      }
      const event = next.value
      if (
        event.type === "output_item" ||
        event.type === "hosted_tool" ||
        ((event.type === "delta" || event.type === "reasoning_delta") &&
          event.text.length > 0) ||
        (event.type === "response" && event.response.content.length > 0)
      )
        attempt?.observeOutput()
      if (
        chatOnly &&
        (event.type === "output_item" || event.type === "response")
      ) {
        const output = event.type === "response" ? event.response : event
        if (
          output.content.some((block) => block.type === "tool_call") ||
          !isPortableChatOnlyNative(output.content, output.native) ||
          (event.type === "response" &&
            (event.response.checkpoint !== undefined ||
              event.response.stopReason === "tool_use" ||
              event.response.incompleteToolCalls === true))
        ) {
          throw new ModelFailureError({
            kind: "protocol_error",
            stage: "sse_decode",
            provider: input.request.target.provider,
            wireApi: input.wireApi ?? "unknown",
            message:
              "Chat-only execution received tool or opaque native output; no tool was executed.",
          })
        }
      }
      if (event.type === "retry") {
        const discardedResponseItemIds = [...provisionalItems]
        provisionalItems.clear()
        await attempt?.end(event)
        attempt?.retry(event.nextAttempt)
        input.onRetry?.(event.committedOutput === true, event.nextAttempt)
        if (event.usage !== undefined) await input.onUsage(event.usage)
        input.emitWarning?.(
          event.maxAttempts === undefined
            ? `Waiting for network; reconnecting in ${String(Math.round(event.delayMs / 1000))} seconds.`
            : `Model request failed (${event.failure.kind}); retrying attempt ${String(event.nextAttempt)} of ${String(event.maxAttempts)} in ${String(Math.round(event.delayMs))} ms.`,
          {
            message: event.failure.message,
            code: "model.retry",
            details: {
              ...(discardedResponseItemIds.length === 0
                ? {}
                : { discardedResponseItemIds }),
              attempt: event.attempt,
              nextAttempt: event.nextAttempt,
              ...(event.maxAttempts === undefined
                ? {}
                : { maxAttempts: event.maxAttempts }),
              delayMs: event.delayMs,
              kind: event.failure.kind,
              stage: event.failure.stage,
              provider: event.failure.provider,
              wireApi: event.failure.wireApi,
              ...(event.failure.status === undefined
                ? {}
                : { status: event.failure.status }),
              ...(event.failure.providerCode === undefined
                ? {}
                : { providerCode: event.failure.providerCode }),
            },
          },
        )
        continue
      }
      if (event.type === "cancelled") {
        await attempt?.end(event)
        if (event.usage !== undefined) await input.onUsage(event.usage)
        if (input.request.signal?.aborted) throw abortError()
        throw new Error("Model provider cancelled without caller cancellation.")
      }
      if (event.type === "failure") {
        await attempt?.end(event)
        if (event.usage !== undefined) await input.onUsage(event.usage)
        reportOperationalFailure(input.onOperationalFailure, {
          operation: "model-request",
          cause: event.cause ?? event.failure,
        })
        throw new ModelFailureError(event.failure, { cause: event.cause })
      }
      if (event.type === "output_item") {
        if (input.onOutputItem === undefined)
          throw new Error("Unexpected committed model output.")
        const itemId = displayItemId(event.itemId)
        if (itemId === undefined)
          throw new Error("Committed output requires a display item id.")
        await input.onOutputItem(event.content, itemId, event.native)
        for (const part of displayOutputParts(
          itemId,
          event.content,
          input.itemId ?? itemId,
        ))
          provisionalItems.delete(part.itemId)
        continue
      }
      if (event.type === "hosted_tool") {
        if (input.itemId !== undefined && input.emitHostedTool !== undefined) {
          const itemId = hostedToolItemId(input.itemId, event.tool.id)
          provisionalItems.add(itemId)
          input.emitHostedTool({
            type: "hosted_tool",
            itemId,
            tool: event.tool,
            ...(attempt === undefined
              ? {}
              : { provider: attempt.origin.provider }),
          })
        }
        continue
      }
      if (event.type !== "response") {
        if (input.request.compaction === "provider") continue
        input.onFirstToken?.()
        const kind =
          event.type === "reasoning_delta" ? "reasoning" : "assistant"
        const parentItemId = displayItemId(event.itemId)
        if (parentItemId !== undefined) {
          const itemId = modelOutputItemId(
            parentItemId,
            kind,
            event.partIndex,
            event.type === "reasoning_delta" ? event.format : undefined,
          )
          provisionalItems.add(itemId)
          input.emitModelStream?.({
            itemId,
            kind,
            delta: event.text,
            ...(attempt === undefined
              ? {}
              : {
                  source: {
                    callId: attempt.origin.callId,
                    itemId: parentItemId,
                    provider: attempt.origin.provider,
                  },
                }),
            ...(event.type === "delta" && event.purpose !== undefined
              ? { purpose: event.purpose }
              : {}),
            ...(event.type === "delta" && event.refusal === true
              ? { refusal: true }
              : {}),
            ...(event.type === "reasoning_delta" && event.format !== undefined
              ? { format: event.format }
              : {}),
          })
        }
        continue
      }
      if (terminal !== undefined) {
        throw new Error("Model stream emitted more than one terminal response.")
      }
      if (
        event.response.checkpoint !== undefined &&
        input.request.compaction === undefined
      )
        throw new Error(
          "Interactive sampling returned an unexpected opaque checkpoint.",
        )
      terminal = event.response
      input.onFirstToken?.()
      if (event.response.usage !== undefined)
        await input.onUsage(event.response.usage)
    }
    if (terminal === undefined)
      throw new Error("Model stream ended without a terminal response.")
    await attempt?.end({ type: "response", response: terminal })
  } catch (error) {
    // A late close can fail after usage has already been checkpointed.
    // Keep it on the attempt without billing the Turn a second time.
    await attempt?.fail(
      error,
      input.request.signal?.aborted === true,
      terminal?.usage,
    )
    if (error instanceof ModelStreamCleanupError)
      throw new TaskCleanupError(error)
    if (error instanceof TaskCleanupError) throw error
    if (input.request.signal?.aborted) {
      if (provisionalItems.size > 0)
        input.discardOutput?.([...provisionalItems])
      throw abortError()
    }
    throw error
  } finally {
    input.setStreamCleanup(undefined)
    if (!exhausted || closing) {
      await settleTaskResources(async () => {
        try {
          await close()
        } catch (error) {
          reportOperationalFailure(input.onOperationalFailure, {
            operation: "close-model-stream",
            cause: error,
          })
          throw error
        }
      })
    }
  }
  return {
    ...terminal,
    ...(attempt === undefined ? {} : { origin: attempt.origin }),
  }
}

function* displayOutputParts(
  itemId: string,
  content: readonly ModelContentBlock[],
  requestItemId: string,
) {
  const indexes = { assistant: 0, summary: 0, raw: 0, redacted: 0 }
  let images = 0
  for (const block of content) {
    if (block.type === "text")
      yield {
        block,
        itemId: modelOutputItemId(itemId, "assistant", indexes.assistant++),
      }
    else if (block.type === "reasoning")
      yield {
        block,
        itemId: modelOutputItemId(
          itemId,
          "reasoning",
          indexes[block.format ?? "summary"]++,
          block.format,
        ),
      }
    else if (block.type === "hosted_tool")
      yield { block, itemId: hostedToolItemId(requestItemId, block.id) }
    else if (block.type === "image_output")
      yield { block, itemId: `${itemId}:image:${images++}` }
  }
}

function hostedToolItemId(requestItemId: string, toolId: string): string {
  return `${requestItemId}:hosted:${toolId}`
}

export function completedResponseItems(
  response: ResponseItemEnvelope,
  requestItemId: string,
  reasoningTimes: Map<string, { startedAt: string; monotonicStart: number }>,
): readonly CompletedExecutionItem[] {
  if (response.item.role !== "assistant") return []
  const providerMetadata = response.providerMetadata
  const source =
    response.item.response === undefined
      ? undefined
      : {
          callId: response.item.response.callId,
          itemId: response.id,
          provider: response.item.response.provider,
        }
  return Array.from(
    displayOutputParts(response.id, response.item.content, requestItemId),
    ({ block, itemId }): CompletedExecutionItem => {
      if (block.type === "hosted_tool")
        return {
          type: "hosted_tool",
          itemId,
          tool: block,
          ...(source === undefined ? {} : { provider: source.provider }),
        }
      if (block.type === "image_output") {
        if (block.image.file === undefined)
          throw new Error(
            "Provider image output must be stored before completion.",
          )
        return { type: "image_output", itemId, image: block.image }
      }
      const time = reasoningTimes.get(itemId)
      reasoningTimes.delete(itemId)
      return {
        ...(block.type === "text"
          ? { type: "agent_message" as const, content: [block] }
          : {
              type: "reasoning" as const,
              text: block.text,
              ...(block.format === undefined ? {} : { format: block.format }),
              completedAt: new Date().toISOString(),
              ...(time === undefined
                ? {}
                : {
                    startedAt: time.startedAt,
                    durationMs: Math.floor(
                      performance.now() - time.monotonicStart,
                    ),
                  }),
            }),
        itemId,
        ...(source === undefined ? {} : { source }),
        ...(providerMetadata === undefined ? {} : { providerMetadata }),
      }
    },
  )
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError()
}

function abortError(): Error {
  return new DOMException("Turn aborted.", "AbortError")
}
