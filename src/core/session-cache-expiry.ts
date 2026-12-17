import type { SessionCacheExpiry } from "../protocol/session-cache-expiry.ts"

export type { SessionCacheExpiry } from "../protocol/session-cache-expiry.ts"

import type { StoredRolloutItem } from "./rollout.ts"

/**
 * The last completed turn owns the cache policy: the Session's currently
 * selected model can differ from the model that sent the last request.
 */
export function sessionCacheExpiry(
  rollout: readonly StoredRolloutItem[],
): SessionCacheExpiry | undefined {
  let lastCompletion: StoredRolloutItem | undefined
  for (let index = rollout.length - 1; index >= 0; index -= 1) {
    const record = rollout[index]
    if (
      record?.item.type === "turn_completed" &&
      record.item.outcome === "completed"
    ) {
      lastCompletion = record
      break
    }
  }
  if (lastCompletion?.item.type !== "turn_completed") return undefined
  let context: StoredRolloutItem | undefined
  for (let index = rollout.length - 1; index >= 0; index -= 1) {
    const record = rollout[index]
    if (
      record !== undefined &&
      record.seq < lastCompletion.seq &&
      record.item.type === "turn_context" &&
      record.item.context.turnId === lastCompletion.item.turnId
    ) {
      context = record
      break
    }
  }
  if (context?.item.type !== "turn_context") return undefined

  const { provider, model } = context.item.context.selection
  const service = context.item.context.configuration.serviceId
  const lastTurnCompletedAt = lastCompletion.createdAt
  const lastRequestStartedAt = lastCompletion.item.lastRequestStartedAt
  const startedMs =
    lastRequestStartedAt === undefined
      ? Number.NaN
      : Date.parse(lastRequestStartedAt)
  // This is captured just before stream invocation; the provider's actual
  // request starts slightly later and its cache retention is not guaranteed.
  const withWindow = (minutes: number) =>
    Number.isFinite(startedMs)
      ? { expiresAt: new Date(startedMs + minutes * 60_000).toISOString() }
      : {}
  const policy = resolveProviderCachePolicy(service, model)
  if (policy.minutes !== undefined) {
    return {
      provider,
      lastTurnCompletedAt,
      ...(lastRequestStartedAt === undefined ? {} : { lastRequestStartedAt }),
      ttlDescription:
        lastRequestStartedAt === undefined
          ? policy.missingStartDescription
          : policy.ttlDescription,
      status: lastRequestStartedAt === undefined ? "unknown" : policy.status,
      ...withWindow(policy.minutes),
    }
  }
  return {
    provider,
    lastTurnCompletedAt,
    ...(lastRequestStartedAt === undefined ? {} : { lastRequestStartedAt }),
    ttlDescription: policy.ttlDescription,
    status: "unknown",
  }
}

type ProviderCachePolicy =
  | Readonly<{
      status: "estimated" | "minimum"
      minutes: number
      ttlDescription: string
      missingStartDescription: string
    }>
  | Readonly<{
      status: "unknown"
      minutes?: undefined
      ttlDescription: string
    }>

const openaiMinimumRetentionModel =
  /^gpt-(?:[6-9](?:[.-]|$)|5\.(?:[6-9]|\d{2,})(?:[.-]|$))/

function resolveProviderCachePolicy(
  service: string | undefined,
  model: string,
): ProviderCachePolicy {
  if (service === "openrouter") {
    const slash = model.indexOf("/")
    if (slash > 0) {
      const vendor = model.slice(0, slash)
      const routedModel = model.slice(slash + 1)
      const mappedService = (
        {
          anthropic: "anthropic",
          openai: "openai",
          google: "gemini",
          "x-ai": "xai",
          moonshotai: "moonshot",
          qwen: "qwen",
          deepseek: "deepseek",
        } as Record<string, string | undefined>
      )[vendor]
      if (mappedService !== undefined) {
        return resolveProviderCachePolicy(mappedService, routedModel)
      }
    }
    return { status: "unknown", ttlDescription: "Cache lifetime unknown" }
  }
  if (service === "anthropic") {
    // Yakitori sends ephemeral cache breakpoints without an explicit TTL.
    return {
      status: "estimated",
      minutes: 5,
      ttlDescription: "5 minutes after last use",
      missingStartDescription:
        "5-minute cache; last provider request time unavailable",
    }
  }
  if (
    service === "codex" ||
    (service === "openai" && openaiMinimumRetentionModel.test(model))
  ) {
    // GPT-5.6+ and Codex use a minimum retention policy; entries can outlive it.
    return {
      status: "minimum",
      minutes: 30,
      ttlDescription: "At least 30 minutes after last use",
      missingStartDescription:
        "At least 30-minute retention; last provider request time unavailable",
    }
  }
  if (service === "openai") {
    return {
      status: "estimated",
      minutes: 5,
      ttlDescription: "Estimated 5–10 minutes of inactivity",
      missingStartDescription:
        "Estimated 5–10 minute cache; last provider request time unavailable",
    }
  }
  if (service === "gemini") {
    return {
      status: "estimated",
      minutes: 5,
      ttlDescription: "Estimated ~5 minutes (implicit cache)",
      missingStartDescription:
        "Estimated ~5-minute cache; last provider request time unavailable",
    }
  }
  if (service === "qwen") {
    return {
      status: "estimated",
      minutes: 5,
      ttlDescription: "5 minutes after last use",
      missingStartDescription:
        "5-minute cache; last provider request time unavailable",
    }
  }
  if (service === "moonshot" || service === "kimi-code") {
    return {
      status: "estimated",
      minutes: 5,
      ttlDescription: "Estimated ~5 minutes after last use",
      missingStartDescription:
        "Estimated ~5-minute cache; last provider request time unavailable",
    }
  }
  if (service === "xai") {
    return {
      status: "estimated",
      minutes: 5,
      ttlDescription: "Estimated ~5 minutes (may be evicted earlier)",
      missingStartDescription:
        "Estimated ~5-minute cache; last provider request time unavailable",
    }
  }
  if (service === "deepseek") {
    return {
      status: "unknown",
      ttlDescription: "Typically retained for hours",
    }
  }
  return {
    status: "unknown",
    ttlDescription: "Cache lifetime unknown",
  }
}
