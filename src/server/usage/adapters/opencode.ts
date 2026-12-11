import { join } from "node:path"
import type { UsageRecordSession } from "../records.ts"
import { count, regularFile, text, timestamp } from "./files.ts"
import { event, observeTime, session } from "./record.ts"
import { readUsageDatabase } from "./sqlite.ts"
import type { ExternalUsageAdapter } from "./types.ts"

export function openCodeAdapter(homeDir: string): ExternalUsageAdapter {
  const path = join(homeDir, ".local", "share", "opencode", "opencode.db")
  return {
    id: "opencode",
    label: "OpenCode",
    dataPaths: [path],
    async discover(signal) {
      return (await regularFile(path, signal)) ? [{ path, sqlite: true }] : []
    },
    async parse(file, signal, scratchDir) {
      return readUsageDatabase(file.path, scratchDir, signal, (db) => {
        const sessions = new Map<string, UsageRecordSession>()
        // Extract only accounting metadata. Large message/tool contents do
        // not cross the SQLite boundary or end up in the usage cache.
        const rows = db.prepare(`
          SELECT s.id, s.title, s.directory, p.worktree,
            s.time_created AS started, s.time_updated AS updated,
            m.id AS message_id, m.time_created AS at,
            m.data ->> 'role' AS role, m.data ->> 'modelID' AS model,
            m.data ->> 'providerID' AS provider, m.data ->> 'cost' AS cost,
            m.data ->> '$.path.cwd' AS cwd, m.data ->> '$.tokens.input' AS input,
            m.data ->> '$.tokens.output' AS output, m.data ->> '$.tokens.reasoning' AS reasoning,
            m.data ->> '$.tokens.cache.read' AS cache_read, m.data ->> '$.tokens.cache.write' AS cache_write
          FROM session s LEFT JOIN project p ON p.id = s.project_id
          LEFT JOIN message m ON m.session_id = s.id
          ORDER BY s.id, m.time_created, m.id
        `)
        for (const row of rows.iterate()) {
          const id = text(row.id)
          const started = timestamp(row.started) ?? timestamp(row.at)
          if (!id || started === undefined) continue
          let record = sessions.get(id)
          if (!record) {
            record = session("opencode", id, started)
            record.title = text(row.title) ?? id
            const cwd = text(row.directory) ?? text(row.worktree)
            if (cwd) record.cwd = cwd
            observeTime(record, timestamp(row.updated) ?? started)
            sessions.set(id, record)
          }
          const at = timestamp(row.at)
          const key = text(row.message_id)
          if (at === undefined || !key) continue
          observeTime(record, at)
          if (row.role === "user") {
            record.events.push({
              ...event(`message:${key}`, at, "", ""),
              messages: 1,
            })
          }
          if (row.role !== "assistant") continue
          const cwd = text(row.cwd)
          if (cwd) record.cwd = cwd
          const read = count(row.cache_read)
          const write = count(row.cache_write)
          record.events.push({
            ...event(
              `turn:${key}`,
              at,
              text(row.provider) ?? "unknown",
              text(row.model) ?? "unknown",
            ),
            turns: 1,
            inputTokens: count(row.input) + read + write,
            outputTokens: count(row.output) + count(row.reasoning),
            cacheReadInputTokens: read,
            cacheWriteInputTokens: write,
            ...(typeof row.cost === "number" &&
            Number.isFinite(row.cost) &&
            row.cost > 0
              ? { reportedCostUsd: row.cost }
              : {}),
          })
        }
        return [...sessions.values()]
      })
    },
  }
}
