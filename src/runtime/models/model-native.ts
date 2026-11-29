import { isJsonObject } from "../../kernel/index.ts"
import type {
  ModelAssistantMessage,
  ModelCompactionOwner,
  ModelContentBlock,
  ModelMessage,
  ModelNativeItem,
  ModelOpaqueCheckpoint,
  ModelRequest,
  ModelWireApi,
} from "./model.ts"

type NativeWireApi = ModelNativeItem["wireApi"]

export class ModelHistoryScopeError extends Error {
  readonly code = "history_incompatible"
}

// A text/tool projection can travel to another model. An encrypted checkpoint
// has no portable equivalent: losing it would discard the summarized history.
export function validateModelHistoryScope(
  request: Pick<ModelRequest, "target" | "messages" | "continuationScope">,
  wireApi: ModelWireApi,
): void {
  for (const message of request.messages) {
    if (
      message.role === "compaction" &&
      message.mode === "opaque" &&
      !matchesCompactionOwner(message.owner, {
        ...request.target,
        wireApi,
        scope: request.continuationScope,
      })
    )
      throw new ModelHistoryScopeError(
        "Opaque compaction belongs to another provider, model, API or account; convert it through its owner before continuing.",
      )
  }
}

export function matchesCompactionOwner(
  owner: ModelCompactionOwner,
  target: Readonly<{
    provider: string
    model: string
    wireApi: ModelWireApi | undefined
    scope: string | undefined
  }>,
): boolean {
  return (
    owner.provider === target.provider &&
    owner.model === target.model &&
    owner.wireApi === target.wireApi &&
    owner.scope === target.scope
  )
}

export function projectCompactionSummary(
  message: ModelMessage,
): Exclude<ModelMessage, { role: "compaction" }> | ModelOpaqueCheckpoint {
  if (message.role !== "compaction" || message.mode !== "summary")
    return message
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `<context_compacted>\nEarlier turns in this session were summarized into this checkpoint. The complete history is preserved on disk.\n${message.text}\n</context_compacted>`,
      },
    ],
  }
}

// Unlike Codex's single Responses protocol, Yakitori must fence opaque replay
// by API, credentials and model. Native values are data, never proof that the
// harness has executed a tool or permission decision.
export function modelNativeItems(
  request: Pick<ModelRequest, "target" | "continuationScope">,
  wireApi: NativeWireApi,
  values: readonly unknown[],
): ModelNativeItem[] {
  return values.map((value) => {
    const json: unknown = JSON.parse(JSON.stringify(value))
    if (!isJsonObject(json)) throw new Error("Invalid native model item.")
    return {
      provider: request.target.provider,
      model: request.target.model,
      wireApi,
      ...(request.continuationScope === undefined
        ? {}
        : { scope: request.continuationScope }),
      value: json,
    }
  })
}

export function replayModelNativeItems(
  message: ModelAssistantMessage | ModelOpaqueCheckpoint,
  wireApi: NativeWireApi,
  provider: string,
  scope?: string,
  model?: string,
): ModelNativeItem["value"][] | undefined {
  if (
    message.role === "assistant" &&
    message.native?.some((item) => item.value.type === "compaction")
  )
    throw new ModelHistoryScopeError(
      "Opaque compaction requires a checkpoint message.",
    )
  if (message.native === undefined || message.native.length === 0)
    return undefined
  if (
    scope === undefined ||
    model === undefined ||
    !message.native.every(
      (item) =>
        item.provider === provider &&
        item.wireApi === wireApi &&
        item.scope === scope &&
        item.model === model,
    )
  )
    return undefined
  // Request builders may add cache breakpoints. Those request-only controls
  // must not mutate the durable native response retained for later replay.
  return message.native.map((item) => structuredClone(item.value))
}

// Output bodies live in native items. The response envelope separately retains
// usage detail, safety/grounding data, model versions and provider extensions.
export function modelNativeResponseMetadata(
  request: Parameters<typeof modelNativeItems>[0],
  wireApi: NativeWireApi,
  metadata: unknown,
): ModelNativeItem {
  const [native] = modelNativeItems(request, wireApi, [metadata])
  if (native === undefined) throw new Error("Missing native response metadata.")
  return native
}

// If native replay was declined, its projected metadata cannot reintroduce the
// same opaque state through a second, less strict path.
export function portableModelContent(
  message: ModelAssistantMessage,
): readonly Exclude<
  ModelContentBlock,
  { type: "hosted_tool" | "image_output" }
>[] {
  const content = message.content.filter(
    (block) => block.type !== "hosted_tool" && block.type !== "image_output",
  )
  if (message.native === undefined) return content
  return content.map((block) => {
    if (!("providerMetadata" in block)) return block
    const { providerMetadata: _metadata, ...portable } = block
    return portable
  })
}
