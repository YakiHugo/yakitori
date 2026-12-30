import { geminiModelMetadata } from "../providers/gemini-models.ts"
import { anthropicToolSearchModels } from "../providers/anthropic-models.ts"
import { isMetaContributorModel } from "../providers/meta-models.ts"
import { openAIVisionPolicy } from "../providers/openai-vision-models.ts"
import { restrictLongCatVision } from "../providers/longcat-vision.ts"
import { restrictSenseNovaVision } from "../providers/sensenova-vision.ts"
import { restrictTencentVision } from "../providers/tencent-chat-only.ts"
import {
  type EffectiveModel,
  effectiveModelCapacity,
  effectiveModelDirectory,
  mergeEffectiveModel,
  validateEffectiveModel,
} from "./effective-model.ts"
import { restrictChatOnlyModel } from "./chat-only-model-policy.ts"
import { DEFAULT_MESSAGES_MAX_OUTPUT_TOKENS } from "./model.ts"
import {
  catalogModelCapacity,
  listCatalogModels,
  type ResolvedModel,
  resolveFallbackModel,
  resolveModel,
} from "./model-catalog.ts"
import {
  discoveredModelKind,
  isChatModel,
  NonChatModelError,
} from "./model-kind.ts"
import { modelVisibleByDefault } from "./model-policy.ts"
import {
  ANTHROPIC_REQUEST_MAX_BYTES,
  GEMINI_INLINE_REQUEST_MAX_BYTES,
} from "./native-pdf-capabilities.ts"
import type { ModelSelection } from "../../protocol/event-primitives.ts"
import type { ModelsManager } from "./models-manager.ts"
import type { ConfiguredModel, ProviderPreset } from "./provider-presets.ts"

export class ModelNotConfiguredError extends Error {
  constructor(provider: string, model: string) {
    super(`Model ${model} is not configured for ${provider}.`)
  }
}

// Provider connections own credentials and endpoints. This manager owns only
// their configured model directory; catalogProvider supplies exact known model
// metadata without replacing the connection ID used to route requests.
export function createConfiguredModelsManager(input: {
  provider: string
  serviceId?: string
  catalogProvider?: string
  wireApi?: ProviderPreset["wireApi"]
  models: readonly ConfiguredModel[]
}): ModelsManager {
  const configuredModels = structuredClone(input.models).map((model) => {
    const kind = discoveredModelKind(model, input.serviceId, input.wireApi)
    return kind === undefined ? model : { ...model, kind }
  })
  const catalog = new Map(
    (input.catalogProvider === undefined
      ? []
      : listCatalogModels(input.catalogProvider)
    ).map((model) => [model.model, model]),
  )
  const models = new Map<string, EffectiveModel>()
  for (const configured of configuredModels) {
    // Stored/manual visibility overrides are not informed data-training consent.
    if (input.serviceId === "meta" && isMetaContributorModel(configured.id))
      continue
    if (!isChatModel(configured)) continue
    if (configured.id.trim() === "" || models.has(configured.id)) {
      throw new Error(
        `Invalid or duplicate configured model ID: ${configured.id}`,
      )
    }
    const known = catalog.get(configured.id)
    let resolved: ResolvedModel = {
      ...(input.catalogProvider === undefined
        ? resolveFallbackModel({
            provider: input.provider,
            model: configured.id,
          })
        : resolveModel({
            provider: input.catalogProvider,
            model: configured.id,
          })),
      provider: input.provider,
      model: configured.id,
    }
    // Only fill native visual defaults. Prompt/tool/context fallback stays intact,
    // and explicit connection-level capability overrides still apply last.
    if (
      input.serviceId === "openai" &&
      input.wireApi === "openai_responses" &&
      openAIVisionPolicy(configured.id) !== undefined
    ) {
      resolved = {
        ...resolved,
        inputModalities: ["text", "image"],
        imageDetailModes: ["high", "original"],
      }
    }
    const gemini =
      input.serviceId === "gemini" &&
      (input.wireApi === "gemini_generate_content" ||
        input.wireApi === "gemini_interactions")
        ? geminiModelMetadata(configured.id)
        : undefined
    if (gemini !== undefined) resolved = mergeEffectiveModel(resolved, gemini)
    resolved = mergeEffectiveModel(resolved, configured)
    // A model's advertised modalities alone say nothing about the selected
    // wire. In particular Kimi Code Responses cannot carry a Messages video.
    if (resolved.inputModalities.includes("image")) {
      if (gemini?.id.startsWith("gemini-"))
        resolved = {
          ...resolved,
          nativeVideo: {
            mode: "inline",
            maxRequestBytes: GEMINI_INLINE_REQUEST_MAX_BYTES,
          },
        }
      else if (
        input.serviceId === "kimi-code" &&
        input.wireApi === "anthropic_messages" &&
        resolved.inputModalities.includes("video")
      )
        resolved = {
          ...resolved,
          nativeVideo: {
            mode: "inline",
            maxRequestBytes: ANTHROPIC_REQUEST_MAX_BYTES,
          },
        }
      else if (
        input.serviceId === "openai" &&
        input.wireApi === "openai_responses" &&
        configured.id === "gpt-6.3-astra" &&
        configured.toolSupport !== "none"
      )
        resolved = { ...resolved, nativeVideo: { mode: "hosted" } }
    }
    if (input.wireApi !== undefined) {
      // Native schemas need both the wire protocol and the vendor's confirmed
      // implementation. grok-build Responses currently uses FunctionTool only.
      const nativeResponses =
        input.wireApi === "openai_responses" &&
        (input.catalogProvider === "openai" ||
          input.catalogProvider === "chatgpt-plan")
      // https://api-docs.deepseek.com/guides/tool_calls/
      const nativeMessages =
        input.wireApi === "anthropic_messages" &&
        ((input.catalogProvider === "anthropic" &&
          anthropicToolSearchModels.has(configured.id)) ||
          (input.serviceId === "deepseek" &&
            configured.id === "deepseek-flash"))
      // https://aistudio.google.com/docs/tool-retrieval
      const nativeInteractions =
        input.wireApi === "gemini_interactions" &&
        input.serviceId === "gemini" &&
        ["gemini-3.8-flash", "gemini-3.6-flash"].includes(configured.id)
      const { applyPatchToolType, ...protocolModel } = resolved
      resolved = {
        ...protocolModel,
        ...(nativeResponses && applyPatchToolType !== undefined
          ? { applyPatchToolType }
          : {}),
        fileEditingToolType:
          input.wireApi !== "openai_responses" ||
          (applyPatchToolType !== undefined && !nativeResponses)
            ? "edit_write"
            : resolved.fileEditingToolType,
        supportsNativeToolSearch:
          configured.toolSupport === undefined &&
          ((nativeResponses && resolved.supportsNativeToolSearch) ||
            nativeMessages ||
            nativeInteractions),
        supportsCustomTools: nativeResponses && resolved.supportsCustomTools,
      }
    }
    if (input.wireApi === "anthropic_messages") {
      // Messages requires max_tokens. Resolve the harness request budget here
      // so Session admission reserves the same output space as the adapter.
      resolved = {
        ...resolved,
        defaultOutputTokens: Math.min(
          resolved.defaultOutputTokens ?? DEFAULT_MESSAGES_MAX_OUTPUT_TOKENS,
          resolved.maxOutputTokens ?? Number.POSITIVE_INFINITY,
        ),
      }
    }
    if (
      configured.speeds === undefined &&
      input.wireApi !== undefined &&
      input.wireApi !== "openai_responses"
    ) {
      const { speeds: _, ...withoutInheritedSpeeds } = resolved
      resolved = withoutInheritedSpeeds
    }
    const {
      applyPatchToolType: _,
      speeds: knownSpeeds,
      ...knownMetadata
    } = known ?? {}
    const effective = mergeEffectiveModel(
      {
        ...knownMetadata,
        ...(knownSpeeds === undefined ||
        (input.wireApi !== undefined && input.wireApi !== "openai_responses")
          ? {}
          : { speeds: knownSpeeds }),
        ...resolved,
        ...(known === undefined || input.catalogProvider === undefined
          ? {}
          : catalogModelCapacity({
              provider: input.catalogProvider,
              model: configured.id,
            })),
        visible:
          configured.visible ??
          modelVisibleByDefault(
            input.catalogProvider ?? input.provider,
            configured.id,
            gemini?.defaultVisible === false
              ? false
              : configured.defaultVisible,
          ),
      },
      configured,
    )
    if (configured.toolSupport === "none") {
      models.set(
        configured.id,
        restrictChatOnlyModel(effective, effective.inputModalities),
      )
      continue
    }
    models.set(
      configured.id,
      input.serviceId === "sensenova"
        ? restrictSenseNovaVision(effective)
        : input.serviceId === "longcat"
          ? restrictLongCatVision(effective)
          : input.serviceId === "tencent"
            ? restrictTencentVision(effective)
            : effective,
    )
  }

  const requireModel = (selection: ModelSelection) => {
    if (selection.provider !== input.provider) {
      throw new Error(
        `Models manager for ${input.provider} cannot resolve provider ${selection.provider}.`,
      )
    }
    const configured = configuredModels.find(
      (model) => model.id.toLowerCase() === selection.model.toLowerCase(),
    )
    const kind = discoveredModelKind(
      configured ?? { id: selection.model },
      input.serviceId,
      input.wireApi,
    )
    if (kind !== undefined && !isChatModel({ kind }))
      throw new NonChatModelError(input.provider, selection.model)
    const model = models.get(selection.model)
    if (model === undefined) {
      throw new ModelNotConfiguredError(input.provider, selection.model)
    }
    return model
  }

  const manager: ModelsManager = {
    provider: input.provider,
    capture: () => manager,
    async refresh() {},
    async listModels(options) {
      return [...models.values()]
        .map(effectiveModelDirectory)
        .filter((model) => options?.includeHidden || model.visible !== false)
    },
    resolve(selection) {
      return requireModel(selection)
    },
    validate(selection) {
      validateEffectiveModel(requireModel(selection), selection)
    },
    capacity(selection) {
      return effectiveModelCapacity(requireModel(selection))
    },
  }
  return manager
}
