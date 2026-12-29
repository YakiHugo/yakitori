import { randomUUID } from "node:crypto"
import { inspectImageBytes } from "../../kernel/image-metadata.ts"
import {
  isJsonObject,
  type JsonObject,
  type JsonValue,
} from "../../kernel/index.ts"
import type { HostedToolBlock } from "../../protocol/hosted-tool.ts"
import {
  AssetMediaError,
  MediaBudgetError,
  prepareProviderMedia,
} from "../models/asset-media.ts"
import { createGeminiGrounding } from "./gemini-citations.ts"
import { supportsGeminiToolImages } from "./gemini-models.ts"
import {
  GeminiIncompleteStreamError,
  GeminiProtocolError,
  geminiSse,
  readGeminiError,
} from "./gemini-transport.ts"
import {
  JsonRequestBudgetError,
  jsonRequestByteLength,
} from "../models/json-request-budget.ts"
import {
  flattenModelSystem,
  type ModelContentBlock,
  type ModelFailureStage,
  type ModelImageBlock,
  type ModelMessage,
  type ModelRequest,
  ModelStopReason,
  type ModelStreamEvent,
  type ModelUsage,
  requireModelDocumentData,
  requireModelImageData,
  requireModelVideoData,
  type StreamFn,
} from "../models/model.ts"
import { cleanModelTextStream } from "../models/model-control-tokens.ts"
import {
  failureKindForStatus,
  modelFailureFromUnknown,
  providerErrorMessage,
} from "../models/model-failure.ts"
import { groupModelResponses } from "../models/model-history.ts"
import { modelImageOutput } from "../models/model-image-output.ts"
import {
  ModelHistoryScopeError,
  modelNativeItems,
  modelNativeResponseMetadata,
  portableModelContent,
  replayModelNativeItems,
  validateModelHistoryScope,
} from "../models/model-native.ts"
import {
  applyModelRequestControls,
  ModelRequestControlsError,
  validateModelRequestControls,
} from "../models/model-request-controls.ts"
import {
  GEMINI_INLINE_REQUEST_MAX_BYTES,
  supportsGeminiToolPdf,
  supportsGeminiUserPdf,
} from "../models/native-pdf-capabilities.ts"
import { prepareModelImage, validateModelImage } from "../models/prepare-model-image.ts"
import { parseRetryAfterMs } from "../models/retry-after.ts"

export type GeminiProviderOptions = Readonly<{
  apiKey: string
  model: string
  baseURL: string
  fetchFn?: typeof fetch
}>

type GeminiContent = { role: "user" | "model"; parts: JsonObject[] }
// Local resource policy, not a claim resolving Google's conflicting 20 MB image
// guide and 100 MB general file-input guidance. Other protocols are unchanged.
const GEMINI_IMAGE_REQUEST_SAFETY_BYTES = 20_000_000
class GeminiImageRequestSizeError extends MediaBudgetError {
  constructor() {
    super(
      "Image request was not sent: exceeds Yakitori's conservative 20 MB local request budget. Send fewer images, crop or export a smaller copy, or reduce other request content; originals have not been changed.",
    )
  }
}

class GeminiInlineRequestSizeError extends Error {
  constructor() {
    super(
      "The Gemini request exceeds the 100 MB inline limit. Retry with fewer PDF pages, smaller attachments or less request content.",
    )
  }
}

// GenerateContent owns complete parts, unlike OpenAI argument deltas. Keep each
// returned part intact: signatures can be attached even to an empty text part.
// https://ai.google.dev/gemini-api/docs/generate-content/thought-signatures
export function createGeminiProvider(options: GeminiProviderOptions): StreamFn {
  return (request) => cleanModelTextStream(streamGemini(options, request))
}

async function* streamGemini(
  options: GeminiProviderOptions,
  request: ModelRequest,
): AsyncGenerator<ModelStreamEvent> {
  if (request.signal?.aborted) {
    yield { type: "cancelled" }
    return
  }
  let stage: ModelFailureStage = "request_build"
  let errorPayload: unknown
  let usage: ModelUsage | undefined
  let response: Response | undefined
  let providerRequestId: string | undefined
  let providerResponseId: string | undefined
  try {
    validateModelHistoryScope(request, "gemini_generate_content")
    validateModelRequestControls(request, "gemini_generate_content")
    if (request.compaction !== undefined && request.compaction !== "local")
      throw new GeminiProtocolError(
        "Gemini does not support remote compaction.",
      )
    const model = request.target.model || options.model
    const modelId = model.replace(/^models\//, "")
    if (!/^[a-zA-Z0-9._-]+$/.test(modelId))
      throw new GeminiProtocolError("Invalid Gemini model ID.")
    const nativeImagePreparation =
      URL.parse(options.baseURL)?.href.replace(/\/$/, "") ===
      "https://generativelanguage.googleapis.com/v1beta"
    const imageCount = request.messages.reduce(
      (count, message) =>
        count +
        (message.role === "user" || message.role === "tool"
          ? message.content.filter((block) => block.type === "image").length
          : 0),
      0,
    )
    const hasVideo = request.messages.some(
      (message) =>
        message.role === "user" &&
        message.content.some((block) => block.type === "video"),
    )
    const preserveImages =
      nativeImagePreparation &&
      !hasVideo &&
      imageCount > 0 &&
      !request.messages.some(
        (message) =>
          (message.role === "user" || message.role === "tool") &&
          message.content.some((block) => block.type === "document"),
      )
    if (preserveImages && imageCount > 3600)
      throw new MediaBudgetError(
        "Images were not sent: GenerateContent supports at most 3600 image occurrences per request. Send fewer images; originals have not been changed.",
      )
    const system = flattenModelSystem(request.system)
    const customKeys = new Map(
      request.tools.flatMap((tool) => {
        if (tool.kind !== "custom") return []
        if (tool.customInputFallbackKey === undefined)
          throw new GeminiProtocolError("Custom tools require a JSON fallback.")
        return [[tool.name, tool.customInputFallbackKey] as const]
      }),
    )
    // One candidate is the API default; Gemini 3+ rejects candidateCount.
    // https://ai.google.dev/gemini-api/docs/whats-new-gemini-3.6
    const generationConfig: Record<string, JsonValue> = {}
    if (request.maxOutputTokens !== undefined)
      generationConfig.maxOutputTokens = request.maxOutputTokens
    if (request.target.effort !== undefined) {
      if (!["minimal", "low", "medium", "high"].includes(request.target.effort))
        throw new GeminiProtocolError("Unsupported Gemini thinking level.")
      generationConfig.thinkingConfig = { thinkingLevel: request.target.effort }
    }
    const url = new URL(
      `${options.baseURL.replace(/\/$/, "")}/models/${modelId}:streamGenerateContent`,
    )
    url.searchParams.set("alt", "sse")
    if (request.parallelToolCalls === false)
      throw new ModelRequestControlsError(
        "GenerateContent cannot guarantee serial function calls.",
      )
    if (request.outputFormat !== undefined) {
      generationConfig.responseMimeType = "application/json"
      generationConfig.responseJsonSchema = request.outputFormat.schema
    }
    const buildBody = (messages: readonly ModelMessage[]) =>
      applyModelRequestControls(request, "gemini_generate_content", {
        contents: toGeminiContents(
          messages,
          request.target.provider,
          request.continuationScope,
          model,
        ),
        ...(request.toolChoice === undefined
          ? {}
          : {
              toolConfig: {
                functionCallingConfig:
                  typeof request.toolChoice === "object"
                    ? {
                        mode: "ANY",
                        allowedFunctionNames: [request.toolChoice.name],
                      }
                    : {
                        mode:
                          request.toolChoice === "required"
                            ? "ANY"
                            : request.toolChoice.toUpperCase(),
                      },
              },
            }),
        ...(system === ""
          ? {}
          : { systemInstruction: { parts: [{ text: system }] } }),
        generationConfig,
        ...(request.tools.length === 0
          ? {}
          : {
              tools: [
                {
                  functionDeclarations: request.tools.map((tool) => ({
                    name: tool.name,
                    description: tool.description,
                    parametersJsonSchema: tool.inputSchema,
                  })),
                },
              ],
            }),
      })
    let preparedBytes = 0
    if (preserveImages) {
      // Use the actual serializer with empty PNG placeholders. Every image
      // occurrence contributes its base64 bytes and MIME-length delta later.
      // This rejects large text/tools before reading assets or encoding images.
      const placeholders = request.messages.map(
        (message): ModelMessage =>
          message.role === "user" || message.role === "tool"
            ? {
                ...message,
                content: message.content.map((block) => {
                  if (block.type === "video")
                    throw new Error("Video in an image-only request.")
                  return block.type === "image"
                    ? {
                        type: "image",
                        mediaType: "image/png" as const,
                        data: "",
                      }
                    : block
                }),
              }
            : message,
      )
      const size = jsonRequestByteLength(
        buildBody(placeholders),
        GEMINI_IMAGE_REQUEST_SAFETY_BYTES,
      )
      if (size === undefined) throw new GeminiImageRequestSizeError()
      preparedBytes = size
    }
    const media = await prepareProviderMedia(request, {
      inlineImageUrls: true,
      inlineDocumentUrls: true,
      ...(nativeImagePreparation
        ? { inlineVideoLimit: GEMINI_INLINE_REQUEST_MAX_BYTES }
        : {}),
      ...(nativeImagePreparation
        ? {
            prepareImage: async (
              bytes: Buffer,
              image: ModelImageBlock,
            ): Promise<ModelImageBlock> => {
              if (!preserveImages)
                return prepareModelImage(
                  bytes,
                  image.detail ?? "high",
                  request.signal,
                )
              const metadata = inspectImageBytes(bytes)
              preparedBytes +=
                4 * Math.ceil(bytes.length / 3) +
                metadata.mediaType.length -
                "image/png".length
              if (preparedBytes > GEMINI_IMAGE_REQUEST_SAFETY_BYTES)
                throw new GeminiImageRequestSizeError()
              await validateModelImage(bytes, request.signal)
              return {
                type: "image",
                mediaType: metadata.mediaType,
                detail: image.detail ?? "high",
                data: bytes.toString("base64"),
              }
            },
          }
        : {}),
    })
    const requestBody = buildBody(media.messages)
    if (
      preserveImages &&
      jsonRequestByteLength(requestBody, GEMINI_IMAGE_REQUEST_SAFETY_BYTES) ===
        undefined
    )
      throw new GeminiImageRequestSizeError()
    const body = JSON.stringify(requestBody)
    // Check the complete serialized UTF-8 request, including text, tools and
    // base64 expansion. Per-document raw limits alone do not bound this body.
    if (
      (hasVideo ||
        request.messages.some(
          (message) =>
            ((message.role === "tool" && supportsGeminiToolPdf(model)) ||
              (message.role === "user" && supportsGeminiUserPdf(model))) &&
            message.content.some((block) => block.type === "document"),
        )) &&
      Buffer.byteLength(body, "utf8") > GEMINI_INLINE_REQUEST_MAX_BYTES
    )
      throw new GeminiInlineRequestSizeError()
    stage = "connect"
    response = await (options.fetchFn ?? fetch)(url, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        ...(options.apiKey ? { "x-goog-api-key": options.apiKey } : {}),
      },
      body,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    })
    stage = "response_headers"
    providerRequestId = response.headers.get("x-request-id") ?? undefined
    if (!response.ok) {
      errorPayload = await readGeminiError(response)
      throw new Error("Gemini HTTP request failed.")
    }
    if (
      !response.headers
        .get("content-type")
        ?.toLowerCase()
        .startsWith("text/event-stream") ||
      response.body === null
    )
      throw new GeminiProtocolError("Gemini did not return an SSE body.")
    stage = "response_body"
    const content: ModelContentBlock[] = []
    const nativeParts: JsonObject[] = []
    const grounding = createGeminiGrounding()
    let responseMetadata: JsonObject = {}
    let candidateMetadata: JsonObject = {}
    const ids = new Set<string>()
    const itemId = `gemini_${randomUUID()}`
    let codeToolId: string | undefined
    let groundingTool: HostedToolBlock | undefined
    const urlContextTools = new Map<string, HostedToolBlock>()
    let finishReason: string | undefined
    let blocked = false
    for await (const payload of geminiSse(response.body)) {
      if (request.signal?.aborted) {
        yield { type: "cancelled", ...(usage === undefined ? {} : { usage }) }
        return
      }
      if (!isJsonObject(payload))
        throw new GeminiProtocolError("Invalid Gemini response.")
      if (payload.error !== undefined) {
        // API status errors inside a successful SSE connection are still errors.
        const error = payload.error
        const status =
          isJsonObject(error) && typeof error.code === "number"
            ? error.code
            : undefined
        yield {
          type: "failure",
          failure: modelFailureFromUnknown(error, {
            provider: request.target.provider,
            wireApi: "gemini_generate_content",
            stage: "model_event",
            fallbackMessage: "Gemini returned a stream error.",
            kind: failureKindForStatus(status),
            providerMessage: providerErrorMessage(error),
            ...(isJsonObject(error) && typeof error.status === "string"
              ? { providerCode: error.status }
              : {}),
            ...(status === undefined ? {} : { status }),
          }),
          ...(usage === undefined ? {} : { usage }),
        }
        return
      }
      const { candidates: _candidates, ...metadata } = payload
      responseMetadata = { ...responseMetadata, ...metadata }
      if (payload.usageMetadata !== undefined) {
        usage = geminiUsage(payload.usageMetadata)
        request.onUsageSnapshot?.(usage)
      }
      if (typeof payload.responseId === "string")
        providerResponseId ??= payload.responseId
      if (
        isJsonObject(payload.promptFeedback) &&
        typeof payload.promptFeedback.blockReason === "string"
      ) {
        blocked = true
        finishReason = payload.promptFeedback.blockReason
      }
      if (payload.candidates === undefined) continue
      if (!Array.isArray(payload.candidates) || payload.candidates.length > 1)
        throw new GeminiProtocolError("Invalid Gemini candidates.")
      for (const candidate of payload.candidates) {
        if (
          !isJsonObject(candidate) ||
          (candidate.index !== undefined && candidate.index !== 0) ||
          finishReason !== undefined
        )
          throw new GeminiProtocolError("Unexpected Gemini candidate.")
        const { content: _content, ...metadata } = candidate
        candidateMetadata = { ...candidateMetadata, ...metadata }
        const firstPart = nativeParts.length
        if (candidate.content !== undefined) {
          if (
            !isJsonObject(candidate.content) ||
            (candidate.content.role !== undefined &&
              candidate.content.role !== "model") ||
            !Array.isArray(candidate.content.parts)
          )
            throw new GeminiProtocolError("Invalid Gemini content.")
          for (const part of candidate.content.parts) {
            if (
              !isJsonObject(part) ||
              (part.thoughtSignature !== undefined &&
                typeof part.thoughtSignature !== "string") ||
              (part.thought !== undefined &&
                typeof part.thought !== "boolean") ||
              part.fileData !== undefined
            )
              throw new GeminiProtocolError(
                "Invalid or unsupported Gemini part.",
              )
            nativeParts.push(part)
            const metadata = {
              gemini: {
                provider: request.target.provider,
                model,
                ...(request.continuationScope === undefined
                  ? {}
                  : { scope: request.continuationScope }),
                part,
              },
            }
            if (
              typeof part.text === "string" &&
              part.functionCall === undefined
            ) {
              const type = part.thought === true ? "reasoning" : "text"
              const previous = content.at(-1)
              const continuation = previous?.type === type
              if (type === "text")
                grounding.noteTextPart(
                  nativeParts.length - 1,
                  continuation ? content.length - 1 : content.length,
                  continuation ? previous.text.length : 0,
                  part.text,
                )
              const partIndex =
                content.filter((block) => block.type === type).length -
                (continuation ? 1 : 0)
              if (
                continuation &&
                (previous.type === "text" || previous.type === "reasoning")
              ) {
                const owner = previous.providerMetadata?.gemini
                if (!isJsonObject(owner))
                  throw new GeminiProtocolError(
                    "Missing Gemini text provenance.",
                  )
                const priorParts = Array.isArray(owner.parts)
                  ? owner.parts
                  : [owner.part]
                if (!priorParts.every(isJsonObject))
                  throw new GeminiProtocolError(
                    "Invalid Gemini text provenance.",
                  )
                const { part: _part, parts: _parts, ...identity } = owner
                content[content.length - 1] = {
                  ...previous,
                  text: previous.text + part.text,
                  providerMetadata: {
                    gemini: { ...identity, parts: [...priorParts, part] },
                  },
                }
              } else
                content.push({
                  type,
                  text: part.text,
                  ...(type === "reasoning"
                    ? { format: "summary" as const }
                    : {}),
                  providerMetadata: metadata,
                })
              if (part.text !== "")
                yield {
                  type: type === "text" ? "delta" : "reasoning_delta",
                  text: part.text,
                  partIndex,
                  ...(type === "reasoning"
                    ? { format: "summary" as const }
                    : {}),
                  ...(request.streamOutputItems ? { itemId } : {}),
                }
            } else if (
              isJsonObject(part.functionCall) &&
              part.text === undefined
            ) {
              const call = part.functionCall
              if (
                typeof call.name !== "string" ||
                call.name === "" ||
                (call.args !== undefined && !isJsonObject(call.args)) ||
                (call.id !== undefined &&
                  (typeof call.id !== "string" || call.id === "")) ||
                call.partialArgs !== undefined ||
                call.willContinue !== undefined
              )
                throw new GeminiProtocolError(
                  "Invalid or partial Gemini function call.",
                )
              const id =
                typeof call.id === "string"
                  ? call.id
                  : `gemini_call_${randomUUID()}`
              if (ids.has(id))
                throw new GeminiProtocolError("Duplicate Gemini call ID.")
              ids.add(id)
              const args = call.args ?? {}
              const key = customKeys.get(call.name)
              if (key !== undefined && typeof args[key] !== "string")
                throw new GeminiProtocolError("Invalid custom function input.")
              content.push({
                type: "tool_call",
                id,
                name: call.name,
                input: key === undefined ? args : (args[key] as string),
                ...(key === undefined
                  ? {}
                  : { toolKind: "custom", customInputFallbackKey: key }),
                providerMetadata: metadata,
              })
            } else if (isJsonObject(part.inlineData)) {
              if (part.thought !== true)
                content.push(
                  modelImageOutput(
                    GeminiProtocolError,
                    part.inlineData.data,
                    part.inlineData.mimeType,
                  ),
                )
            } else if (isJsonObject(part.executableCode)) {
              const code = part.executableCode.code
              codeToolId = `code-${nativeParts.length}`
              const tool: HostedToolBlock = {
                type: "hosted_tool",
                id: codeToolId,
                kind: "code_execution",
                status: "running",
                ...(typeof code === "string" && code !== ""
                  ? { sourceCode: code }
                  : {}),
              }
              content.push(tool)
              yield { type: "hosted_tool", tool }
            } else if (isJsonObject(part.codeExecutionResult)) {
              const result = part.codeExecutionResult
              const previous = content.findLast(
                (block) =>
                  block.type === "hosted_tool" && block.id === codeToolId,
              )
              const sourceCode =
                previous?.type === "hosted_tool"
                  ? previous.sourceCode
                  : undefined
              const detail =
                typeof result.output === "string" ? result.output : undefined
              const tool: HostedToolBlock = {
                type: "hosted_tool",
                id: codeToolId ?? `code-${nativeParts.length}`,
                kind: "code_execution",
                status:
                  typeof result.outcome === "string" &&
                  result.outcome !== "OUTCOME_OK"
                    ? "failed"
                    : "completed",
                ...(detail ? { detail } : {}),
                ...(sourceCode ? { sourceCode } : {}),
              }
              codeToolId = undefined
              content.push(tool)
              yield { type: "hosted_tool", tool }
            } else if (
              isJsonObject(part.toolCall) ||
              isJsonObject(part.toolResponse)
            ) {
              const result = isJsonObject(part.toolResponse)
              const value = result ? part.toolResponse : part.toolCall
              if (!isJsonObject(value))
                throw new GeminiProtocolError(
                  "Invalid Gemini hosted tool part.",
                )
              const name = value.toolType ?? value.name
              const tool: HostedToolBlock = {
                type: "hosted_tool",
                id:
                  typeof value.id === "string" && value.id !== ""
                    ? value.id
                    : `tool-${nativeParts.length}`,
                kind: "lookup",
                status: result ? "completed" : "running",
                ...(typeof name === "string" && name !== ""
                  ? { label: name }
                  : {}),
              }
              content.push(tool)
              yield { type: "hosted_tool", tool }
            } else if (typeof part.thoughtSignature === "string") {
            } else {
              // Audio/video, generated images, and built-in tools need explicit
              // canonical support; do not silently report a successful response.
              throw new GeminiProtocolError("Unsupported Gemini output part.")
            }
          }
        }
        grounding.accept(
          candidate.groundingMetadata,
          firstPart,
          nativeParts.length - firstPart,
        )
        if (isJsonObject(candidate.groundingMetadata)) {
          const queries = candidate.groundingMetadata.webSearchQueries
          if (Array.isArray(queries)) {
            const label = queries
              .filter(
                (value): value is string =>
                  typeof value === "string" && value !== "",
              )
              .join(", ")
            if (label !== "" && label !== groundingTool?.label) {
              groundingTool = {
                type: "hosted_tool",
                id: "grounding-search",
                kind: "web_search",
                status: "completed",
                label,
              }
              yield { type: "hosted_tool", tool: groundingTool }
            }
          }
        }
        if (
          isJsonObject(candidate.urlContextMetadata) &&
          Array.isArray(candidate.urlContextMetadata.urlMetadata)
        ) {
          for (const result of candidate.urlContextMetadata.urlMetadata) {
            if (
              !isJsonObject(result) ||
              typeof result.retrievedUrl !== "string" ||
              result.retrievedUrl.length === 0 ||
              typeof result.urlRetrievalStatus !== "string"
            )
              continue
            const url = result.retrievedUrl
            const before = urlContextTools.get(url)
            const resultStatus = result.urlRetrievalStatus
            const tool: HostedToolBlock = {
              type: "hosted_tool",
              id: before?.id ?? `url-context-${urlContextTools.size}`,
              kind: "web_fetch",
              status:
                resultStatus === "URL_RETRIEVAL_STATUS_SUCCESS"
                  ? "completed"
                  : resultStatus === "URL_RETRIEVAL_STATUS_UNSPECIFIED"
                    ? "running"
                    : "failed",
              label: url,
              ...(resultStatus === "URL_RETRIEVAL_STATUS_SUCCESS" ||
              resultStatus === "URL_RETRIEVAL_STATUS_UNSPECIFIED"
                ? {}
                : {
                    detail: resultStatus
                      .replace(/^URL_RETRIEVAL_STATUS_/u, "")
                      .toLowerCase(),
                  }),
            }
            if (before?.status === tool.status && before.detail === tool.detail)
              continue
            urlContextTools.set(url, tool)
            yield { type: "hosted_tool", tool }
          }
        }
        if (candidate.finishReason !== undefined) {
          if (
            typeof candidate.finishReason !== "string" ||
            candidate.finishReason === "FINISH_REASON_UNSPECIFIED"
          )
            throw new GeminiProtocolError("Invalid Gemini finish reason.")
          finishReason = candidate.finishReason
        }
      }
    }
    if (request.signal?.aborted) {
      yield { type: "cancelled", ...(usage === undefined ? {} : { usage }) }
      return
    }
    if (finishReason === undefined)
      throw new GeminiIncompleteStreamError(
        "Gemini stream ended without completion.",
      )
    const filtered =
      blocked ||
      [
        "SAFETY",
        "RECITATION",
        "BLOCKLIST",
        "PROHIBITED_CONTENT",
        "SPII",
        "IMAGE_SAFETY",
        "IMAGE_PROHIBITED_CONTENT",
        "IMAGE_RECITATION",
      ].includes(finishReason)
    if (!filtered && !["STOP", "MAX_TOKENS"].includes(finishReason))
      throw new GeminiProtocolError(
        "Gemini could not complete a valid response.",
      )
    grounding.annotate(content)
    if (groundingTool !== undefined) content.push(groundingTool)
    content.push(...urlContextTools.values())
    // Only a natural completed response may execute functions. A truncated or
    // filtered response never commits a possibly incomplete tool batch.
    const incompleteToolCalls =
      finishReason !== "STOP" &&
      content.some((block) => block.type === "tool_call")
    const completed = incompleteToolCalls
      ? content.filter((block) => block.type !== "tool_call")
      : content
    const stopReason = filtered
      ? ModelStopReason.ContentFilter
      : finishReason === "MAX_TOKENS"
        ? ModelStopReason.Length
        : completed.some((block) => block.type === "tool_call")
          ? ModelStopReason.ToolUse
          : ModelStopReason.EndTurn
    const native = modelNativeItems(
      request,
      "gemini_generate_content",
      incompleteToolCalls
        ? nativeParts.filter((part) => part.functionCall === undefined)
        : nativeParts,
    )
    if (
      request.streamOutputItems &&
      (completed.length > 0 || native.length > 0)
    )
      yield { type: "output_item", itemId, content: completed, native }
    yield {
      type: "response",
      response: {
        stopReason,
        rawStopReason: finishReason,
        content: completed,
        native,
        nativeMetadata: modelNativeResponseMetadata(
          request,
          "gemini_generate_content",
          { ...responseMetadata, candidates: [candidateMetadata] },
        ),
        ...(providerResponseId === undefined ? {} : { providerResponseId }),
        ...(finishReason === "MAX_TOKENS" ? { lengthReason: "output" } : {}),
        ...(incompleteToolCalls ? { incompleteToolCalls: true } : {}),
        ...(usage === undefined ? {} : { usage }),
        ...(providerRequestId === undefined ? {} : { providerRequestId }),
      },
    }
  } catch (error) {
    if (request.signal?.aborted) {
      yield { type: "cancelled", ...(usage === undefined ? {} : { usage }) }
      return
    }
    if (
      error instanceof JsonRequestBudgetError ||
      error instanceof GeminiInlineRequestSizeError ||
      error instanceof ModelRequestControlsError ||
      error instanceof ModelHistoryScopeError ||
      error instanceof AssetMediaError
    ) {
      yield {
        type: "failure",
        failure: {
          provider: request.target.provider,
          wireApi: "gemini_generate_content",
          stage: "request_build",
          kind: "invalid_request",
          message: error.message,
          ...(error instanceof ModelHistoryScopeError ||
          error instanceof MediaBudgetError
            ? { providerCode: error.code }
            : {}),
        },
      }
      return
    }
    const status =
      response !== undefined && !response.ok ? response.status : undefined
    const retryAfterMs = parseRetryAfterMs(response?.headers)
    yield {
      type: "failure",
      failure: modelFailureFromUnknown(error, {
        provider: request.target.provider,
        wireApi: "gemini_generate_content",
        stage: error instanceof SyntaxError ? "sse_decode" : stage,
        fallbackMessage: "Gemini request failed.",
        kind:
          status !== undefined
            ? failureKindForStatus(status)
            : error instanceof GeminiProtocolError ||
                error instanceof SyntaxError
              ? "protocol_error"
              : error instanceof GeminiIncompleteStreamError
                ? "stream_disconnected"
                : stage === "connect"
                  ? "connection_failed"
                  : "stream_disconnected",
        ...(status === undefined ? {} : { status }),
        providerMessage: providerErrorMessage(errorPayload),
        ...(isJsonObject(errorPayload) &&
        isJsonObject(errorPayload.error) &&
        typeof errorPayload.error.status === "string"
          ? { providerCode: errorPayload.error.status }
          : {}),
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        ...(providerRequestId === undefined ? {} : { providerRequestId }),
        ...(providerResponseId === undefined ? {} : { providerResponseId }),
      }),
      ...(usage === undefined ? {} : { usage }),
      cause: error,
    }
  }
}

export function toGeminiContents(
  messages: readonly ModelMessage[],
  provider: string,
  scope?: string,
  model?: string,
): GeminiContent[] {
  const contents: GeminiContent[] = []
  const calls = new Map<string, { name: string; id?: string }>()
  // GenerateContent documents nested multimodal function responses for Gemini 3.
  // Do not infer this capability for aliases or older/future model families.
  // https://ai.google.dev/gemini-api/docs/generate-content/function-calling#multimodal
  const nativeToolImages = supportsGeminiToolImages(model ?? "")
  const nativeToolPdfs = supportsGeminiToolPdf(model ?? "")
  let toolResultIndex = 0
  for (const message of groupModelResponses(messages)) {
    if (message.role === "tool") {
      const call = calls.get(message.toolCallId)
      if (call === undefined)
        throw new GeminiProtocolError("Unmatched Gemini tool result.")
      calls.delete(message.toolCallId)
      const resultIndex = toolResultIndex++
      const media: JsonObject[] = []
      let imageIndex = 0
      let pdfIndex = 0
      const fallbackImages: JsonObject[] = []
      const ordered = message.content.map((block, index): JsonValue => {
        if (block.type === "text") return { text: block.text }
        if (block.type === "document") {
          if (!nativeToolPdfs)
            return {
              text: `[Document ${block.name} was not sent: native PDF input is not enabled for Gemini.]`,
            }
          if (block.data === undefined)
            throw new GeminiProtocolError(
              "Model request contains an unresolved Session PDF.",
            )
          const displayName = `tool_${resultIndex}_pdf_${pdfIndex++}`
          media.push({
            inlineData: {
              mimeType: "application/pdf",
              displayName,
              data: block.data,
            },
          })
          return { $ref: displayName }
        }
        if (!nativeToolImages) {
          const label = `Image from tool ${call.name}, call ${message.toolCallId}, content part ${index + 1}`
          fallbackImages.push(
            { text: `[${label}]` },
            {
              inlineData: {
                mimeType: block.mediaType,
                data: requireModelImageData(block),
              },
            },
          )
          return { text: `[${label}; image follows the function response.]` }
        }
        if (
          block.mediaType !== "image/png" &&
          block.mediaType !== "image/jpeg" &&
          block.mediaType !== "image/webp"
        )
          throw new AssetMediaError(
            `Image was not sent: Yakitori's Gemini 3 function-response route accepts PNG, JPEG or WebP, not ${block.mediaType}. Export a supported copy; the original has not been changed.`,
          )
        const displayName = `tool_${resultIndex}_image_${imageIndex++}`
        media.push({
          inlineData: {
            mimeType: block.mediaType,
            displayName,
            data: requireModelImageData(block),
          },
        })
        return { $ref: displayName }
      })
      // Response JSON owns the ordered descriptors; binary parts are referenced
      // once at their source position, never promoted to user-authored text.
      const output = message.content.every((block) => block.type === "text")
        ? message.content.map((block) => block.text).join("\n")
        : ordered
      const parts: JsonObject[] = [
        {
          functionResponse: {
            ...call,
            response: message.isError ? { error: output } : { output },
            ...(media.length === 0 ? {} : { parts: media }),
          },
        },
        ...fallbackImages,
      ]
      const previous = contents.at(-1)
      // Parallel results must follow the entire model call batch together.
      if (
        previous?.role === "user" &&
        previous.parts.some((part) => part.functionResponse !== undefined)
      )
        previous.parts.push(...parts)
      else contents.push({ role: "user", parts })
    } else if (message.role === "assistant") {
      const parts: JsonObject[] = []
      const native = replayModelNativeItems(
        message,
        "gemini_generate_content",
        provider,
        scope,
        model,
      )
      let nativeCallIndex = 0
      for (const block of portableModelContent(message)) {
        const metadata = block.providerMetadata?.gemini
        const owned =
          isJsonObject(metadata) &&
          metadata.provider === provider &&
          scope !== undefined &&
          metadata.scope === scope &&
          metadata.model === model
            ? metadata
            : undefined
        const ownedPart = isJsonObject(owned?.part) ? owned.part : undefined
        if (block.type === "tool_call") {
          if (calls.has(block.id))
            throw new GeminiProtocolError("Duplicate tool history ID.")
          const input =
            block.toolKind === "custom" &&
            block.customInputFallbackKey !== undefined
              ? { [block.customInputFallbackKey]: block.input }
              : block.input
          if (!isJsonObject(input))
            throw new GeminiProtocolError(
              "Gemini function input must be an object.",
            )
          const nativeCall = (
            native?.filter((part) => part.functionCall !== undefined)[
              nativeCallIndex++
            ] ?? ownedPart
          )?.functionCall
          calls.set(block.id, {
            name: block.name,
            ...(isJsonObject(nativeCall) && typeof nativeCall.id === "string"
              ? { id: nativeCall.id }
              : {}),
          })
          // Google documents this sentinel for foreign function-call traces.
          // Never reuse a real signature across credential/model boundaries.
          parts.push(
            ownedPart ?? {
              functionCall: { name: block.name, args: input },
              thoughtSignature: "skip_thought_signature_validator",
            },
          )
        } else if (
          Array.isArray(owned?.parts) &&
          owned.parts.every(isJsonObject)
        )
          parts.push(...owned.parts)
        else if (ownedPart !== undefined) parts.push(ownedPart)
        else if (block.type === "text") parts.push({ text: block.text })
      }
      const replay = native ?? parts
      if (replay.length > 0) contents.push({ role: "model", parts: replay })
    } else {
      const parts: JsonObject[] = message.content.map((block) => {
        if (block.type === "video")
          return {
            inlineData: {
              mimeType: block.mediaType,
              data: requireModelVideoData(block),
            },
          }
        if (block.type === "text") return { text: block.text }
        if (block.type === "document") {
          if (!supportsGeminiUserPdf(model ?? ""))
            return {
              text: `[Document ${block.name} was not sent: native PDF input is not enabled for Gemini.]`,
            }
          return {
            inlineData: {
              mimeType: "application/pdf",
              data: requireModelDocumentData(block),
            },
          }
        }
        return {
          inlineData: {
            mimeType: block.mediaType,
            data: requireModelImageData(block),
          },
        }
      })
      // Later developer messages are history instructions, not the top-level
      // system prompt; retain their position rather than hoist across turns.
      if (message.role === "developer")
        parts.unshift({ text: "[Developer instruction]" })
      contents.push({ role: "user", parts })
    }
  }
  return contents
}

function geminiUsage(value: unknown): ModelUsage {
  if (!isJsonObject(value))
    throw new GeminiProtocolError("Invalid Gemini usage.")
  for (const key of [
    "promptTokenCount",
    "candidatesTokenCount",
    "thoughtsTokenCount",
    "totalTokenCount",
    "cachedContentTokenCount",
  ])
    if (
      value[key] !== undefined &&
      (typeof value[key] !== "number" ||
        !Number.isSafeInteger(value[key]) ||
        value[key] < 0)
    )
      throw new GeminiProtocolError("Invalid Gemini token count.")
  const prompt = value.promptTokenCount as number | undefined
  const output = value.candidatesTokenCount as number | undefined
  const thoughts = value.thoughtsTokenCount as number | undefined
  const total = value.totalTokenCount as number | undefined
  const cached = value.cachedContentTokenCount as number | undefined
  return {
    ...(prompt === undefined ? {} : { inputTokens: prompt }),
    ...(output === undefined && thoughts === undefined
      ? {}
      : { outputTokens: (output ?? 0) + (thoughts ?? 0) }),
    ...(total === undefined ? {} : { activeContextTokens: total }),
    ...(cached === undefined ? {} : { cacheReadInputTokens: cached }),
  }
}
