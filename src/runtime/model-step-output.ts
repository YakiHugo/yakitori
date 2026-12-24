import { isDeepStrictEqual } from "node:util"
import type { RolloutAssets } from "../core/rollout-assets.ts"
import type { Session } from "../core/session.ts"
import type { ExecutionContext } from "../core/session-task.ts"
import { answerTextParts } from "../protocol/model-output.ts"
import { completedResponseItems } from "./model-stream-consumer.ts"
import {
  type ModelContentBlock,
  type ModelNativeItem,
  type ModelResponse,
  type ModelResponseOrigin,
  ModelStopReason,
  type ModelTarget,
  type ModelToolCallBlock,
} from "./models/model.ts"
import { envelope } from "./models/model-history.ts"

// One step may span transport retries. Compare each terminal response only
// with that attempt's prefix, but keep tool identities across attempts.
export function createModelStepOutput(
  input: Readonly<{
    session: Session
    execution: ExecutionContext
    rolloutAssets: RolloutAssets | undefined
    rolloutId: string
    target: ModelTarget
    attempt: Readonly<{ origin: ModelResponseOrigin }>
    callIndex: number
    answerItemIds: string[]
    onUsefulOutput(): void
    onToolCall(): void
  }>,
) {
  const { answerItemIds, attempt, callIndex } = input
  let responseItemId = `message_${globalThis.crypto.randomUUID()}`
  const committedContent: ModelContentBlock[] = []
  const committedNative: ModelNativeItem[] = []
  const committedCallIds = new Set<string>()
  const reasoningTimes = new Map<
    string,
    { startedAt: string; monotonicStart: number }
  >()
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
      input.onUsefulOutput()
    const portable = content.some((block) => block.type === "image_output")
      ? await Promise.all(
          content.map(async (block, index): Promise<ModelContentBlock> => {
            if (block.type !== "image_output" || block.image.data === undefined)
              return block
            const assets = input.rolloutAssets
            if (assets === undefined)
              throw new Error(
                "Provider image output requires rollout asset storage.",
              )
            const bytes = Buffer.from(block.image.data, "base64")
            const { reference } = await assets.saveToolFile(
              input.rolloutId,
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
      input.execution.input.submissionId,
      {
        role: "assistant",
        content: portable,
        response: attempt.origin,
        ...(native === undefined ? {} : { native }),
      },
      {
        provider: input.target.provider,
        model: input.target.model,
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
      input.onToolCall()
    } else {
      const text = content
        .filter((block) => block.type === "text")
        .filter((block) => block.text.length > 0)
      const hasFinal = text.some((block) => block.purpose === "final_answer")
      if (hasFinal && !explicitAnswer) {
        answerItemIds.length = answerStartIndex
        explicitAnswer = true
      }
      if (answerTextParts(text).length > 0 && (!explicitAnswer || hasFinal))
        answerItemIds.push(item.id)
    }
  }
  return {
    get itemId() {
      return responseItemId
    },
    discard(itemIds: readonly string[]) {
      for (const itemId of itemIds) reasoningTimes.delete(itemId)
      // Steering replaces provisional output in the same Turn. Explicit
      // interruption retains its partial prefix for the stopped transcript.
      if (!input.execution.signal.aborted)
        input.session.discardModelOutput(input.execution, itemIds)
    },
    emit(event: Parameters<Session["emitModelStream"]>[1]) {
      if (event.kind === "assistant" && event.delta.trim().length > 0)
        input.onUsefulOutput()
      if (event.kind === "reasoning" && !reasoningTimes.has(event.itemId))
        reasoningTimes.set(event.itemId, {
          startedAt: new Date().toISOString(),
          monotonicStart: performance.now(),
        })
      input.session.emitModelStream(input.execution, event)
    },
    retry(committed: boolean) {
      reasoningTimes.clear()
      input.session.invalidateRequestStartedAt(input.execution)
      if (committed) {
        // A transport retry starts another attempt, not a Length answer
        // fragment. Earlier Length continuations still belong to the answer.
        answerItemIds.length = Math.min(answerItemIds.length, answerStartIndex)
        committedContent.length = 0
        committedNative.length = 0
        explicitAnswer = false
        responseItemId = `message_${globalThis.crypto.randomUUID()}`
      }
    },
    async commit(
      content: readonly ModelContentBlock[],
      itemId: string,
      native?: readonly ModelNativeItem[],
    ) {
      for (const block of content) {
        if (block.type !== "tool_call") continue
        if (committedCallIds.has(block.id))
          throw new Error("Model repeated a committed tool call id.")
        committedCallIds.add(block.id)
      }
      await recordOutput(content, itemId, undefined, native)
      committedContent.push(...content)
      committedNative.push(...(native ?? []))
      return content.filter((block) => block.type === "tool_call")
    },
    async complete(response: ModelResponse) {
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
      const streamedTools = committedContent.some(
        (block) => block.type === "tool_call",
      )
      return {
        calls,
        streamedTools,
        remainingCalls: remaining.filter((block) => block.type === "tool_call"),
      }
    },
  }
}
