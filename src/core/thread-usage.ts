import type { AuxiliaryUsageSource } from "./rollout.ts"

export type RawThreadUsageRecords = Readonly<{
  threads: readonly Readonly<{
    threadId: string
    title: string
    workingDirectory: string
    projectId: string
    createdAt: string
    updatedAt: string
  }>[]
  turns: readonly Readonly<{
    threadId: string
    originRolloutId: string
    sourceKind: "turn" | AuxiliaryUsageSource
    accountingId: string
    occurredAt: string
    provider: string
    model: string
    inputTokens: number
    outputTokens: number
    cacheReadInputTokens: number
    cacheWriteInputTokens: number
  }>[]
  messages: readonly Readonly<{
    threadId: string
    originRolloutId: string
    messageId: string
    occurredAt: string
  }>[]
  recentAccountIds: readonly string[]
  unavailableThreads?: number
}>
