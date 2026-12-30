import OpenAI, { type ClientOptions, toFile } from "openai"
import type {
  CompactedResponse,
  Tool as OpenAITool,
  Response,
  ResponseCreateParamsStreaming,
  ResponseInput,
  ResponseInputContent,
  ResponseOutputMessage,
  ResponseOutputText,
} from "openai/resources/responses/responses"
import type { ReasoningEffort } from "openai/resources/shared"
import { isJsonObject, isJsonValue } from "../../kernel/index.ts"
import {
  AssetMediaError,
  MediaBudgetError,
  prepareProviderMedia,
  type ProviderFile,
} from "../models/asset-media.ts"
import { nativeDeferredToolProtocol } from "../deferred-tool-loading.ts"
import { JsonRequestBudgetError } from "../models/json-request-budget.ts"
import {
  flattenModelSystem,
  type ModelContentBlock,
  type ModelMessage,
  type ModelRequest,
  type ModelResponse,
  ModelStopReason,
  type ModelStreamEvent,
  type ModelStreamFailureEvent,
  requireModelDocumentData,
  requireModelImageData,
  type StreamFn,
} from "../models/model.ts"
import { resolveModelWireEffort } from "../models/model-catalog.ts"
import { openAICitations } from "../models/model-citations.ts"
import { cleanModelTextStream } from "../models/model-control-tokens.ts"
import {
  failureKindForStatus,
  modelFailureFromUnknown,
  providerErrorMessage,
} from "../models/model-failure.ts"
import { modelImageOutput } from "../models/model-image-output.ts"
import {
  ModelHistoryScopeError,
  modelNativeItems,
  modelNativeResponseMetadata,
  portableModelContent,
  projectCompactionSummary,
  replayModelNativeItems,
  validateModelHistoryScope,
} from "../models/model-native.ts"
import {
  applyModelRequestControls,
  ModelRequestControlsError,
  openAIToolChoice,
  validateModelRequestControls,
} from "../models/model-request-controls.ts"
import { createContainerImageReader } from "./openai-container-images.ts"
import {
  type OpenAIResponsesProfile,
  openAIResponsesProfile,
} from "./openai-responses-profiles.ts"
import { createOpenAIResponsesTransport } from "./openai-responses-transport.ts"
import { createFileUploadCache } from "../models/provider-file-cache.ts"
import { parseRetryAfterMs, parseShouldRetry } from "../models/retry-after.ts"

export type OpenAIProviderOptions = Readonly<{
  warmup?: boolean
  profile?: OpenAIResponsesProfile
  apiKey: string
  model: string
  client?: OpenAI
  // Compatible endpoints (e.g. xAI at https://api.x.ai/v1) override the default.
  baseURL?: string
  // Extra per-endpoint identity headers (e.g. chatgpt-account-id for the
  // codex ChatGPT backend).
  defaultHeaders?: Record<string, string | null>
  onResponseHeaders?: (headers: Headers) => void
  fetch?: ClientOptions["fetch"]
  fetchOptions?: ClientOptions["fetchOptions"]
}>

export function createOpenAIProvider(options: OpenAIProviderOptions): StreamFn {
  const client = openAIClient(options)
  return (request) =>
    streamOpenAI(
      client,
      options.model,
      request,
      options.onResponseHeaders,
      undefined,
      false,
      options.profile,
    )
}

// Opt-in API-only transport. Unsupported endpoints retain ordinary HTTP and
// expose no warmup capability; never probe subscription or compatible backends.
export function createOpenAITurnTransport(options: OpenAIProviderOptions) {
  const client = openAIClient(options)
  const profile = options.profile ?? openAIResponsesProfile
  const upload =
    URL.parse(client.baseURL)?.origin === "https://api.openai.com" &&
    profile.supportsFileUploads
      ? createFileUploadCache(
          async (document, bytes, signal) =>
            (
              await client.files.create(
                {
                  file: await toFile(bytes, document.name, {
                    type: document.mediaType,
                  }),
                  purpose: "user_data",
                },
                signal === undefined ? undefined : { signal },
              )
            ).id,
          (id) => client.files.delete(id),
        )
      : undefined
  const transport =
    options.warmup !== false &&
    profile.supportsWarmup?.(options.baseURL ?? client.baseURL)
      ? createOpenAIResponsesTransport(client)
      : undefined
  const stream: StreamFn = (request) =>
    streamOpenAI(
      client,
      options.model,
      request,
      options.onResponseHeaders,
      transport,
      false,
      profile,
      upload,
    )
  return {
    stream,
    ...(transport === undefined
      ? {}
      : {
          warmup: ((request) =>
            streamOpenAI(
              client,
              options.model,
              request,
              options.onResponseHeaders,
              transport,
              true,
              profile,
              upload,
            )) as StreamFn,
        }),
    async close() {
      const results = await Promise.allSettled([
        transport?.close(),
        upload?.close(),
      ])
      const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      )
      if (errors.length > 0)
        throw new AggregateError(
          errors,
          "Failed to close OpenAI Turn resources.",
        )
    },
  }
}

function openAIClient(options: OpenAIProviderOptions): OpenAI {
  // SDK-internal retries stay disabled: the model request runtime owns policy.
  return (
    options.client ??
    new OpenAI({
      apiKey: options.apiKey,
      baseURL: options.baseURL,
      defaultHeaders: options.defaultHeaders,
      fetch: options.fetch,
      fetchOptions: options.fetchOptions,
      maxRetries: 0,
    })
  )
}

function streamOpenAI(
  ...args: Parameters<typeof streamOpenAIWire>
): AsyncIterable<ModelStreamEvent> {
  return cleanModelTextStream(streamOpenAIWire(...args))
}

async function* streamOpenAIWire(
  client: OpenAI,
  defaultModel: string,
  request: ModelRequest,
  onResponseHeaders?: (headers: Headers) => void,
  transport?: ReturnType<typeof createOpenAIResponsesTransport>,
  warmup = false,
  profile: OpenAIResponsesProfile = openAIResponsesProfile,
  upload?: ReturnType<typeof createFileUploadCache>,
): AsyncGenerator<ModelStreamEvent> {
  if (request.signal?.aborted) {
    yield abortedResponse()
    return
  }

  let providerRequestId: string | undefined
  let failureStage: "connect" | "response_body" = "connect"
  let terminalUsage: ModelResponse["usage"]
  const containerImages =
    profile.useContainerImages && request.compaction === undefined
      ? createContainerImageReader(client, request.signal)
      : undefined
  let terminalEvent:
    | Extract<ModelStreamEvent, { type: "response" | "failure" }>
    | undefined
  try {
    validateModelHistoryScope(request, "openai_responses")
    validateModelRequestControls(request, "openai_responses")
    const model = request.target.model || defaultModel
    profile.validateRequest?.(request, model)
    const hostedVideo = request.messages.some(
      (message) =>
        message.role === "user" &&
        message.content.some((block) => block.type === "video"),
    )
    if (hostedVideo && warmup) return
    // https://developers.openai.com/api/docs/guides/tools-video-understanding
    // The hosted reader cannot share a request with client handoff tools.
    if (
      hostedVideo &&
      (!upload ||
        profile.id !== "openai" ||
        URL.parse(client.baseURL)?.href.replace(/\/$/, "") !==
          "https://api.openai.com/v1" ||
        model !== "gpt-6.3-astra" ||
        request.compaction !== undefined ||
        request.toolPolicy === "chat_only" ||
        request.tools.length > 0 ||
        request.providerOptions?.body.tools !== undefined)
    )
      throw new ModelRequestControlsError(
        "This request cannot use hosted video.",
      )
    const reasoningSummary = profile.includeReasoningSummary?.(
      client.baseURL ?? "https://api.openai.com",
    )
    const mediaPolicy = profile.prepareMedia?.({
      request,
      model,
      baseURL: client.baseURL,
    })
    const nativeDeferredLoading =
      profile.supportsNativeDeferredLoading &&
      nativeDeferredToolProtocol(request) === "openai"
    const customFallbackKeys = customFallbackKeysForRequest(
      request,
      nativeDeferredLoading,
    )
    const effort = resolveModelWireEffort(request.target, request.reasoning)
    const buildBody = (
      messages: readonly ModelMessage[],
      uploadedFiles: Awaited<
        ReturnType<typeof prepareProviderMedia>
      >["uploadedFiles"],
    ) => {
      let body: ResponseCreateParamsStreaming = {
        model: request.target.model || defaultModel,
        instructions: flattenModelSystem(request.system),
        input: [
          ...toOpenAIInput(
            messages,
            nativeDeferredLoading,
            request.target.provider,
            request.continuationScope,
            uploadedFiles,
            request.target.model || defaultModel,
          ),
          ...(request.compaction === "provider" &&
          profile.supportsRemoteCompaction === "stream"
            ? [{ type: "compaction_trigger" as const }]
            : []),
        ],
        tools: hostedVideo
          ? [
              {
                type: "video_read",
                execution: "server",
              } as unknown as OpenAITool,
            ]
          : toOpenAITools(request.tools, nativeDeferredLoading),
        ...(profile.omitParallelToolCalls
          ? {}
          : { parallel_tool_calls: request.parallelToolCalls ?? true }),
        ...(request.toolChoice === undefined
          ? {}
          : {
              tool_choice: openAIToolChoice(request) as NonNullable<
                ResponseCreateParamsStreaming["tool_choice"]
              >,
            }),
        ...(request.outputFormat === undefined
          ? {}
          : {
              text: {
                format: {
                  type: "json_schema" as const,
                  name: request.outputFormat.name,
                  schema: request.outputFormat.schema,
                  strict: request.outputFormat.strict ?? true,
                },
              },
            }),
        // The Codex subscription endpoint rejects max_output_tokens. Its
        // ResponsesApiRequest omits this API-only output control.
        ...(profile.omitMaxOutputTokens || request.maxOutputTokens === undefined
          ? {}
          : { max_output_tokens: request.maxOutputTokens }),
        ...(profile.omitStore ? {} : { store: false }),
        stream: true,
        ...(reasoningSummary
          ? { include: ["reasoning.encrypted_content" as const] }
          : {}),
        ...(request.cacheKey === undefined
          ? {}
          : { prompt_cache_key: request.cacheKey }),
        ...(effort === undefined && !reasoningSummary
          ? {}
          : {
              reasoning: {
                ...(effort === undefined
                  ? {}
                  : { effort: effort as ReasoningEffort }),
                ...(reasoningSummary ? { summary: "auto" as const } : {}),
              },
            }),
        // Speed tiers: only "fast" maps onto the wire ("priority"); anything
        // else falls through to the server default.
        ...(request.target.speed === "fast"
          ? { service_tier: "priority" as const }
          : {}),
      }
      body = applyModelRequestControls(request, "openai_responses", body)
      return profile.buildRequestBody?.(body, request) ?? body
    }
    const media = await prepareProviderMedia(request, {
      ...mediaPolicy?.prepare?.(buildBody),
      ...(upload === undefined
        ? {}
        : {
            ...(hostedVideo
              ? {
                  uploadVideo: (video: ProviderFile, bytes: Buffer) =>
                    upload(video, bytes, request.signal),
                }
              : {}),
            uploadDocument: (document, bytes) =>
              upload(document, bytes, request.signal),
          }),
    })
    if (
      request.compaction === "provider" &&
      profile.supportsRemoteCompaction !== "stream"
    ) {
      if (profile.supportsRemoteCompaction !== "api")
        throw new ModelRequestControlsError(
          "Public Responses compaction requires an API-key endpoint.",
        )
      const compactBody = applyModelRequestControls(
        request,
        "openai_responses",
        {
          model: request.target.model || defaultModel,
          instructions: flattenModelSystem(request.system),
          input: toOpenAIInput(
            media.messages,
            nativeDeferredLoading,
            request.target.provider,
            request.continuationScope,
            media.uploadedFiles,
            request.target.model || defaultModel,
          ),
          ...(request.cacheKey === undefined
            ? {}
            : { prompt_cache_key: request.cacheKey }),
        },
      )
      mediaPolicy?.validateBody?.(compactBody)
      const { data: compacted, response: compactResponse } =
        await client.responses
          .compact(
            compactBody,
            request.signal === undefined
              ? undefined
              : { signal: request.signal },
          )
          .withResponse()
      providerRequestId =
        compactResponse.headers.get("x-request-id") ?? undefined
      onResponseHeaders?.(compactResponse.headers)
      // /responses/compact returns the entire canonical window, including
      // retained user/tool items. Project only its opaque checkpoint; replay
      // the unpruned native window as the next input.
      const checkpoint = responsesCheckpoint(request, compacted.output)
      if (checkpoint === undefined)
        throw new OpenAIProtocolError(
          "Responses compaction returned no unique checkpoint.",
        )
      yield {
        type: "response",
        response: {
          ...responseResult(
            compacted as unknown as Response,
            ModelStopReason.EndTurn,
            [],
            profile,
          ),
          checkpoint,
          nativeMetadata: modelNativeResponseMetadata(
            request,
            "openai_responses",
            responseEnvelope(compacted),
          ),
          ...(providerRequestId === undefined ? {} : { providerRequestId }),
        },
      }
      return
    }
    const preparedBody = buildBody(media.messages, media.uploadedFiles)
    mediaPolicy?.validateBody?.(preparedBody)
    const body = profile.finalizeBody?.(preparedBody, request) ?? preparedBody
    request.onRequestTiming?.({
      requestedServiceTier: body.service_tier ?? null,
    })
    const warmed = warmup
      ? transport?.warmup(body, request.signal, request.continuationScope)
      : transport?.take(body, request.signal, request.continuationScope)
    if (warmup && warmed === undefined) return
    const stream =
      warmed ??
      (await (async () => {
        const pending = client.responses.create(
          body,
          request.signal === undefined ? undefined : { signal: request.signal },
        )
        const { data, response } = await pending.withResponse()
        request.onRequestTiming?.("headers")
        providerRequestId = response.headers.get("x-request-id") ?? undefined
        onResponseHeaders?.(response.headers)
        return data
      })())
    if (stream === undefined)
      throw new OpenAIProtocolError("OpenAI returned no response stream.")
    failureStage = "response_body"
    const completedItems = new Map<number, Response["output"][number]>()
    const startedItems = new Map<number, Response["output"][number]>()
    const rawReasoning = new Map<
      string,
      { outputIndex: number; parts: Map<number, string> }
    >()
    const fragments = new Map<
      string,
      {
        outputIndex: number
        type: "message" | "reasoning"
        parts: Map<
          number,
          {
            type: "text" | "reasoning" | "refusal"
            text: string
            annotations?: ResponseOutputText["annotations"]
          }
        >
      }
    >()
    let nextOutputIndex = 0
    let firstEvent = true
    for await (const event of stream) {
      if (firstEvent) {
        firstEvent = false
        request.onRequestTiming?.("firstEvent")
      }
      profile.validateStreamEvent?.(event)
      // Cancellation suppresses content, not accounting already delivered by
      // the provider. Tool completion may abort a queued warmup terminal event.
      // Never replace the first terminal sample with contradictory tail data.
      if (
        terminalEvent === undefined &&
        (event.type === "response.completed" ||
          event.type === "response.incomplete" ||
          event.type === "response.failed")
      ) {
        terminalUsage = responseResult(
          event.response,
          ModelStopReason.EndTurn,
          [],
          profile,
        ).usage
        if (terminalUsage !== undefined)
          request.onUsageSnapshot?.(terminalUsage)
      }
      if (request.signal?.aborted) {
        yield abortedResponse(terminalUsage)
        return
      }
      if (terminalEvent !== undefined)
        throw new OpenAIProtocolError(
          "OpenAI returned an event after its terminal response.",
        )
      // These are semantic payloads, not ignorable progress notifications.
      // Their asset contracts need dedicated IR support.
      if (event.type.startsWith("response.audio."))
        throw new OpenAIProtocolError(
          `Unsupported OpenAI content event: ${event.type}.`,
        )
      if (
        (event.type === "response.content_part.added" ||
          event.type === "response.content_part.done") &&
        !["output_text", "refusal", "summary_text", "reasoning_text"].includes(
          event.part.type,
        )
      )
        throw new OpenAIProtocolError(
          `Unsupported OpenAI content part: ${event.part.type}.`,
        )
      if (event.type === "response.output_item.added") {
        startedItems.set(event.output_index, event.item)
        const tool = responsesHostedTool(event.item)
        if (tool !== undefined) yield { type: "hosted_tool", tool }
        continue
      }
      if (event.type === "response.image_generation_call.partial_image") {
        if (
          typeof event.item_id !== "string" ||
          !Number.isSafeInteger(event.output_index) ||
          typeof event.partial_image_b64 !== "string"
        )
          throw new OpenAIProtocolError("Invalid OpenAI partial image event.")
        // Only the completed provider artifact belongs in the saved conversation.
        continue
      }
      if (
        event.type === "response.reasoning_text.delta" ||
        event.type === "response.reasoning_text.done" ||
        ((event.type === "response.content_part.added" ||
          event.type === "response.content_part.done") &&
          event.part.type === "reasoning_text")
      ) {
        const received =
          event.type === "response.reasoning_text.delta"
            ? event.delta
            : event.type === "response.reasoning_text.done"
              ? event.text
              : "text" in event.part
                ? event.part.text
                : undefined
        if (
          typeof event.item_id !== "string" ||
          event.item_id.length === 0 ||
          !Number.isSafeInteger(event.output_index) ||
          event.output_index < 0 ||
          !Number.isSafeInteger(event.content_index) ||
          event.content_index < 0 ||
          typeof received !== "string"
        )
          throw new OpenAIProtocolError("Invalid OpenAI reasoning text event.")
        if (completedItems.has(event.output_index)) continue
        const fragment = rawReasoning.get(event.item_id) ?? {
          outputIndex: event.output_index,
          parts: new Map<number, string>(),
        }
        if (fragment.outputIndex !== event.output_index)
          throw new OpenAIProtocolError(
            "OpenAI reasoning output index changed.",
          )
        if (
          event.type === "response.content_part.added" &&
          fragment.parts.has(event.content_index)
        )
          continue
        const previous = fragment.parts.get(event.content_index) ?? ""
        const text =
          event.type === "response.reasoning_text.delta"
            ? previous + received
            : received
        fragment.parts.set(event.content_index, text)
        rawReasoning.set(event.item_id, fragment)
        if (text.startsWith(previous) && text.length > previous.length)
          yield {
            type: "reasoning_delta",
            format: "raw",
            text: text.slice(previous.length),
            partIndex: event.content_index,
            ...(request.streamOutputItems ? { itemId: event.item_id } : {}),
          }
        continue
      }
      if (
        event.type === "response.output_text.delta" ||
        event.type === "response.reasoning_summary_text.delta" ||
        event.type === "response.refusal.delta"
      ) {
        const reasoning = event.type === "response.reasoning_summary_text.delta"
        if (event.item_id !== undefined && event.output_index !== undefined) {
          const partIndex = reasoning
            ? event.summary_index
            : event.content_index
          const item = fragments.get(event.item_id) ?? {
            outputIndex: event.output_index,
            type: reasoning ? ("reasoning" as const) : ("message" as const),
            parts: new Map<
              number,
              {
                type: "text" | "reasoning" | "refusal"
                text: string
                annotations?: ResponseOutputText["annotations"]
              }
            >(),
          }
          item.parts.set(partIndex, {
            ...item.parts.get(partIndex),
            type: reasoning
              ? "reasoning"
              : event.type === "response.refusal.delta"
                ? "refusal"
                : "text",
            text: (item.parts.get(partIndex)?.text ?? "") + event.delta,
          })
          fragments.set(event.item_id, item)
        }
        const started =
          event.output_index === undefined
            ? undefined
            : startedItems.get(event.output_index)
        const purpose =
          started?.type === "message" &&
          (started.phase === "commentary" || started.phase === "final_answer")
            ? started.phase
            : undefined
        const partIndex = reasoning ? event.summary_index : event.content_index
        yield {
          type: reasoning ? "reasoning_delta" : "delta",
          text: event.delta,
          ...(partIndex === undefined ? {} : { partIndex }),
          ...(reasoning
            ? { format: "summary" as const }
            : purpose === undefined
              ? {}
              : { purpose }),
          ...(event.type === "response.refusal.delta" ? { refusal: true } : {}),
          ...(request.streamOutputItems && event.item_id !== undefined
            ? { itemId: event.item_id }
            : {}),
        }
        continue
      }
      if (event.type === "response.output_text.annotation.added") {
        if (!isJsonObject(event.annotation))
          throw new OpenAIProtocolError("Invalid OpenAI annotation.")
        const fragment = fragments.get(event.item_id) ?? {
          outputIndex: event.output_index,
          type: "message" as const,
          parts: new Map<
            number,
            {
              type: "text" | "reasoning" | "refusal"
              text: string
              annotations?: ResponseOutputText["annotations"]
            }
          >(),
        }
        const part = fragment.parts.get(event.content_index) ?? {
          type: "text" as const,
          text: "",
        }
        const annotations = [...(part.annotations ?? [])]
        if (
          !Number.isInteger(event.annotation_index) ||
          event.annotation_index < 0 ||
          event.annotation_index > annotations.length
        )
          throw new OpenAIProtocolError("Invalid OpenAI annotation index.")
        annotations[event.annotation_index] =
          event.annotation as unknown as ResponseOutputText["annotations"][number]
        fragment.parts.set(event.content_index, { ...part, annotations })
        fragments.set(event.item_id, fragment)
        continue
      }
      if (event.type === "response.output_item.done") {
        if (completedItems.has(event.output_index)) continue
        completedItems.set(event.output_index, event.item)
        const hosted = responsesHostedTool(event.item)
        if (hosted !== undefined) yield { type: "hosted_tool", tool: hosted }
        if (request.streamOutputItems && request.compaction === undefined) {
          // Preserve provider output order even when completed items arrive out of order.
          for (;;) {
            const item = completedItems.get(nextOutputIndex)
            if (
              item === undefined ||
              ("status" in item &&
                item.status !== undefined &&
                item.status !== "completed" &&
                !["failed", "interrupted"].includes(
                  responsesHostedTool(item)?.status ?? "",
                ))
            )
              break
            await containerImages?.load(item)
            const result = fromOpenAIOutput(
              [item],
              customFallbackKeys,
              request.target.provider,
              request.continuationScope,
              new Set([outputItemId(item)].filter((id) => id !== undefined)),
              rawReasoning,
              containerImages?.byItem,
            )
            if (result.incompleteToolCalls) break
            nextOutputIndex += 1
            if (result.replayOutput.length === 0 && result.content.length === 0)
              continue
            yield {
              type: "output_item",
              itemId: item.id ?? `output_${nextOutputIndex - 1}`,
              content: result.content,
              native: modelNativeItems(
                request,
                "openai_responses",
                result.replayOutput,
              ),
            }
          }
        }
        continue
      }
      if (
        event.type === "response.completed" ||
        event.type === "response.incomplete" ||
        event.type === "response.failed"
      ) {
        request.onRequestTiming?.("terminal")
        // Failed Responses envelopes may omit output and carry null usage.
        // Codex also sends completed items separately from terminal metadata.
        const terminalOutput = event.response.output ?? []
        if (warmup && terminalOutput.length !== 0)
          throw new OpenAIProtocolError(
            "Non-generating warmup unexpectedly produced output.",
          )
        // Codex sends completed items separately and may leave terminal
        // output empty. Preserve output_index order and merge by item id so
        // ordinary Responses endpoints cannot duplicate a tool side effect.
        const outputByIndex = new Map([...startedItems, ...completedItems])
        const completedIds = new Set(
          [...completedItems.values()]
            .filter(
              (item) =>
                !("status" in item) ||
                item.status === undefined ||
                item.status === "completed",
            )
            .flatMap((item) => {
              const id = outputItemId(item)
              return id === undefined ? [] : [id]
            }),
        )
        const authoritativeIds = new Set(
          [...completedItems.values(), ...terminalOutput].map(
            (item) => item.id,
          ),
        )
        for (const [index, item] of terminalOutput.entries()) {
          if (completedIds.has(outputItemId(item) ?? "")) continue
          const knownIndex = [...outputByIndex].find(
            ([, known]) => outputItemId(known) === outputItemId(item),
          )?.[0]
          const targetIndex =
            knownIndex ??
            (outputByIndex.has(index)
              ? Math.max(...outputByIndex.keys()) + 1
              : index)
          outputByIndex.set(targetIndex, item)
        }
        for (const [id, fragment] of fragments) {
          if (completedIds.has(id)) continue
          const item = outputByIndex.get(fragment.outputIndex)
          if (fragment.type === "reasoning") {
            const summary = new Map(
              (item?.type === "reasoning" ? item.summary : []).map(
                (part, index) => [index, part],
              ),
            )
            for (const [index, part] of fragment.parts) {
              if (authoritativeIds.has(id) && summary.get(index)?.text) continue
              summary.set(index, { type: "summary_text", text: part.text })
            }
            outputByIndex.set(fragment.outputIndex, {
              ...(item?.type === "reasoning"
                ? item
                : { id, type: "reasoning" as const }),
              summary: [...summary.entries()]
                .sort(([left], [right]) => left - right)
                .map(([, part]) => part),
            })
          } else {
            const content = new Map(
              (item?.type === "message" ? item.content : []).map(
                (part, index) => [index, part],
              ),
            )
            for (const [index, part] of fragment.parts) {
              const retained = content.get(index)
              if (
                authoritativeIds.has(id) &&
                (retained?.type === "output_text"
                  ? retained.text.length > 0
                  : (retained?.refusal.length ?? 0) > 0)
              )
                continue
              content.set(
                index,
                part.type === "refusal"
                  ? { type: "refusal", refusal: part.text }
                  : {
                      type: "output_text",
                      text: part.text,
                      annotations: part.annotations ?? [],
                      logprobs: [],
                    },
              )
            }
            outputByIndex.set(fragment.outputIndex, {
              ...(item?.type === "message"
                ? item
                : {
                    id,
                    type: "message" as const,
                    role: "assistant" as const,
                    status: "incomplete" as const,
                  }),
              content: [...content.entries()]
                .sort(([left], [right]) => left - right)
                .map(([, part]) => part),
            })
          }
        }
        for (const [id, fragment] of rawReasoning) {
          if (!outputByIndex.has(fragment.outputIndex))
            outputByIndex.set(fragment.outputIndex, {
              type: "reasoning",
              id,
              summary: [],
            })
        }
        const response = {
          ...event.response,
          output: [...outputByIndex.entries()]
            .sort(([left], [right]) => left - right)
            .map(([, item]) => item),
        }
        const failure = responseFailure(
          response,
          request.target.provider,
          profile,
        )
        if (failure !== undefined) {
          terminalEvent = failure
        } else {
          if (containerImages !== undefined)
            for (const item of response.output) await containerImages.load(item)
          terminalEvent = {
            type: "response",
            response: fromOpenAIResponse(
              response,
              customFallbackKeys,
              request.target.provider,
              request.continuationScope,
              request.target.model,
              completedIds,
              profile,
              rawReasoning,
              containerImages?.byItem,
            ),
          }
        }
        continue
      }
      if (event.type === "error") {
        const providerCode = event.code ?? "openai_error"
        yield {
          type: "failure",
          failure: modelFailureFromUnknown(undefined, {
            provider: request.target.provider,
            wireApi: "openai_responses",
            stage: "model_event",
            kind: failureKindForProviderCode(providerCode),
            providerCode,
            providerMessage: event.message,
            ...(providerRequestId === undefined ? {} : { providerRequestId }),
            fallbackMessage: "OpenAI request failed.",
          }),
        }
        return
      }
    }
    // Responses terminal events precede stream EOF. Validate the tail before
    // exposing success or a Length eligible for compaction retry.
    if (request.signal?.aborted) {
      yield abortedResponse(terminalUsage)
      return
    }
    if (profile.requireTerminalEvent && terminalEvent === undefined) {
      yield {
        type: "failure",
        failure: modelFailureFromUnknown(undefined, {
          provider: request.target.provider,
          wireApi: "openai_responses",
          stage: "response_body",
          kind: "stream_disconnected",
          fallbackMessage: "ChatGPT stream ended without a terminal response.",
        }),
        ...(terminalUsage === undefined ? {} : { usage: terminalUsage }),
      }
      return
    }
    if (terminalEvent !== undefined) {
      if (providerRequestId !== undefined) {
        if (terminalEvent.type === "response")
          terminalEvent = {
            ...terminalEvent,
            response: { ...terminalEvent.response, providerRequestId },
          }
        else
          terminalEvent = {
            ...terminalEvent,
            failure: { ...terminalEvent.failure, providerRequestId },
          }
      }
      yield terminalEvent
    }
  } catch (error) {
    if (request.signal?.aborted) {
      yield abortedResponse(terminalUsage)
      return
    }
    if (
      error instanceof AssetMediaError ||
      error instanceof JsonRequestBudgetError ||
      error instanceof ModelRequestControlsError ||
      error instanceof ModelHistoryScopeError
    ) {
      yield {
        type: "failure",
        failure: {
          kind: "invalid_request",
          stage: "request_build",
          provider: request.target.provider,
          wireApi: "openai_responses",
          message: error.message,
          ...(error instanceof ModelHistoryScopeError ||
          error instanceof MediaBudgetError
            ? { providerCode: error.code }
            : {}),
        },
      }
      return
    }
    yield {
      ...terminalFailure(
        terminalEvent !== undefined && !(error instanceof OpenAIProtocolError)
          ? new OpenAIProtocolError(
              "OpenAI stream failed after its terminal response.",
              { cause: error },
            )
          : error,
        request.target.provider,
        failureStage,
        providerRequestId,
        terminalEvent?.type === "response"
          ? terminalEvent.response.providerResponseId
          : terminalEvent?.failure.providerResponseId,
        profile,
      ),
      ...(terminalUsage === undefined ? {} : { usage: terminalUsage }),
    }
  }
}

function customFallbackKeysForRequest(
  request: ModelRequest,
  nativeDeferredLoading: boolean,
): ReadonlyMap<string, string> {
  const result = new Map<string, string>()
  for (const tool of request.tools) {
    if (
      tool.kind === "custom" &&
      tool.customInputFallbackKey !== undefined &&
      (!nativeDeferredLoading || tool.deferLoading !== true)
    ) {
      result.set(tool.name, tool.customInputFallbackKey)
    }
  }
  if (!nativeDeferredLoading) return result

  // Responses can call a custom tool loaded by an earlier tool_search_output
  // even after the live catalog changes. Interpret that call using the exact
  // historical definition that granted the capability on the wire.
  for (const message of request.messages) {
    if (message.role !== "tool" || message.toolSearch === undefined) continue
    for (const tool of message.toolSearch.tools) {
      if (tool.kind === "custom" && tool.customInputFallbackKey !== undefined) {
        result.set(tool.name, tool.customInputFallbackKey)
      }
    }
  }
  return result
}

export function toOpenAIInput(
  messages: readonly ModelMessage[],
  nativeDeferredLoading = true,
  provider = "openai",
  continuationScope?: string,
  uploadedFiles: ReadonlyMap<ProviderFile, string> = new Map(),
  model?: string,
): ResponseInput {
  const input: ResponseInput = []
  const customCallIds = new Set<string>()
  for (const entry of messages) {
    const message = projectCompactionSummary(entry)
    if (message.role === "compaction") {
      validateModelHistoryScope(
        {
          target: {
            provider,
            model: model ?? "",
            instructionProfileId: "native",
          },
          messages: [message],
          ...(continuationScope === undefined ? {} : { continuationScope }),
        },
        "openai_responses",
      )
      const native = replayModelNativeItems(
        message,
        "openai_responses",
        provider,
        continuationScope,
        model,
      )
      if (native === undefined)
        throw new ModelHistoryScopeError(
          "Opaque compaction has no replayable native window.",
        )
      input.push(...(native as unknown as ResponseInput))
      continue
    }
    if (message.role === "developer") {
      input.push({
        role: "developer",
        content: message.content.map((block) => block.text).join(""),
      })
      continue
    }
    if (message.role === "user") {
      input.push({
        role: "user",
        content: message.content.every((block) => block.type === "text")
          ? message.content.map((block) => block.text).join("")
          : message.content.map((block) => {
              if (block.type === "video") {
                const fileId = uploadedFiles.get(block)
                if (!fileId)
                  throw new AssetMediaError("Missing OpenAI video file ID.")
                return {
                  type: "input_video_reference",
                  execution: "server",
                  file_id: fileId,
                } as unknown as ResponseInputContent
              }
              if (block.type === "text")
                return { type: "input_text" as const, text: block.text }
              if (block.type === "image")
                return {
                  type: "input_image" as const,
                  detail: block.detail ?? "high",
                  image_url:
                    block.file && "url" in block.file
                      ? block.file.url
                      : `data:${block.mediaType};base64,${requireModelImageData(block)}`,
                }
              const fileId = uploadedFiles.get(block)
              return {
                type: "input_file" as const,
                filename: block.name,
                ...(fileId !== undefined
                  ? { file_id: fileId }
                  : "url" in block.file
                    ? { file_url: block.file.url }
                    : {
                        file_data: `data:application/pdf;base64,${requireModelDocumentData(block)}`,
                      }),
              }
            }),
      })
      continue
    }
    if (message.role === "tool") {
      if (nativeDeferredLoading && message.toolSearch !== undefined) {
        input.push({
          type: "tool_search_output",
          call_id: message.toolCallId,
          execution: "client",
          status: "completed",
          tools: message.toolSearch.tools.flatMap((tool) =>
            toOpenAITool(tool, true),
          ),
        })
        continue
      }
      const blocks = message.content.map((block) => {
        if (block.type === "text")
          return { type: "input_text" as const, text: block.text }
        if (block.type === "image")
          return {
            type: "input_image" as const,
            image_url:
              block.file && "url" in block.file
                ? block.file.url
                : `data:${block.mediaType};base64,${requireModelImageData(block)}`,
            detail: block.detail ?? ("high" as const),
          }
        const fileId = uploadedFiles.get(block)
        if (
          block.data === undefined &&
          !("url" in block.file) &&
          fileId === undefined
        )
          throw new Error("Unresolved document asset.")
        return {
          type: "input_file" as const,
          filename: block.name,
          ...(fileId !== undefined
            ? { file_id: fileId }
            : "url" in block.file
              ? { file_url: block.file.url }
              : { file_data: `data:application/pdf;base64,${block.data}` }),
        }
      })
      if (message.isError)
        blocks.unshift({ type: "input_text", text: "[tool_error]" })
      const output = blocks.every((block) => block.type === "input_text")
        ? blocks.map((block) => block.text).join("\n")
        : blocks
      input.push(
        customCallIds.has(message.toolCallId)
          ? {
              type: "custom_tool_call_output",
              call_id: message.toolCallId,
              output,
            }
          : {
              type: "function_call_output",
              call_id: message.toolCallId,
              output,
            },
      )
      continue
    }

    let text = ""
    let annotatedMessage: ResponseOutputMessage | undefined
    const flushText = () => {
      if (annotatedMessage !== undefined) {
        input.push(annotatedMessage)
        annotatedMessage = undefined
      }
      if (text.length > 0) input.push({ role: "assistant", content: text })
      text = ""
    }
    const native = replayModelNativeItems(
      message,
      "openai_responses",
      provider,
      continuationScope,
      model,
    )
    if (native !== undefined) {
      for (const item of native) {
        if (typeof item.type !== "string")
          throw new OpenAIProtocolError("Native Responses item has no type.")
        if (
          (item.type === "function_call" ||
            item.type === "custom_tool_call" ||
            (item.type === "tool_search_call" &&
              item.execution === "client")) &&
          item.status !== undefined &&
          item.status !== "completed"
        )
          continue
        if (item.type === "function_call") {
          try {
            JSON.parse(String(item.arguments))
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error
            continue
          }
        }
        if (
          item.type === "custom_tool_call" &&
          typeof item.call_id === "string"
        )
          customCallIds.add(item.call_id)
        input.push(item as unknown as ResponseInput[number])
      }
      continue
    }
    for (const block of portableModelContent(message)) {
      if (block.type === "reasoning") {
        flushText()
        const reasoning = toOpenAIReasoningItem(
          block,
          provider,
          continuationScope,
        )
        if (reasoning !== undefined) input.push(reasoning)
        continue
      }
      if (block.type === "text") {
        const metadata = block.providerMetadata?.openai
        const part = isJsonObject(metadata) ? metadata.part : undefined
        // Preserve citation offsets and message phase without joining adjacent
        // parts. Opaque file references stay with the account that issued them.
        if (
          isJsonObject(metadata) &&
          metadata.provider === provider &&
          continuationScope !== undefined &&
          metadata.scope === continuationScope &&
          typeof metadata.messageId === "string" &&
          isJsonObject(part) &&
          ((part.type === "output_text" &&
            part.text === block.text &&
            Array.isArray(part.annotations)) ||
            (part.type === "refusal" && part.refusal === block.text))
        ) {
          if (annotatedMessage?.id !== metadata.messageId) {
            flushText()
            annotatedMessage = {
              type: "message",
              role: "assistant",
              id: metadata.messageId,
              status:
                metadata.status === "incomplete" ? "incomplete" : "completed",
              content: [],
              ...(metadata.phase === "commentary" ||
              metadata.phase === "final_answer"
                ? { phase: metadata.phase }
                : {}),
            }
          }
          annotatedMessage.content.push(
            part as unknown as ResponseOutputMessage["content"][number],
          )
        } else {
          if (annotatedMessage !== undefined) flushText()
          text += block.text
        }
        continue
      }
      flushText()
      if (block.toolKind === "tool_search" && nativeDeferredLoading) {
        input.push({
          type: "tool_search_call",
          call_id: block.id,
          execution: "client",
          status: "completed",
          arguments: block.input,
        })
        continue
      }
      if (block.toolKind === "custom") {
        customCallIds.add(block.id)
        input.push({
          type: "custom_tool_call",
          call_id: block.id,
          name: block.name,
          input: customToolInput(block.input),
        })
        continue
      }
      input.push({
        type: "function_call",
        call_id: block.id,
        name: block.name,
        arguments: JSON.stringify(block.input),
      })
    }
    flushText()
  }
  return input
}

export function toOpenAITools(
  tools: ModelRequest["tools"],
  nativeDeferredLoading = true,
): OpenAITool[] {
  return tools.flatMap((tool) => {
    if (nativeDeferredLoading && tool.deferLoading === true) return []
    if (nativeDeferredLoading && tool.kind === "tool_search") {
      return [
        {
          type: "tool_search" as const,
          execution: "client" as const,
          description: tool.description,
          parameters: tool.inputSchema,
        },
      ]
    }
    return toOpenAITool(tool, false)
  })
}

function toOpenAITool(
  tool: ModelRequest["tools"][number],
  deferLoading: boolean,
): OpenAITool[] {
  if (tool.kind === "custom") {
    return [
      {
        type: "custom",
        name: tool.name,
        description: tool.description,
        ...(tool.inputFormat === undefined ? {} : { format: tool.inputFormat }),
        ...(deferLoading ? { defer_loading: true } : {}),
      },
    ]
  }
  return [
    {
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      strict: tool.strict ?? false,
      ...(deferLoading ? { defer_loading: true } : {}),
    },
  ]
}

export function fromOpenAIResponse(
  response: Response,
  customFallbackKeys: ReadonlyMap<string, string> = new Map(),
  provider = "openai",
  continuationScope?: string,
  model = response.model,
  completedItemIds: ReadonlySet<string> = new Set(),
  profile: OpenAIResponsesProfile = openAIResponsesProfile,
  rawReasoning?: ReadonlyMap<string, { parts: ReadonlyMap<number, string> }>,
  containerImages?: ReturnType<typeof createContainerImageReader>["byItem"],
): ModelResponse {
  if (response.status === "cancelled") {
    throw new OpenAIProtocolError(
      "Cancelled OpenAI responses are not successful results.",
    )
  }
  if (response.status === "failed" || response.error) {
    throw new Error(response.error?.message ?? "OpenAI response failed.")
  }
  if (response.status !== "completed" && response.status !== "incomplete")
    throw new OpenAIProtocolError(
      `Unsupported OpenAI response status: ${response.status ?? "missing"}.`,
    )
  const rawStopReason: string | undefined = response.incomplete_details?.reason
  let stopReason: ModelStopReason | undefined
  let lengthReason: ModelResponse["lengthReason"]
  if (response.status === "incomplete") {
    const limit =
      rawStopReason === undefined
        ? undefined
        : profile.lengthReason?.(rawStopReason)
    if (limit !== undefined || rawStopReason === "max_output_tokens") {
      stopReason = ModelStopReason.Length
      lengthReason = limit ?? "unknown"
    } else if (rawStopReason === "content_filter") {
      stopReason = ModelStopReason.ContentFilter
    } else {
      throw new OpenAIProtocolError(
        `OpenAI response was incomplete: ${rawStopReason ?? "unknown"}.`,
      )
    }
  }
  const result = fromOpenAIOutput(
    response.output.filter((item) => item.type !== "compaction"),
    customFallbackKeys,
    provider,
    continuationScope,
    response.status === "completed"
      ? new Set(
          response.output.flatMap((item) => {
            const id = outputItemId(item)
            return id === undefined ? [] : [id]
          }),
        )
      : completedItemIds,
    rawReasoning,
    containerImages,
  )
  if (
    result.incompleteToolCalls &&
    stopReason !== ModelStopReason.Length &&
    stopReason !== ModelStopReason.ContentFilter
  )
    throw new OpenAIProtocolError(
      "OpenAI returned incomplete tool arguments without a length or content filter stop.",
    )
  const refused = response.output.some(
    (item) =>
      item.type === "message" &&
      item.content.some((part) => part.type === "refusal"),
  )
  stopReason ??= refused
    ? ModelStopReason.ContentFilter
    : result.content.some((block) => block.type === "tool_call")
      ? ModelStopReason.ToolUse
      : ModelStopReason.EndTurn
  const checkpoint = responsesCheckpoint(
    {
      target: { provider, model, instructionProfileId: "native" },
      ...(continuationScope === undefined ? {} : { continuationScope }),
    },
    response.output,
  )
  return {
    ...responseResult(response, stopReason, result.content, profile),
    ...(checkpoint === undefined ? {} : { checkpoint }),
    nativeMetadata: modelNativeResponseMetadata(
      {
        target: { provider, model, instructionProfileId: "native" },
        ...(continuationScope === undefined ? {} : { continuationScope }),
      },
      "openai_responses",
      responseEnvelope(response),
    ),
    native: modelNativeItems(
      {
        target: {
          provider,
          model: model ?? "",
          instructionProfileId: "native",
        },
        ...(continuationScope === undefined ? {} : { continuationScope }),
      },
      "openai_responses",
      result.replayOutput,
    ),
    ...(rawStopReason === undefined
      ? refused
        ? { rawStopReason: "refusal" }
        : {}
      : { rawStopReason }),
    ...(lengthReason === undefined ? {} : { lengthReason }),
    ...(result.incompleteToolCalls ? { incompleteToolCalls: true } : {}),
  }
}

// Output is retained for replay separately. Compatible endpoints can also
// echo request bodies on both the streaming and compact response paths.
const responseBodyFields = new Set([
  "output",
  "output_text",
  "input",
  "instructions",
  "tools",
  "text",
  "prompt",
])

function responseEnvelope(response: Response | CompactedResponse) {
  const envelope = Object.fromEntries(
    Object.entries(response).filter(([key]) => !responseBodyFields.has(key)),
  )
  // Per-item attribution can repeat the entire conversation on every turn.
  const usage: unknown = envelope.usage
  if (usage && typeof usage === "object" && "attribution" in usage) {
    const { attribution: _attribution, ...totals } = usage
    envelope.usage = totals
  }
  return envelope
}

function responsesCheckpoint(
  request: Parameters<typeof modelNativeItems>[0],
  output: Response["output"],
): ModelResponse["checkpoint"] {
  const checkpoints = output.filter((item) => item.type === "compaction")
  if (checkpoints.length === 0) return undefined
  const [checkpoint] = checkpoints
  const scope = request.continuationScope
  if (checkpoints.length !== 1 || !checkpoint?.encrypted_content || !scope)
    throw new OpenAIProtocolError(
      "Native compaction requires one non-empty encrypted checkpoint and an account scope.",
    )
  return {
    role: "compaction",
    mode: "opaque",
    owner: {
      provider: request.target.provider,
      model: request.target.model,
      scope,
      wireApi: "openai_responses",
    },
    estimatedTokens: Math.ceil(
      Math.max(
        0,
        Math.floor((checkpoint.encrypted_content.length * 3) / 4) - 650,
      ) / 4,
    ),
    native: modelNativeItems(request, "openai_responses", output),
  }
}

function outputItemId(item: Response["output"][number]): string | undefined {
  return (
    item.id ?? ("call_id" in item ? (item.call_id ?? undefined) : undefined)
  )
}

function responsesHostedTool(
  item: Response["output"][number],
): HostedToolBlock | undefined {
  let kind: HostedToolBlock["kind"]
  let label: string | null | undefined
  let detail: string | null | undefined
  let sourceCode: string | null | undefined
  const rawStatus = "status" in item ? item.status : undefined
  let status: HostedToolBlock["status"] =
    rawStatus === undefined || rawStatus === "completed"
      ? "completed"
      : rawStatus === "failed"
        ? "failed"
        : rawStatus === "incomplete"
          ? "interrupted"
          : "running"
  switch (item.type) {
    case "web_search_call":
      kind =
        item.action?.type === "open_page" ||
        item.action?.type === "find_in_page"
          ? "web_fetch"
          : "web_search"
      if (item.action?.type === "search") {
        label = item.action.queries?.join(", ") || item.action.query
        detail = item.action.sources?.map(({ url }) => url).join("\n")
      } else if (item.action != null) label = item.action.url
      break
    case "file_search_call":
      kind = "file_search"
      label = item.queries?.join(", ")
      detail = item.results
        ?.flatMap(({ filename }) => (filename ? [filename] : []))
        .join("\n")
      break
    case "code_interpreter_call":
      kind = "code_execution"
      sourceCode = item.code
      detail = (item.outputs ?? [])
        .flatMap((output) => (output.type === "logs" ? [output.logs] : []))
        .join("\n\n")
      break
    case "image_generation_call":
      kind = "image_generation"
      break
    case "mcp_call":
      kind = "mcp"
      label = `${item.server_label} · ${item.name}`
      detail = item.error ?? item.output
      if (item.error) status = "failed"
      break
    case "mcp_list_tools":
      kind = "mcp"
      label = item.server_label
      break
    case "mcp_approval_request":
      kind = "mcp"
      label = `${item.server_label} · ${item.name}`
      detail = "The provider requested approval."
      status = "interrupted"
      break
    default:
      return undefined
  }
  if (typeof item.id !== "string" || item.id.length === 0)
    throw new OpenAIProtocolError("Hosted tool output is missing its item ID.")
  return {
    type: "hosted_tool",
    id: item.id,
    kind,
    status,
    ...(label ? { label } : {}),
    ...(detail ? { detail } : {}),
    ...(sourceCode ? { sourceCode } : {}),
  }
}

function fromOpenAIOutput(
  output: Response["output"],
  customFallbackKeys: ReadonlyMap<string, string>,
  provider: string,
  continuationScope: string | undefined,
  completedItemIds: ReadonlySet<string>,
  rawReasoning?: ReadonlyMap<string, { parts: ReadonlyMap<number, string> }>,
  containerImages?: ReturnType<typeof createContainerImageReader>["byItem"],
): {
  content: ModelContentBlock[]
  incompleteToolCalls: boolean
  replayOutput: Response["output"]
} {
  const content: ModelContentBlock[] = []
  const rejectedItems = new Set<Response["output"][number]>()
  let incompleteToolCalls = false
  for (const item of output) {
    // A subsequent turn uploads a fresh reference. Do not persist embedded
    // frames/audio or replay calls against a deleted, turn-scoped file ID.
    if (
      [
        "video_metadata_call",
        "video_metadata_call_output",
        "video_read_call",
        "video_read_call_output",
      ].includes(item.type)
    ) {
      rejectedItems.add(item)
      continue
    }
    if (
      item.type === "function_call" ||
      item.type === "custom_tool_call" ||
      item.type === "tool_search_call"
    ) {
      const status = "status" in item ? item.status : undefined
      if (
        (status !== undefined && status !== "completed") ||
        (status === undefined &&
          !completedItemIds.has(outputItemId(item) ?? ""))
      ) {
        rejectedItems.add(item)
        incompleteToolCalls = true
        continue
      }
    }
    if (item.type === "compaction")
      throw new OpenAIProtocolError(
        "Unexpected compaction in streamed model output.",
      )
    if (item.type === "reasoning") {
      const raw = new Map(rawReasoning?.get(item.id)?.parts)
      for (const [index, part] of (item.content ?? []).entries())
        if (part.text.length > 0 || !raw.has(index)) raw.set(index, part.text)
      const rawParts = [...raw.entries()].sort(
        ([left], [right]) => left - right,
      )
      const visible = [
        ...item.summary.map(({ text }) => ({
          text,
          format: "summary" as const,
        })),
        ...rawParts.map(([, text]) => ({
          text,
          format: "raw" as const,
        })),
      ]
      const parts = visible.some(({ text }) => text.length > 0)
        ? visible
        : [
            {
              text: "",
              format: item.encrypted_content
                ? ("redacted" as const)
                : ("summary" as const),
            },
          ]
      for (const [index, part] of parts.entries()) {
        content.push({
          type: "reasoning",
          ...part,
          ...(index === 0
            ? {
                providerMetadata: {
                  openai: {
                    provider,
                    ...(continuationScope === undefined
                      ? {}
                      : { scope: continuationScope }),
                    id: item.id,
                    ...(item.encrypted_content === undefined
                      ? {}
                      : { encryptedContent: item.encrypted_content }),
                    ...(item.status === undefined
                      ? {}
                      : { status: item.status }),
                  },
                },
              }
            : {}),
        })
      }
      continue
    }
    if (item.type === "message") {
      if (item.role !== "assistant")
        throw new OpenAIProtocolError(
          "Responses output message has a non-assistant role.",
        )
      const preserveParts =
        item.phase != null ||
        item.content.some(
          (part) =>
            part.type === "refusal" ||
            (part.type === "output_text" &&
              Array.isArray(part.annotations) &&
              part.annotations.length > 0),
        )
      for (const part of item.content) {
        if (part.type !== "output_text" && part.type !== "refusal")
          throw new OpenAIProtocolError("Unsupported OpenAI message content.")
        if (
          part.type === "output_text" &&
          part.annotations != null &&
          !Array.isArray(part.annotations)
        )
          throw new OpenAIProtocolError("Invalid OpenAI annotations.")
        const projected =
          part.type === "output_text"
            ? {
                type: part.type,
                text: part.text,
                annotations: part.annotations ?? [],
              }
            : { type: part.type, refusal: part.refusal }
        if (!isJsonObject(projected))
          throw new OpenAIProtocolError(
            "Invalid OpenAI message content metadata.",
          )
        const annotations =
          part.type === "output_text"
            ? openAICitations(part.annotations, part.text)
            : []
        content.push({
          type: "text",
          text: part.type === "output_text" ? part.text : part.refusal,
          ...(part.type === "refusal" ? { refusal: true } : {}),
          ...(annotations.length === 0 ? {} : { annotations }),
          ...(item.phase === "commentary" || item.phase === "final_answer"
            ? { purpose: item.phase }
            : {}),
          ...(preserveParts
            ? {
                providerMetadata: {
                  openai: {
                    provider,
                    ...(continuationScope === undefined
                      ? {}
                      : { scope: continuationScope }),
                    messageId: item.id,
                    status: item.status,
                    ...(item.phase == null ? {} : { phase: item.phase }),
                    part: projected,
                  },
                },
              }
            : {}),
        })
      }
      content.push(...(containerImages?.get(item.id) ?? []))
      continue
    }
    if (item.type === "custom_tool_call") {
      if (typeof item.input !== "string") {
        rejectedItems.add(item)
        incompleteToolCalls = true
        continue
      }
      const customInputFallbackKey = customFallbackKeys.get(item.name)
      content.push({
        type: "tool_call",
        id: item.call_id,
        name: item.name,
        input: item.input,
        toolKind: "custom",
        ...(customInputFallbackKey === undefined
          ? {}
          : { customInputFallbackKey }),
      })
      continue
    }
    if (item.type === "tool_search_call") {
      if (item.execution === "server") continue
      if (
        item.execution !== "client" ||
        item.call_id === null ||
        !isJsonValue(item.arguments)
      ) {
        throw new OpenAIProtocolError(
          "Unsupported or invalid server tool search output.",
        )
      }
      content.push({
        type: "tool_call",
        id: item.call_id,
        name: "tool_search",
        input: item.arguments,
        toolKind: "tool_search",
      })
      continue
    }
    const hosted = responsesHostedTool(item)
    if (hosted !== undefined) {
      content.push(hosted)
      if (item.type === "code_interpreter_call")
        content.push(...(containerImages?.get(item.id) ?? []))
      if (
        item.type === "image_generation_call" &&
        item.status === "completed" &&
        item.result
      )
        content.push(modelImageOutput(OpenAIProtocolError, item.result))
      continue
    }
    if (item.type === "tool_search_output") continue
    if (item.type !== "function_call")
      throw new OpenAIProtocolError(
        `Unsupported OpenAI output type: ${item.type}.`,
      )

    let parsed: unknown
    try {
      parsed = JSON.parse(item.arguments)
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      rejectedItems.add(item)
      incompleteToolCalls = true
      continue
    }
    if (!isJsonValue(parsed)) {
      rejectedItems.add(item)
      incompleteToolCalls = true
      continue
    }
    content.push({
      type: "tool_call",
      id: item.call_id,
      name: item.name,
      input: parsed,
    })
  }

  return {
    content,
    incompleteToolCalls,
    replayOutput: output.filter((item) => !rejectedItems.has(item)),
  }
}

function customToolInput(
  input: import("../../kernel/index.ts").JsonValue,
): string {
  if (typeof input === "string") return input
  return JSON.stringify(input)
}

function toOpenAIReasoningItem(
  block: Extract<ModelContentBlock, { readonly type: "reasoning" }>,
  provider: string,
  continuationScope?: string,
): ResponseInput[number] | undefined {
  const metadata = block.providerMetadata?.openai
  if (!isJsonObject(metadata) || typeof metadata.id !== "string") {
    return undefined
  }
  if (
    metadata.provider !== provider &&
    !(metadata.provider === undefined && provider === "openai")
  ) {
    return undefined
  }
  if (metadata.scope !== continuationScope) return undefined
  const encryptedContent = metadata.encryptedContent
  const status = metadata.status
  return {
    type: "reasoning",
    id: metadata.id,
    summary:
      block.text.length === 0 || block.format === "raw"
        ? []
        : [{ type: "summary_text", text: block.text }],
    ...(block.format === "raw" && block.text.length > 0
      ? { content: [{ type: "reasoning_text" as const, text: block.text }] }
      : {}),
    ...(typeof encryptedContent === "string"
      ? { encrypted_content: encryptedContent }
      : {}),
    ...(status === "in_progress" ||
    status === "completed" ||
    status === "incomplete"
      ? { status }
      : {}),
  }
}

function parseRolloutBudgetUnits(value: unknown): number {
  const units = typeof value === "number" ? value : Number.NaN
  if (!Number.isFinite(units) || units < 0) {
    throw new Error(
      "Provider rollout budget units must be finite and non-negative.",
    )
  }
  return units
}

function responseResult(
  response: Response,
  stopReason: ModelResponse["stopReason"],
  content: readonly ModelContentBlock[],
  profile: OpenAIResponsesProfile = openAIResponsesProfile,
): ModelResponse {
  return {
    stopReason,
    content,
    ...(response.usage == null
      ? {}
      : {
          usage: {
            ...("codex_rollout_budget_units" in response.usage &&
            response.usage.codex_rollout_budget_units != null
              ? {
                  rolloutBudgetUnits: parseRolloutBudgetUnits(
                    response.usage.codex_rollout_budget_units,
                  ),
                }
              : {}),
            inputTokens: response.usage.input_tokens,
            activeContextTokens: activeContextTokens(response.usage, profile),
            outputTokens: response.usage.output_tokens,
            ...((response.usage.input_tokens_details?.cached_tokens ?? 0) === 0
              ? {}
              : {
                  cacheReadInputTokens:
                    response.usage.input_tokens_details.cached_tokens,
                }),
            ...((response.usage.input_tokens_details?.cache_write_tokens ??
              0) === 0
              ? {}
              : {
                  cacheWriteInputTokens:
                    response.usage.input_tokens_details.cache_write_tokens,
                }),
          },
        }),
    providerResponseId: response.id,
  }
}

function responseFailure(
  response: Response,
  provider: string,
  profile: OpenAIResponsesProfile,
): ModelStreamFailureEvent | undefined {
  if (
    response.status !== "cancelled" &&
    response.status !== "failed" &&
    (response.error === null || response.error === undefined)
  ) {
    return undefined
  }
  const providerCode =
    response.error?.code ??
    (response.status === "cancelled"
      ? "response_cancelled"
      : "openai_incomplete")
  return {
    type: "failure",
    failure: modelFailureFromUnknown(undefined, {
      provider,
      wireApi: "openai_responses",
      stage: "model_event",
      kind: failureKindForProviderCode(providerCode),
      providerCode,
      providerResponseId: response.id,
      providerMessage: response.error?.message,
      fallbackMessage: "OpenAI request failed.",
    }),
    ...(response.usage == null
      ? {}
      : {
          usage: responseResult(response, ModelStopReason.EndTurn, [], profile)
            .usage,
        }),
  }
}

function activeContextTokens(
  usage: NonNullable<Response["usage"]>,
  profile: OpenAIResponsesProfile,
): number {
  return profile.activeContextTokens?.(usage) ?? usage.total_tokens
}

class OpenAIProtocolError extends Error {}

function terminalFailure(
  error: unknown,
  provider: string,
  stage: "connect" | "response_body",
  requestId?: string,
  responseId?: string,
  profile: OpenAIResponsesProfile = openAIResponsesProfile,
): ModelStreamFailureEvent {
  const status =
    error instanceof OpenAI.APIError && typeof error.status === "number"
      ? error.status
      : undefined
  const providerCode =
    error instanceof OpenAI.APIError && typeof error.code === "string"
      ? error.code
      : undefined
  const kind =
    error instanceof OpenAIProtocolError
      ? "protocol_error"
      : error instanceof OpenAI.APIConnectionError
        ? stage === "connect"
          ? "connection_failed"
          : "stream_disconnected"
        : status !== undefined
          ? failureKindForStatus(status)
          : providerCode === undefined
            ? undefined
            : failureKindForProviderCode(providerCode)
  const retryAfterMs =
    error instanceof OpenAI.APIError
      ? parseRetryAfterMs(error.headers)
      : undefined
  const serverShouldRetry =
    error instanceof OpenAI.APIError
      ? (parseShouldRetry(error.headers) ??
        (profile.neverRetryStatus?.(status) ? false : undefined))
      : undefined
  const providerRequestId =
    error instanceof OpenAI.APIError && typeof error.requestID === "string"
      ? error.requestID
      : requestId
  return {
    type: "failure",
    failure: modelFailureFromUnknown(error, {
      provider,
      wireApi: "openai_responses",
      stage,
      ...(kind === undefined ? {} : { kind }),
      fallbackMessage: "OpenAI request failed.",
      ...(status === undefined ? {} : { status }),
      ...(providerCode === undefined ? {} : { providerCode }),
      providerMessage:
        error instanceof OpenAI.APIError
          ? providerErrorMessage({ error: error.error })
          : undefined,
      ...(providerRequestId === undefined ? {} : { providerRequestId }),
      ...(responseId === undefined ? {} : { providerResponseId: responseId }),
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      ...(serverShouldRetry === undefined ? {} : { serverShouldRetry }),
    }),
    cause: error,
  }
}

function failureKindForProviderCode(
  code: string,
): ReturnType<typeof failureKindForStatus> {
  if (code === "rate_limit_exceeded") return "rate_limited"
  if (code === "server_error") return "server_error"
  return "provider_error"
}

function abortedResponse(usage?: ModelResponse["usage"]): ModelStreamEvent {
  return { type: "cancelled", ...(usage === undefined ? {} : { usage }) }
}

import type { HostedToolBlock } from "../../protocol/hosted-tool.ts"
