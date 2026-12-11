import type { DatabaseSync } from "node:sqlite"
import type { EngineTurnUsageEvent } from "../../../protocol/engine.ts"
import type { UsageRecordSession } from "../records.ts"

type AcpUsageSession = UsageRecordSession & {
  source: `acp:${string}`
  engineSessionId: string
}

export function readAcpUsageSessions(db: DatabaseSync): AcpUsageSession[] {
  if (
    !db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name='external_sessions'")
      .get()
  )
    return []
  const sessions = new Map<string, AcpUsageSession>()
  const metadata =
    db.prepare(`SELECT id,engine_id,engine_session_id,cwd,project_id,title,
    json_extract(data,'$.createdAt') AS created_at, updated_at FROM external_sessions ORDER BY id`)
  for (const row of metadata.iterate()) {
    const id = String(row.id)
    sessions.set(id, {
      source: `acp:${row.engine_id}`,
      sessionId: id,
      engineSessionId: String(row.engine_session_id),
      title: String(row.title ?? ""),
      ...(row.cwd ? { cwd: String(row.cwd) } : {}),
      ...(row.project_id ? { projectId: String(row.project_id) } : {}),
      startedAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      events: [],
    })
  }
  // Select only the accounting fields. Streamed text, context-window updates
  // and replayed history chunks may contain large payloads or duplicate inputs.
  const accounting = db.prepare(`SELECT session_id, data->>'$.createdAt' AS at,
    data->>'$.event.type' AS kind, data->>'$.event.turnId' AS turn_id,
    data->>'$.event.requestId' AS request_id, data->>'$.event.model' AS model,
    data->>'$.event.usage' AS usage FROM external_events
    WHERE json_valid(data) AND data->>'$.event.type' IN ('input.submitted','turn.usage','turn.status')
      AND (data->>'$.event.type' != 'turn.status' OR
        data->>'$.event.status' IN ('completed','cancelled','failed','disconnected'))
    ORDER BY session_id,seq`)
  let current: AcpUsageSession | undefined
  const countedTurns = new Set<string>()
  const keys = new Set<string>()
  for (const row of accounting.iterate()) {
    const session = sessions.get(String(row.session_id))
    if (!session) continue
    if (session !== current) {
      current = session
      countedTurns.clear()
      keys.clear()
    }
    const turnId = String(row.turn_id)
    const message = row.kind === "input.submitted"
    // All steered prompts have their own usage, but share one host turn.
    if (row.kind === "turn.status" && countedTurns.has(turnId)) continue
    const key = `${row.kind}:${row.request_id ?? turnId}`
    if (keys.has(key)) continue
    keys.add(key)
    const usage =
      row.usage === null
        ? undefined
        : (JSON.parse(String(row.usage)) as EngineTurnUsageEvent["usage"])
    session.events.push({
      key,
      at: Number(row.at),
      provider: message ? "" : session.source.slice(4),
      model: String(row.model ?? ""),
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 0,
      cacheReadInputTokens: usage?.cacheReadInputTokens ?? 0,
      cacheWriteInputTokens: usage?.cacheWriteInputTokens ?? 0,
      ...(usage?.reportedCostUsd === undefined
        ? {}
        : { reportedCostUsd: usage.reportedCostUsd }),
      messages: message ? 1 : 0,
      turns: message || countedTurns.has(turnId) ? 0 : 1,
      ...(row.kind === "turn.status" ? { unmetered: true } : {}),
    })
    if (!message) countedTurns.add(turnId)
  }
  return [...sessions.values()]
}
