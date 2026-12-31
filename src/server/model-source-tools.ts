import type { JsonValue } from "../kernel/index.ts"
import {
  deepseekMessagesEndpoint,
  kimiCodeResponsesEndpoint,
  providerServiceForEndpoint,
} from "../runtime/models/provider-services.ts"
import { providerPresets } from "../runtime/models/provider-presets.ts"
import { plainToolName } from "../runtime/tools/tool-name.ts"
import { waitForTurnReadiness } from "../runtime/turn-readiness.ts"
import type {
  RuntimeTool,
  ToolApprovalRequirement,
} from "../runtime/tools/types.ts"
import { ConfigurationError } from "./config-errors.ts"
import {
  requireProviderConfiguration,
  requireProviderId,
} from "./provider-configuration.ts"
import { providerDiscoveryPolicy } from "./provider-discovery-policy.ts"
import type { ProviderService } from "./provider-service.ts"
import { ConfigVersionConflictError } from "./user-config.ts"

// Model-authored account changes use the same validation, persistence and
// routing refresh boundary as the settings UI.
export function createModelSourceTool(service: ProviderService): RuntimeTool {
  // Approval and execution see the same draft even if settings change in the meantime.
  const drafts = new WeakMap<object, ReturnType<typeof parseDraft>>()
  const draftKey = (input: unknown, invocationKey?: object) =>
    invocationKey ??
    (typeof input === "object" && input !== null ? input : undefined)
  return {
    toolName: plainToolName("configure_model_sources"),
    description:
      "Inspect and configure Yakitori's model sources. Start with list for presets and saved connections; keys are never returned. Preview validates a change without saving. Save accepts preset, env_key or api_key, and base_url for custom/local services. Omit id to generate a connection ID. Omit model_ids to expose all upstream models automatically; model_settings supplies visibility and metadata overrides. Discover lists upstream IDs, never aliases. Refresh with id updates that source's catalog. Successful save/remove returns undoId; restore with undo_id reverses it only if no later change replaced it. Changes persist and update the GUI and subsequent turns. Only change connections at the user's request. Subscription sign-in is completed by the user in Accounts.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: [
            "list",
            "discover",
            "preview",
            "save",
            "remove",
            "refresh",
            "restore",
            "move",
          ],
        },
        id: {
          type: "string",
          description: "Existing connection ID to edit/remove; omit to create.",
        },
        preset: { type: "string", description: "Preset ID returned by list." },
        name: {
          type: "string",
          description:
            "Optional display name; defaults to preset name or endpoint host.",
        },
        base_url: { type: "string" },
        api_backend: {
          type: "string",
          description:
            "New DeepSeek Flash-only connections prefer messages. For Kimi Code, discover messages and responses separately and use the matching catalog. Gemini interactions supports native discovery on selected Flash models; generate_content supports PDF tool results.",
          enum: [
            "responses",
            "chat_completions",
            "messages",
            "generate_content",
            "interactions",
            "bedrock_converse",
          ],
        },
        api_key: {
          type: "string",
          description:
            "New credential; never included in results. Omit to retain an existing key.",
        },
        env_key: {
          type: "string",
          description: "Environment variable containing the API key.",
        },
        authentication: {
          type: "string",
          enum: ["stored", "environment", "none"],
          description:
            "Bind exactly one credential source. none is for an unauthenticated endpoint.",
        },
        enabled: { type: "boolean" },
        undo_id: {
          type: "string",
          description:
            "Undo token returned by a successful save/remove; restores that change without exposing its keys.",
        },
        before_id: {
          type: "string",
          description:
            "For move: put this connection before another ID; omit to place it last.",
        },
        model_settings: {
          type: "array",
          items: { type: "object" },
          description:
            "Optional upstream model metadata overrides: id, displayName, contextWindowTokens, contextWindowScope (input or total), maxOutputTokens, inputModalities, efforts and defaultEffort.",
        },
        model_ids: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional upstream model selection. Omit to fetch the catalog automatically.",
        },
      },
    },
    exposure: "deferred",
    search: {
      source: "settings",
      searchText:
        "模型来源 模型配置 服务商 连接 凭据 provider connection catalog",
    },
    effect: "mutate",
    supportsParallelToolCalls: false,
    async approvalRequirement(input, { signal, invocationKey }) {
      signal?.throwIfAborted()
      const key = draftKey(input, invocationKey)
      const prepared = parseDraft(input, service)
      if (key) drafts.set(key, prepared)
      const draft = await (signal
        ? waitForTurnReadiness(prepared, signal)
        : prepared)
      return draft.kind === "invalid" ? { kind: "none" } : draft.approval
    },
    async execute(input, { signal, invocationKey }) {
      try {
        signal?.throwIfAborted()
        const wait = <T>(pending: Promise<T>) =>
          signal ? waitForTurnReadiness(pending, signal) : pending
        const key = draftKey(input, invocationKey)
        const prepared = key && drafts.get(key)
        if (key) drafts.delete(key)
        if (invocationKey && !prepared)
          throw new ConfigurationError("Missing model source approval draft.")
        const draft = await wait(prepared ?? parseDraft(input, service))
        if (draft.kind === "invalid") throw draft.error
        signal?.throwIfAborted()
        let result: unknown
        switch (draft.kind) {
          case "list":
            result = await wait(service.read())
            break
          case "restore":
            result = await service.restore(draft.undoId, signal)
            break
          case "move":
            result = await service.move(draft.id, draft.beforeId, signal)
            break
          case "remove":
            result = await draft.remove(signal)
            break
          case "refresh":
            if (draft.id) result = await service.refreshModels(draft.id, signal)
            else {
              await wait(service.reload(signal))
              signal?.throwIfAborted()
              result = await wait(service.read())
            }
            break
          default:
            result = await service[
              draft.kind === "save" ? "write" : draft.kind
            ](draft.params, {
              signal,
              previous: draft.previous,
            })
        }
        return {
          ok: true,
          output: result as JsonValue,
          content: JSON.stringify(result),
        }
      } catch (cause) {
        if (
          !(
            cause instanceof ConfigurationError ||
            cause instanceof ConfigVersionConflictError
          )
        )
          throw cause
        return {
          ok: false,
          code: "model_source_configuration",
          message: cause.message,
          content: cause.message,
        }
      }
    },
  }
}

async function parseDraft(input: unknown, service: ProviderService) {
  const none: ToolApprovalRequirement = { kind: "none" }
  const approval = (subject: string): ToolApprovalRequirement => ({
    kind: "approval",
    action: "model_source_change",
    subject,
  })
  try {
    if (typeof input !== "object" || input === null || Array.isArray(input))
      throw new ConfigurationError("Provide an object with an action.")
    const record = input as Record<string, unknown>
    if (record.action === "list")
      return { kind: "list", approval: none } as const
    if (record.action === "restore") {
      if (
        typeof record.undo_id !== "string" ||
        !/^undo_[a-f0-9-]{36}$/.test(record.undo_id)
      )
        throw new ConfigurationError(
          "restore requires an undo_id from the change being restored.",
        )
      return {
        kind: "restore",
        undoId: record.undo_id,
        approval: approval(`restore ${record.undo_id}`),
      } as const
    }
    const id =
      record.id === undefined ? undefined : requireProviderId(record.id)
    if (record.action === "refresh")
      return { kind: "refresh", id, approval: none } as const
    if (record.action === "move" || record.action === "remove") {
      if (!id)
        throw new ConfigurationError(
          `${record.action} requires an existing id.`,
        )
      if (record.action === "remove")
        return {
          kind: "remove",
          remove: await service.prepareRemoval(id),
          approval: approval(`remove ${id}`),
        } as const
      const beforeId =
        record.before_id === undefined
          ? undefined
          : requireProviderId(record.before_id)
      return {
        kind: "move",
        id,
        beforeId,
        approval: approval(
          beforeId ? `move ${id} before ${beforeId}` : `move ${id} to last`,
        ),
      } as const
    }
    if (
      record.action !== "save" &&
      record.action !== "preview" &&
      record.action !== "discover"
    )
      throw new ConfigurationError(
        "Unknown action. Use list, discover, preview, save, remove, refresh, restore or move.",
      )
    const previous = id
      ? (await service.read()).providers.find((entry) => entry.id === id)
          ?.configuration
      : undefined
    if (record.id !== undefined && previous === undefined)
      throw new ConfigurationError(
        "This connection does not exist. Omit id to create a new one.",
      )
    const preset =
      typeof record.preset === "string"
        ? providerPresets.find((entry) => entry.id === record.preset)
        : undefined
    if (record.preset !== undefined && preset === undefined)
      throw new ConfigurationError("Unknown preset. Use list first.")
    // Resolve the endpoint before permission is requested. Explicit addresses
    // and saved connections are never moved to a different protocol implicitly.
    const specifiedModels = record.model_settings ?? record.model_ids
    const flashOnly =
      Array.isArray(specifiedModels) &&
      specifiedModels.length === 1 &&
      (record.model_settings === undefined
        ? specifiedModels[0]
        : specifiedModels[0]?.id) === "deepseek-flash"
    const endpointDefault =
      previous || record.base_url !== undefined
        ? undefined
        : preset?.id === "deepseek" &&
            (record.api_backend === "messages" ||
              (record.api_backend === undefined && flashOnly))
          ? deepseekMessagesEndpoint
          : preset?.id === "kimi-code" && record.api_backend === "responses"
            ? kimiCodeResponsesEndpoint
            : undefined
    const baseURL =
      record.base_url ??
      previous?.baseURL ??
      endpointDefault?.baseURL ??
      preset?.baseURL
    let host = "Custom provider"
    if (typeof baseURL === "string") {
      try {
        host = new URL(baseURL).host
      } catch {
        throw new ConfigurationError("base_url must be an absolute URL.")
      }
    }
    const backend = record.api_backend
    if (
      backend !== undefined &&
      ![
        "responses",
        "messages",
        "chat_completions",
        "generate_content",
        "interactions",
        "bedrock_converse",
      ].includes(String(backend))
    )
      throw new ConfigurationError("Unknown API backend.")
    const authentication =
      record.authentication ??
      (record.api_key !== undefined
        ? "stored"
        : record.env_key !== undefined
          ? "environment"
          : preset?.noKey === true
            ? "none"
            : (previous?.authentication ?? "stored"))
    if (record.env_key !== undefined && authentication !== "environment")
      throw new ConfigurationError(
        "env_key requires environment authentication.",
      )
    const configuration = requireProviderConfiguration({
      ...previous,
      name: record.name ?? previous?.name ?? preset?.name ?? host,
      baseURL,
      wireApi:
        backend === "responses"
          ? "openai_responses"
          : backend === "messages"
            ? "anthropic_messages"
            : backend === "chat_completions"
              ? "openai_chat_completions"
              : backend === "generate_content"
                ? "gemini_generate_content"
                : backend === "interactions"
                  ? "gemini_interactions"
                  : backend === "bedrock_converse"
                    ? "bedrock_converse"
                    : (previous?.wireApi ??
                      endpointDefault?.wireApi ??
                      preset?.wireApi ??
                      "openai_chat_completions"),
      preset: preset?.id ?? previous?.preset,
      service: preset?.id ?? previous?.service ?? "generic",
      authentication,
      envKey:
        authentication === "environment"
          ? (record.env_key ?? previous?.envKey ?? preset?.envKey)
          : undefined,
      enabled: record.enabled ?? previous?.enabled,
      models:
        record.model_settings !== undefined
          ? record.model_settings
          : record.model_ids === undefined
            ? (previous?.models ?? [])
            : Array.isArray(record.model_ids)
              ? record.model_ids.map((id) => ({
                  ...preset?.models.find((model) => model.id === id),
                  ...previous?.models.find((model) => model.id === id),
                  id,
                }))
              : record.model_ids,
    })
    if (record.api_key !== undefined && typeof record.api_key !== "string")
      throw new ConfigurationError("api_key must be a string.")
    const params = {
      configuration,
      ...(id === undefined ? {} : { id }),
      ...(typeof record.api_key === "string" ? { apiKey: record.api_key } : {}),
    }
    const sendsCredential =
      configuration.authentication !== "none" &&
      (record.action === "discover" ||
        (record.action === "preview" && !configuration.models.length)) &&
      providerDiscoveryPolicy(providerServiceForEndpoint(configuration))
        .source !== "preset"
    const endpoint = new URL(configuration.baseURL)
    const savedBinding =
      previous !== undefined &&
      params.apiKey === undefined &&
      endpoint.href === new URL(previous.baseURL).href &&
      configuration.wireApi === previous.wireApi &&
      configuration.authentication === previous.authentication &&
      configuration.envKey === previous.envKey
    const needsApproval =
      record.action === "save" || (sendsCredential && !savedBinding)
    const subject = [
      record.action,
      id,
      `${endpoint.origin}${endpoint.pathname}`,
      configuration.wireApi,
      configuration.authentication === "environment"
        ? configuration.envKey
        : configuration.authentication,
    ]
      .filter(Boolean)
      .join(" · ")
    return {
      kind: record.action as "save" | "preview" | "discover",
      params,
      previous,
      approval: needsApproval ? approval(subject) : none,
    } as const
  } catch (error) {
    if (!(error instanceof ConfigurationError)) throw error
    return { kind: "invalid", error } as const
  }
}
