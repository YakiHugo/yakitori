import codexRelease from "../providers/codex-client-version.json" with {
  type: "json",
}
import {
  type ModelCapabilities,
  type ModelToolOutputTruncation,
  resolveModel,
} from "./model-catalog.ts"
import { discoveredModelKind } from "./model-kind.ts"
import type { DiscoveredModel } from "./models-manager.ts"

export async function discoverOpenAiCompatibleModels(input: {
  provider: "grok" | "kimi-code"
  baseUrl: string
  accessToken: string
  fetchFn?: typeof fetch
}): Promise<readonly DiscoveredModel[]> {
  const response = await (input.fetchFn ?? fetch)(
    `${input.baseUrl.replace(/\/$/, "")}/models`,
    {
      headers: { authorization: `Bearer ${input.accessToken}` },
      signal: AbortSignal.timeout(10_000),
    },
  )
  if (!response.ok) {
    throw new Error(
      `Model discovery failed with HTTP ${String(response.status)}.`,
    )
  }
  const payload: unknown = await response.json()
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    throw new Error("Model discovery returned an invalid response.")
  }
  return payload.data.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string") return []
    return [
      parseOpenAiCompatibleModel(input.provider, { ...entry, id: entry.id }),
    ]
  })
}

export function parseOpenAiCompatibleModel(
  provider: "grok" | "kimi-code",
  entry: Readonly<Record<string, unknown>> & { id: string },
): DiscoveredModel {
  // Kimi Code account catalog, packages/account/src/managed-kimi-code.ts.
  const kimi = provider === "kimi-code"
  const limit = kimi && isRecord(entry.limit) ? entry.limit : undefined
  const reasoning =
    kimi && isRecord(entry.reasoning) ? entry.reasoning : undefined
  const effort = isRecord(reasoning?.effort) ? reasoning.effort : undefined
  const contextWindowTokens =
    positiveInteger(limit?.context) ?? positiveInteger(entry.context_length)
  const architecture = isRecord(entry.architecture)
    ? entry.architecture
    : undefined
  const topProvider = isRecord(entry.top_provider)
    ? entry.top_provider
    : undefined
  const maxOutputTokens = positiveInteger(
    entry.max_output_tokens ?? topProvider?.max_completion_tokens,
  )
  const displayName =
    stringValue(entry.display_name) ??
    stringValue(entry.name) ??
    grokDisplayName(entry.id)
  const reportedEfforts = effort?.valid ?? entry.supported_reasoning_efforts
  const efforts =
    discoverOpenAiCompatibleEfforts(provider, entry) ??
    (Array.isArray(reportedEfforts) &&
    reportedEfforts.every(
      (effort) => typeof effort === "string" && effort.length,
    )
      ? (reportedEfforts as string[])
      : undefined)
  const defaultEffort =
    typeof effort?.default === "string" && efforts?.includes(effort.default)
      ? effort.default
      : discoverOpenAiCompatibleDefaultEffort(provider, entry, efforts)
  const nativeInput =
    kimi && isRecord(entry.modalities) ? entry.modalities.input : undefined
  const modalities =
    nativeInput ?? architecture?.input_modalities ?? entry.input_modalities
  let inputModalities = Array.isArray(modalities)
    ? modalities.filter((value): value is "text" | "image" | "video" =>
        ["text", "image", "video"].includes(String(value)),
      )
    : undefined
  const kind = discoveredModelKind(entry, provider)
  if (
    kimi &&
    nativeInput === undefined &&
    typeof entry.supports_image_in === "boolean" &&
    typeof entry.supports_video_in === "boolean"
  ) {
    inputModalities = ["text"]
    if (entry.supports_image_in === true) inputModalities.push("image")
    if (entry.supports_video_in === true) inputModalities.push("video")
  }
  return {
    id: entry.id,
    ...(kimi && entry.supports_tool_use === false
      ? { toolSupport: "none" as const }
      : kimi && isRecord(entry.tools) && entry.tools.dynamic_load === false
        ? { toolSupport: "functions" as const }
        : {}),
    ...(kind === undefined ? {} : { kind }),
    ...(displayName === undefined ? {} : { displayName }),
    ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(efforts === undefined ? {} : { efforts }),
    ...(defaultEffort === undefined ? {} : { defaultEffort }),
    ...(inputModalities?.length ? { inputModalities } : {}),
  }
}

function discoverOpenAiCompatibleEfforts(
  provider: "grok" | "kimi-code",
  entry: Readonly<Record<string, unknown>>,
): readonly string[] | undefined {
  if (
    provider === "kimi-code" &&
    isRecord(entry.think_efforts) &&
    entry.think_efforts.support === true &&
    Array.isArray(entry.think_efforts.valid_efforts) &&
    entry.think_efforts.valid_efforts.length > 0 &&
    entry.think_efforts.valid_efforts.every(
      (effort) => typeof effort === "string" && effort.length > 0,
    )
  ) {
    return entry.think_efforts.valid_efforts as string[]
  }
  if (provider !== "grok") return undefined
  const capabilities = isRecord(entry.capabilities)
    ? entry.capabilities
    : undefined
  const values = capabilities?.reasoning_effort
  if (
    Array.isArray(values) &&
    values.length > 0 &&
    values.every((effort) => typeof effort === "string" && effort.length > 0)
  ) {
    return values as string[]
  }
  // Present capabilities object without reasoning_effort means the SKU rejects
  // the parameter (grok-4.20 non-reasoning / fixed-reasoning variants).
  if (capabilities !== undefined && !("reasoning_effort" in capabilities)) {
    return []
  }
  // grok-4.20 ids omit capabilities entirely and still reject reasoningEffort.
  if (typeof entry.id === "string" && /^grok-4\.20(?:-|$)/i.test(entry.id))
    return []
  return undefined
}

function discoverOpenAiCompatibleDefaultEffort(
  provider: "grok" | "kimi-code",
  entry: Readonly<Record<string, unknown>>,
  efforts: readonly string[] | undefined,
): string | undefined {
  if (provider !== "grok" || efforts === undefined || efforts.length === 0) {
    return undefined
  }
  const capabilities = isRecord(entry.capabilities)
    ? entry.capabilities
    : undefined
  const defaultEffort = stringValue(capabilities?.default_reasoning_effort)
  if (defaultEffort !== undefined && efforts.includes(defaultEffort)) {
    return defaultEffort
  }
  return undefined
}

function grokDisplayName(modelId: string): string | undefined {
  if (!/^grok-/i.test(modelId)) return undefined
  // grok-4.20-0309-non-reasoning → Grok 4.20 Non-Reasoning
  const withoutDate = modelId.replace(/-\d{4}(?=-|$)/g, "")
  const words = withoutDate.split("-").filter(Boolean)
  const parts: string[] = []
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]
    if (word === undefined) throw new Error("Missing model name token.")
    if (/^\d+(?:\.\d+)*$/.test(word)) {
      parts.push(word)
      continue
    }
    // Keep "non-reasoning" as one hyphenated title token.
    if (word.toLowerCase() === "non" && index + 1 < words.length) {
      const next = words[index + 1]
      if (next === undefined) throw new Error("Missing model name suffix.")
      parts.push(`Non-${next.slice(0, 1).toUpperCase()}${next.slice(1)}`)
      index += 1
      continue
    }
    parts.push(`${word.slice(0, 1).toUpperCase()}${word.slice(1)}`)
  }
  return parts.join(" ")
}

export async function discoverCodexModels(input: {
  baseUrl: string
  accessToken: string
  clientVersion?: string
  accountId?: string
  fetchFn?: typeof fetch
}): Promise<readonly DiscoveredModel[]> {
  const response = await (input.fetchFn ?? fetch)(
    `${input.baseUrl.replace(/\/$/, "")}/models?client_version=${input.clientVersion ?? codexRelease.clientVersion}`,
    {
      headers: {
        authorization: `Bearer ${input.accessToken}`,
        ...(input.accountId === undefined
          ? {}
          : { "chatgpt-account-id": input.accountId }),
      },
      signal: AbortSignal.timeout(10_000),
    },
  )
  if (!response.ok) {
    throw new Error(
      `Codex model discovery failed with HTTP ${String(response.status)}.`,
    )
  }
  const payload: unknown = await response.json()
  if (!isRecord(payload) || !Array.isArray(payload.models)) {
    throw new Error("Codex model discovery returned an invalid response.")
  }
  return payload.models.flatMap((entry) => parseCodexModel(entry))
}

function parseCodexModel(value: unknown): readonly DiscoveredModel[] {
  if (!isRecord(value)) return []
  const id = stringValue(value.slug) ?? stringValue(value.id)
  if (id === undefined) return []
  const instructions =
    isRecord(value.model_messages) &&
    typeof value.model_messages.instructions_template === "string"
      ? value.model_messages.instructions_template
      : undefined
  const capabilities = codexModelCapabilities(value)
  const mode =
    isRecord(value.model_messages) &&
    isRecord(value.model_messages.multi_agent) &&
    isRecord(value.model_messages.multi_agent.mode)
      ? value.model_messages.multi_agent.mode
      : undefined
  // Empty catalog strings intentionally suppress the bundled instruction.
  const delegationInstructions = {
    ...(typeof mode?.explicit === "string" ? { explicit: mode.explicit } : {}),
    ...(typeof mode?.proactive === "string"
      ? { proactive: mode.proactive }
      : {}),
    ...(typeof mode?.hint_text === "string" ? { hint: mode.hint_text } : {}),
  }
  const truncation = value.truncation_policy
  const toolOutputTruncation: ModelToolOutputTruncation | undefined =
    isRecord(truncation) &&
    (truncation.mode === "bytes" || truncation.mode === "tokens") &&
    typeof truncation.limit === "number" &&
    Number.isSafeInteger(truncation.limit) &&
    truncation.limit >= 0
      ? { mode: truncation.mode, limit: truncation.limit }
      : undefined
  const displayName = stringValue(value.display_name ?? value.displayName)
  const contextWindowTokens = positiveInteger(
    value.context_window ?? value.contextWindow,
  )
  const maxContextWindowTokens = positiveInteger(
    value.max_context_window ?? value.maxContextWindow,
  )
  const effectiveContextWindowPercent = positiveNumber(
    value.effective_context_window_percent ??
      value.effectiveContextWindowPercent,
  )
  const autoCompactTokenLimit = positiveInteger(
    value.auto_compact_token_limit ?? value.autoCompactTokenLimit,
  )
  const compactionHash = stringValue(value.comp_hash)
  // Persistent requires a turn budget and a separate reasoning mode. Sending
  // it as a fixed reasoning.effort would advertise a workflow we don't run.
  const efforts = Array.isArray(value.supported_reasoning_levels)
    ? value.supported_reasoning_levels.flatMap((level) =>
        isRecord(level) &&
        typeof level.effort === "string" &&
        level.effort !== "persistent"
          ? [level.effort]
          : [],
      )
    : undefined
  const defaultEffort = stringValue(value.default_reasoning_level)
  if (defaultEffort && defaultEffort !== "persistent") {
    const supported =
      efforts ?? resolveModel({ provider: "codex", model: id }).efforts
    if (supported && !supported.includes(defaultEffort))
      throw new Error(`Codex returned an unsupported default effort for ${id}.`)
  }
  return [
    {
      id,
      ...(typeof value.visibility === "string"
        ? { defaultVisible: value.visibility === "list" }
        : {}),
      ...(defaultEffort && defaultEffort !== "persistent"
        ? { defaultEffort }
        : {}),
      ...(Array.isArray(value.service_tiers) &&
      value.service_tiers.some(
        (tier) => isRecord(tier) && tier.id === "priority",
      )
        ? { speeds: ["standard", "fast"] }
        : {}),
      ...(capabilities === undefined ? {} : { capabilities }),
      ...(toolOutputTruncation === undefined ? {} : { toolOutputTruncation }),
      ...(efforts === undefined ? {} : { efforts }),
      ...(instructions === undefined ? {} : { instructions }),
      delegationInstructions,
      ...(displayName === undefined ? {} : { displayName }),
      ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
      ...(maxContextWindowTokens === undefined
        ? {}
        : { maxContextWindowTokens }),
      ...(effectiveContextWindowPercent === undefined
        ? {}
        : { effectiveContextWindowPercent }),
      ...(autoCompactTokenLimit === undefined ? {} : { autoCompactTokenLimit }),
      ...(compactionHash === undefined ? {} : { compactionHash }),
    },
  ]
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function codexModelCapabilities(
  value: Record<string, unknown>,
): ModelCapabilities | undefined {
  const shellToolType =
    value.shell_type === "disabled"
      ? "disabled"
      : typeof value.shell_type === "string" &&
          ["unified_exec", "shell_command", "default", "local"].includes(
            value.shell_type,
          )
        ? "unified_exec"
        : undefined
  if (
    shellToolType === undefined ||
    !Array.isArray(value.input_modalities) ||
    (value.apply_patch_tool_type !== null &&
      value.apply_patch_tool_type !== "freeform")
  )
    return undefined
  return {
    inputModalities: value.input_modalities.filter(
      (modality): modality is "text" | "image" =>
        modality === "text" || modality === "image",
    ),
    imageDetailModes: value.input_modalities.includes("image")
      ? value.supports_image_detail_original === true
        ? ["high", "original"]
        : ["high"]
      : [],
    shellToolType,
    ...(value.apply_patch_tool_type === "freeform"
      ? { applyPatchToolType: "custom" as const }
      : {}),
    fileEditingToolType: "none",
    supportsNativeToolSearch: value.supports_search_tool === true,
    supportsCustomTools: value.apply_patch_tool_type === "freeform",
  }
}
