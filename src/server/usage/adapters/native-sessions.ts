import type { ThreadStore } from "../../../core/thread-store.ts"
import type { UsageRecordSession } from "../records.ts"

export async function readNativeUsageSessions(
  store: Pick<ThreadStore, "readRawUsageRecords">,
): Promise<{
  sessions: UsageRecordSession[]
  recentAccountIds: readonly string[]
  unavailableThreads?: number
}> {
  const rows = await store.readRawUsageRecords()
  const sessions = new Map<string, UsageRecordSession>()
  for (const thread of rows.threads) {
    sessions.set(thread.threadId, {
      source: "yakitori",
      sessionId: thread.threadId,
      title: thread.title,
      ...(thread.workingDirectory ? { cwd: thread.workingDirectory } : {}),
      ...(thread.projectId ? { projectId: thread.projectId } : {}),
      startedAt: Date.parse(thread.createdAt),
      updatedAt: Date.parse(thread.updatedAt),
      events: [],
    })
  }
  function eventsFor(threadId: string) {
    const session = sessions.get(threadId)
    if (!session) throw new Error(`Missing native usage thread ${threadId}`)
    return session.events
  }
  for (const row of rows.turns) {
    eventsFor(row.threadId).push({
      key: JSON.stringify([
        row.originRolloutId,
        row.sourceKind,
        row.accountingId,
      ]),
      at: Date.parse(row.occurredAt),
      provider: row.provider,
      model: row.model,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      cacheReadInputTokens: row.cacheReadInputTokens,
      cacheWriteInputTokens: row.cacheWriteInputTokens,
      turns: row.sourceKind === "turn" ? 1 : 0,
      messages: 0,
    })
  }
  for (const row of rows.messages) {
    eventsFor(row.threadId).push({
      key: JSON.stringify([row.originRolloutId, "message", row.messageId]),
      at: Date.parse(row.occurredAt),
      provider: "",
      model: "",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheWriteInputTokens: 0,
      turns: 0,
      messages: 1,
    })
  }
  for (const { events } of sessions.values()) events.sort((a, b) => a.at - b.at)
  return {
    sessions: [...sessions.values()],
    recentAccountIds: rows.recentAccountIds,
    ...(rows.unavailableThreads
      ? { unavailableThreads: rows.unavailableThreads }
      : {}),
  }
}
