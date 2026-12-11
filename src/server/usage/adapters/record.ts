import type { UsageRecordEvent, UsageRecordSession } from "../records.ts"
import type { ExternalSourceId } from "./types.ts"

export function session(
  source: ExternalSourceId,
  sessionId: string,
  at: number,
): UsageRecordSession {
  return {
    source,
    sessionId,
    title: sessionId,
    startedAt: at,
    updatedAt: at,
    events: [],
  }
}

export function event(
  key: string,
  at: number,
  provider: string,
  model: string,
): UsageRecordEvent {
  return {
    key,
    at,
    provider,
    model,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    turns: 0,
    messages: 0,
  }
}

export function observeTime(record: UsageRecordSession, at: number) {
  record.startedAt = Math.min(record.startedAt, at)
  record.updatedAt = Math.max(record.updatedAt, at)
}

export function setPromptTitle(record: UsageRecordSession, prompt: unknown) {
  if (record.title === record.sessionId && typeof prompt === "string") {
    const title = prompt.trim().split("\n", 1)[0]?.trim()
    // Only a short display title belongs in the usage projection.
    if (title) record.title = title.slice(0, 120)
  }
}
