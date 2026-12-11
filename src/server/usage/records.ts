import type { UsageSourceId, UsageTokenTotals } from "../../protocol/usage.ts"

// Adapters retain the timestamp of each message separately from model usage.
// Input includes both cache buckets, and output includes reasoning.
export type UsageRecordEvent = UsageTokenTotals & {
  key: string
  at: number
  provider: string
  model: string
  turns: number
  messages: number
  reportedCostUsd?: number
  unmetered?: boolean
}

export type UsageRecordSession = {
  source: UsageSourceId
  sessionId: string
  title: string
  cwd?: string
  projectId?: string
  startedAt: number
  updatedAt: number
  events: UsageRecordEvent[]
}
