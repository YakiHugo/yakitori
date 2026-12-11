import type { UsageRecordEvent, UsageRecordSession } from "./records.ts"
import { localCalendar } from "./timezone.ts"

type Hour = { -readonly [K in keyof UsageRecordEvent]: UsageRecordEvent[K] }

// External scans are immutable between refreshes. Range/day navigation only
// needs local hours, but pricing and distinct session counts must stay live.
export class ExternalSessionHours {
  private readonly snapshots = new WeakMap<
    UsageRecordSession[],
    { zone: string; asOf: number; sessions: UsageRecordSession[] }
  >()

  read(raw: UsageRecordSession[], zone: string, now: number) {
    const prior = this.snapshots.get(raw)
    if (prior?.zone === zone && prior.asOf <= now) return prior.sessions
    const calendar = localCalendar(zone)
    const sessions = raw.map((session) => {
      if (session.events.length < 2) return session
      const hours = new Map<string, Hour>()
      const events: UsageRecordEvent[] = []
      for (const event of session.events) {
        const { at, reportedCostUsd } = event
        const read = event.cacheReadInputTokens
        const write = event.cacheWriteInputTokens
        // Preserve future events so they become visible as the clock advances.
        // The pricing clamp for incomplete input counters is per event.
        if (at > now || event.unmetered || event.inputTokens < read + write) {
          events.push(event)
          continue
        }
        const { date, hour } = calendar(at)
        // Keep exact bills, ordinary usage and missing cache-rate cases distinct
        // so a newly refreshed price sheet can be applied to every subtotal.
        const key = JSON.stringify([
          date,
          hour,
          event.provider,
          event.model,
          event.messages > 0,
          event.inputTokens + event.outputTokens > 0,
          reportedCostUsd !== undefined,
          read > 0,
          write > 0,
        ])
        const group = hours.get(key)
        if (!group) {
          const first = { ...event }
          hours.set(key, first)
          events.push(first)
          continue
        }
        group.at = Math.max(group.at, at)
        group.inputTokens += event.inputTokens
        group.outputTokens += event.outputTokens
        group.cacheReadInputTokens += read
        group.cacheWriteInputTokens += write
        group.messages += event.messages
        group.turns += event.turns
        if (reportedCostUsd !== undefined)
          group.reportedCostUsd = (group.reportedCostUsd ?? 0) + reportedCostUsd
      }
      return { ...session, events }
    })
    this.snapshots.set(raw, { zone, asOf: now, sessions })
    return sessions
  }
}
