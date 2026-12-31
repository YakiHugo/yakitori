import { isDeepStrictEqual } from "node:util"
import {
  isJsonObject,
  type JsonObject,
  type JsonValue,
} from "../../kernel/index.ts"
import type { HostedToolBlock } from "../../protocol/hosted-tool.ts"
import { geminiInteractionCitations } from "./gemini-citations.ts"
import { nativeDeferredToolProtocol } from "../deferred-tool-loading.ts"
import {
  GeminiIncompleteStreamError,
  GeminiProtocolError,
} from "./gemini-transport.ts"
import {
  type ModelContentBlock,
  type ModelRequest,
  type ModelResponse,
  ModelStopReason,
  type ModelStreamEvent,
  type ModelUsage,
} from "../models/model.ts"
import { modelImageOutput } from "../models/model-image-output.ts"
import {
  modelNativeItems,
  modelNativeResponseMetadata,
} from "../models/model-native.ts"

type StreamStep = {
  value: Record<string, JsonValue>
  closed: boolean
  arguments?: string
  partIndex?: number
}

export class GeminiInteractionFailedError extends Error {
  status: string

  constructor(status: string) {
    super(`Gemini Interactions ended with status ${status}.`)
    this.status = status
  }
}

// Decode the current step-based protocol, not the historical content.* stream.
// A step.stop closes JSON, but only a terminal interaction + valid EOF commits
// calls. This prevents a truncated/failed parallel batch from running tools.
// https://ai.google.dev/static/api/interactions.openapi.json
export function createGeminiInteractionOutput(
  request: ModelRequest,
  itemId: string,
) {
  const steps: StreamStep[] = []
  let metadata: JsonObject = {}
  let status: string | undefined
  let terminal = false
  let done = false
  let usage: ModelUsage | undefined
  const customKeys = new Map(
    request.tools.flatMap((tool) =>
      tool.kind === "custom" && tool.customInputFallbackKey !== undefined
        ? [[tool.name, tool.customInputFallbackKey] as const]
        : [],
    ),
  )
  return {
    get usage() {
      return usage
    },
    get responseId() {
      return typeof metadata.id === "string" ? metadata.id : undefined
    },
    accept(payload: unknown): ModelStreamEvent[] {
      if (payload === "[DONE]") {
        if (done || !terminal)
          throw new GeminiIncompleteStreamError(
            "Interactions stream ended before a terminal status.",
          )
        done = true
        return []
      }
      if (!isJsonObject(payload) || typeof payload.event_type !== "string")
        throw new GeminiProtocolError("Invalid Interactions event.")
      const interaction = isJsonObject(payload.interaction)
        ? payload.interaction
        : undefined
      const sample =
        interaction?.usage ??
        payload.usage ??
        (isJsonObject(payload.metadata)
          ? payload.metadata.total_usage
          : undefined)
      if (!terminal && sample !== undefined) {
        usage = interactionUsage(sample)
        request.onUsageSnapshot?.(usage)
      }
      if (request.signal?.aborted) return []
      if (done || terminal)
        throw new GeminiProtocolError(
          "Interactions returned data after completion.",
        )
      if (
        payload.event_type === "interaction.created" ||
        payload.event_type === "interaction.completed"
      ) {
        if (
          interaction === undefined ||
          typeof interaction.id !== "string" ||
          !interaction.id ||
          typeof interaction.status !== "string"
        )
          throw new GeminiProtocolError("Invalid Interactions lifecycle event.")
        if (metadata.id !== undefined && metadata.id !== interaction.id)
          throw new GeminiProtocolError(
            "Interactions response identity changed.",
          )
        if (
          status !== undefined &&
          status !== "in_progress" &&
          status !== interaction.status
        )
          throw new GeminiProtocolError("Interactions terminal status changed.")
        if (
          payload.event_type === "interaction.created" &&
          (metadata.id !== undefined ||
            steps.length > 0 ||
            interaction.status !== "in_progress")
        )
          throw new GeminiProtocolError(
            "Unexpected Interactions creation event.",
          )
        if (interaction.steps !== undefined) {
          if (
            !Array.isArray(interaction.steps) ||
            !interaction.steps.every(isJsonObject)
          )
            throw new GeminiProtocolError(
              "Invalid terminal Interactions steps.",
            )
          if (steps.length === 0) {
            for (const value of interaction.steps)
              steps.push({ value, closed: true })
          } else if (
            !isDeepStrictEqual(
              interaction.steps,
              steps.map((step) => completedStep(step)),
            )
          )
            throw new GeminiProtocolError(
              "Terminal Interactions steps disagree with the stream.",
            )
        }
        const {
          steps: _steps,
          input: _input,
          system_instruction: _system,
          tools: _tools,
          response_format: _format,
          ...envelope
        } = interaction
        metadata = { ...metadata, ...envelope }
        status = interaction.status
        terminal = payload.event_type === "interaction.completed"
        if (terminal && status === "in_progress")
          throw new GeminiProtocolError(
            "Completed Interactions event is still in progress.",
          )
        return []
      }
      if (payload.event_type === "interaction.status_update") {
        if (
          typeof payload.interaction_id !== "string" ||
          typeof payload.status !== "string" ||
          (metadata.id !== undefined &&
            metadata.id !== payload.interaction_id) ||
          (status !== undefined && status !== "in_progress")
        )
          throw new GeminiProtocolError("Invalid Interactions status update.")
        status = payload.status
        metadata = {
          ...metadata,
          id: payload.interaction_id,
          status,
          ...(payload.continuation_token === undefined
            ? {}
            : { continuation_token: payload.continuation_token }),
        }
        return []
      }
      if (status !== undefined && status !== "in_progress")
        throw new GeminiProtocolError(
          "Interactions emitted a step after its terminal status.",
        )
      const index = payload.index
      if (
        typeof index !== "number" ||
        !Number.isSafeInteger(index) ||
        index < 0
      )
        throw new GeminiProtocolError("Invalid Interactions step index.")
      if (payload.event_type === "step.start") {
        if (
          index !== steps.length ||
          !isJsonObject(payload.step) ||
          typeof payload.step.type !== "string"
        )
          throw new GeminiProtocolError(
            "Invalid or duplicate Interactions step start.",
          )
        const value = structuredClone(payload.step)
        if (
          ![
            "model_output",
            "thought",
            "function_call",
            ...hostedSteps,
          ].includes(value.type as string)
        )
          throw new GeminiProtocolError(
            `Unsupported Interactions step: ${value.type}.`,
          )
        const partIndex = steps.filter(
          (step) => step.value.type === value.type,
        ).length
        steps.push({ value, closed: false, partIndex })
        const tool = interactionHostedTool(value, index, false)
        return tool === undefined ? [] : [{ type: "hosted_tool", tool }]
      }
      const step = steps[index]
      if (step === undefined || step.closed)
        throw new GeminiProtocolError(
          "Interactions step is missing or already closed.",
        )
      if (payload.event_type === "step.stop") {
        step.closed = true
        const tool = interactionHostedTool(step.value, index, true)
        return tool === undefined ? [] : [{ type: "hosted_tool", tool }]
      }
      if (payload.event_type !== "step.delta" || !isJsonObject(payload.delta))
        throw new GeminiProtocolError(
          `Unsupported Interactions event: ${payload.event_type}.`,
        )
      const delta = payload.delta
      const value = step.value
      if (value.type === "function_call" && delta.type === "arguments_delta") {
        if (typeof delta.arguments !== "string")
          throw new GeminiProtocolError("Invalid function argument delta.")
        step.arguments = (step.arguments ?? "") + delta.arguments
        return []
      }
      if (value.type === "thought" && delta.type === "thought_signature") {
        if (typeof delta.signature !== "string")
          throw new GeminiProtocolError("Invalid thought signature.")
        value.signature = String(value.signature ?? "") + delta.signature
        return []
      }
      if (value.type === "thought" && delta.type === "thought_summary") {
        if (
          !isJsonObject(delta.content) ||
          delta.content.type !== "text" ||
          typeof delta.content.text !== "string"
        )
          throw new GeminiProtocolError(
            "Unsupported Interactions thought summary.",
          )
        value.summary = [...contentArray(value.summary), delta.content]
        return [
          {
            type: "reasoning_delta",
            text: delta.content.text,
            format: "summary",
            partIndex: step.partIndex ?? 0,
            ...(request.streamOutputItems ? { itemId } : {}),
          },
        ]
      }
      if (
        value.type === "model_output" &&
        (delta.type === "text" || delta.type === "text_annotation_delta")
      ) {
        const content = contentArray(value.content)
        let part = content.at(-1)
        if (part === undefined || part.type === "image") {
          part = { type: "text", text: "" }
          content.push(part)
        }
        if (part.type !== "text" || typeof part.text !== "string")
          throw new GeminiProtocolError(
            "Unsupported Interactions output content.",
          )
        value.content = content
        if (delta.type === "text_annotation_delta") {
          if (!Array.isArray(delta.annotations))
            throw new GeminiProtocolError("Invalid Interactions annotations.")
          part.annotations = [
            ...(Array.isArray(part.annotations) ? part.annotations : []),
            ...delta.annotations,
          ]
          return []
        }
        if (typeof delta.text !== "string")
          throw new GeminiProtocolError("Invalid Interactions text delta.")
        part.text += delta.text
        return [
          {
            type: "delta",
            text: delta.text,
            partIndex:
              steps
                .slice(0, index + 1)
                .reduce(
                  (count, candidate) =>
                    count +
                    (candidate.value.type === "model_output"
                      ? interactionTextGroups(
                          contentArray(candidate.value.content),
                        )
                      : 0),
                  0,
                ) - 1,
            ...(request.streamOutputItems ? { itemId } : {}),
          },
        ]
      }
      if (value.type === "model_output" && delta.type === "image") {
        value.content = [...contentArray(value.content), delta]
        return []
      }
      if (
        hostedSteps.includes(String(value.type)) &&
        delta.type === value.type
      ) {
        // Hosted steps are provider data, never authority to execute local tools.
        mergeHostedDelta(value, delta)
        const tool = interactionHostedTool(value, index, false)
        return tool === undefined ? [] : [{ type: "hosted_tool", tool }]
      }
      throw new GeminiProtocolError(
        `Unsupported Interactions delta: ${delta.type}.`,
      )
    },
    finish(): ModelResponse {
      if (!terminal || status === undefined || status === "in_progress")
        throw new GeminiIncompleteStreamError(
          "Interactions stream ended without completion.",
        )
      if (status === "failed" || status === "cancelled")
        throw new GeminiInteractionFailedError(status)
      if (
        status !== "completed" &&
        status !== "requires_action" &&
        status !== "incomplete"
      )
        throw new GeminiProtocolError(
          `Interactions ended with status ${status}.`,
        )
      const incomplete = status === "incomplete"
      if (!incomplete && steps.some((step) => !step.closed))
        throw new GeminiIncompleteStreamError(
          "Interactions ended with an open step.",
        )
      let incompleteToolCalls = false
      const content: ModelContentBlock[] = []
      const native: JsonObject[] = []
      const callIds = new Set<string>()
      for (const [index, step] of steps.entries()) {
        if (step.value.type === "function_call" && incomplete) {
          incompleteToolCalls = true
          continue
        }
        // Unclosed opaque thoughts are not safe continuation material.
        if (step.value.type === "thought" && !step.closed) continue
        const value = completedStep(step)
        if (value.type === "model_output" || value.type === "thought") {
          const parts = contentArray(
            value.type === "thought" ? value.summary : value.content,
          )
          if (value.type === "thought") {
            if (
              parts.some(
                (part) => part.type !== "text" || typeof part.text !== "string",
              )
            )
              throw new GeminiProtocolError(
                "Unsupported Interactions thought summary.",
              )
            if (
              value.signature !== undefined &&
              typeof value.signature !== "string"
            )
              throw new GeminiProtocolError(
                "Invalid Interactions thought signature.",
              )
            content.push({
              type: "reasoning",
              text: parts.map((part) => part.text).join(""),
              format: "summary",
            })
          } else {
            let textParts: JsonObject[] = []
            const flushText = () => {
              const annotations = geminiInteractionCitations(textParts)
              content.push({
                type: "text",
                text: textParts.map((part) => part.text).join(""),
                ...(annotations.length === 0 ? {} : { annotations }),
              })
              textParts = []
            }
            for (const part of parts) {
              if (part.type === "text" && typeof part.text === "string")
                textParts.push(part)
              else if (part.type === "image") {
                if (textParts.length > 0) flushText()
                content.push(
                  modelImageOutput(
                    GeminiProtocolError,
                    part.data,
                    part.mime_type,
                  ),
                )
              } else
                throw new GeminiProtocolError(
                  "Unsupported Interactions generated content.",
                )
            }
            if (textParts.length > 0 || parts.length === 0) flushText()
          }
        } else if (value.type === "function_call") {
          if (
            typeof value.id !== "string" ||
            !value.id ||
            callIds.has(value.id) ||
            typeof value.name !== "string" ||
            !value.name ||
            !isJsonObject(value.arguments)
          )
            throw new GeminiProtocolError(
              "Invalid or duplicate Interactions function call.",
            )
          callIds.add(value.id)
          const key = customKeys.get(value.name)
          const args = value.arguments
          if (key !== undefined && typeof args[key] !== "string")
            throw new GeminiProtocolError("Invalid custom function input.")
          content.push({
            type: "tool_call",
            id: value.id,
            name: value.name,
            input: key === undefined ? args : (args[key] as string),
            ...(value.name === "tool_search" &&
            nativeDeferredToolProtocol(request) === "gemini"
              ? { toolKind: "tool_search" as const }
              : {}),
            ...(key === undefined
              ? {}
              : { toolKind: "custom", customInputFallbackKey: key }),
          })
        } else {
          const tool = interactionHostedTool(value, index, step.closed)
          if (tool === undefined)
            throw new GeminiProtocolError(
              `Unsupported Interactions output: ${value.type}.`,
            )
          content.push(tool)
        }
        native.push(value)
      }
      if (status === "requires_action" && callIds.size === 0)
        throw new GeminiProtocolError(
          "Interactions requires action without a function call.",
        )
      return {
        stopReason: incomplete
          ? ModelStopReason.Length
          : callIds.size > 0
            ? ModelStopReason.ToolUse
            : ModelStopReason.EndTurn,
        rawStopReason: status,
        content,
        native: modelNativeItems(request, "gemini_interactions", native),
        nativeMetadata: modelNativeResponseMetadata(
          request,
          "gemini_interactions",
          metadata,
        ),
        ...(typeof metadata.id === "string"
          ? { providerResponseId: metadata.id }
          : {}),
        ...(usage === undefined ? {} : { usage }),
        ...(incomplete ? { lengthReason: "output" } : {}),
        ...(incompleteToolCalls ? { incompleteToolCalls: true } : {}),
      }
    },
  }
}

function interactionHostedTool(
  value: JsonObject,
  index: number,
  closed: boolean,
): HostedToolBlock | undefined {
  const type = String(value.type)
  if (!hostedSteps.includes(type)) return undefined
  const kind: HostedToolBlock["kind"] = type.startsWith("google_search")
    ? "web_search"
    : type.startsWith("url_context")
      ? "web_fetch"
      : type.startsWith("file_search")
        ? "file_search"
        : type.startsWith("code_execution")
          ? "code_execution"
          : type.startsWith("mcp_server")
            ? "mcp"
            : "lookup"
  const id = value.call_id ?? value.id
  const input = isJsonObject(value.arguments) ? value.arguments : {}
  const result = value.result
  const sourceCode =
    kind === "code_execution" && typeof input.code === "string"
      ? input.code
      : undefined
  const resultItems = Array.isArray(result) ? result : [result]
  const detail = [
    sourceCode === undefined ? input.code : undefined,
    ...resultItems.flatMap((item) =>
      isJsonObject(item)
        ? [item.text ?? item.url ?? item.uri ?? item.output]
        : [item],
    ),
  ]
    .filter(
      (item): item is string => typeof item === "string" && item.length > 0,
    )
    .join("\n")
  const rawLabel = input.queries ?? input.urls ?? input.query ?? value.name
  const label = Array.isArray(rawLabel)
    ? rawLabel
        .filter((item): item is string => typeof item === "string")
        .join(", ")
    : rawLabel
  return {
    type: "hosted_tool",
    id: typeof id === "string" && id.length > 0 ? id : `step-${index}`,
    kind,
    status:
      value.is_error === true
        ? "failed"
        : closed && type.endsWith("_result")
          ? "completed"
          : "running",
    ...(typeof label === "string" && label.length > 0 ? { label } : {}),
    ...(detail ? { detail } : {}),
    ...(sourceCode ? { sourceCode } : {}),
  }
}

function mergeHostedDelta(
  value: Record<string, JsonValue>,
  delta: JsonObject,
): void {
  for (const [key, next] of Object.entries(delta)) {
    const previous = value[key]
    if (key === "name" || key === "server_name") {
      if (
        typeof next !== "string" ||
        (previous !== undefined && previous !== "" && previous !== next)
      )
        throw new GeminiProtocolError("Hosted tool identity changed.")
      value[key] = next
    } else if (key === "arguments" && isJsonObject(next)) {
      const args = isJsonObject(previous) ? previous : {}
      const merged = { ...args, ...next }
      // These are typed deltas, not JSON patches: code streams as text and
      // retrieval arguments stream as lists. MCP's arbitrary JSON stays opaque.
      if (value.type === "code_execution_call") {
        if (next.code !== undefined) {
          if (
            typeof next.code !== "string" ||
            (args.code !== undefined && typeof args.code !== "string")
          )
            throw new GeminiProtocolError("Invalid hosted code delta.")
          merged.code = (args.code ?? "") + next.code
        }
        if (
          next.language !== undefined &&
          args.language !== undefined &&
          args.language !== next.language
        )
          throw new GeminiProtocolError("Hosted code language changed.")
      } else {
        const listKey =
          value.type === "url_context_call"
            ? "urls"
            : value.type === "google_search_call" ||
                value.type === "google_maps_call"
              ? "queries"
              : undefined
        if (listKey !== undefined && next[listKey] !== undefined) {
          const before = args[listKey] ?? []
          const after = next[listKey]
          if (!Array.isArray(before) || !Array.isArray(after))
            throw new GeminiProtocolError("Invalid hosted retrieval delta.")
          merged[listKey] = [...before, ...after]
        }
      }
      value.arguments = merged
    } else if (key === "result" || key === "signature") {
      value[key] =
        Array.isArray(previous) && Array.isArray(next)
          ? [...previous, ...next]
          : typeof previous === "string" && typeof next === "string"
            ? previous + next
            : isJsonObject(previous) && isJsonObject(next)
              ? { ...previous, ...next }
              : next
    } else value[key] = next
  }
}

function contentArray(value: unknown): Record<string, JsonValue>[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every(isJsonObject))
    throw new GeminiProtocolError("Invalid Interactions content array.")
  return value
}

function interactionTextGroups(parts: readonly JsonObject[]): number {
  if (parts.length === 0) return 1
  return parts.filter(
    (part, index) => part.type === "text" && parts[index - 1]?.type !== "text",
  ).length
}

function completedStep(step: StreamStep): JsonObject {
  if (step.arguments === undefined) return step.value
  const args: unknown = JSON.parse(step.arguments)
  if (!isJsonObject(args))
    throw new GeminiProtocolError("Function arguments must be an object.")
  return { ...step.value, arguments: args }
}

function interactionUsage(value: unknown): ModelUsage {
  if (!isJsonObject(value))
    throw new GeminiProtocolError("Invalid Interactions usage.")
  const counts = [
    "total_input_tokens",
    "total_output_tokens",
    "total_thought_tokens",
    "total_tokens",
    "total_cached_tokens",
  ] as const
  for (const key of counts)
    if (
      value[key] !== undefined &&
      (typeof value[key] !== "number" ||
        !Number.isSafeInteger(value[key]) ||
        value[key] < 0)
    )
      throw new GeminiProtocolError("Invalid Interactions token count.")
  const input = value.total_input_tokens as number | undefined
  const output = value.total_output_tokens as number | undefined
  const thoughts = value.total_thought_tokens as number | undefined
  const total = value.total_tokens as number | undefined
  const cached = value.total_cached_tokens as number | undefined
  return {
    ...(input === undefined ? {} : { inputTokens: input }),
    ...(output === undefined && thoughts === undefined
      ? {}
      : { outputTokens: (output ?? 0) + (thoughts ?? 0) }),
    ...(total === undefined ? {} : { activeContextTokens: total }),
    ...(cached === undefined ? {} : { cacheReadInputTokens: cached }),
  }
}

const hostedSteps = [
  "google_search_call",
  "google_search_result",
  "url_context_call",
  "url_context_result",
  "file_search_call",
  "file_search_result",
  "code_execution_call",
  "code_execution_result",
  "google_maps_call",
  "google_maps_result",
  "mcp_server_tool_call",
  "mcp_server_tool_result",
]
