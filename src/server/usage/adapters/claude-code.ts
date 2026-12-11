import { basename, join } from "node:path"
import type { UsageRecordEvent, UsageRecordSession } from "../records.ts"
import {
  count,
  discoverJsonl,
  object,
  readJsonl,
  text,
  timestamp,
} from "./files.ts"
import { event, observeTime, session, setPromptTitle } from "./record.ts"
import type { ExternalUsageAdapter } from "./types.ts"

export function claudeCodeAdapter(homeDir: string): ExternalUsageAdapter {
  const root = join(homeDir, ".claude", "projects")
  return {
    id: "claude-code",
    label: "Claude Code",
    dataPaths: [root],
    discover: (signal) => discoverJsonl(root, signal),
    async parse({ path }, signal) {
      const records = new Map<
        string,
        { record: UsageRecordSession; events: Map<string, UsageRecordEvent> }
      >()
      await readJsonl(path, signal, (row, line) => {
        const id = text(row.sessionId)
        const at = timestamp(row.timestamp)
        if (
          !id ||
          at === undefined ||
          (row.type !== "user" && row.type !== "assistant")
        )
          return
        let part = records.get(id)
        if (!part) {
          part = { record: session("claude-code", id, at), events: new Map() }
          records.set(id, part)
        }
        const { record, events } = part
        observeTime(record, at)
        const cwd = text(row.cwd)
        if (cwd) record.cwd = cwd
        const msg = object(row.message)
        const rowId = text(row.uuid) ?? `${basename(path)}:${line}`
        if (row.type === "user") {
          const content = msg.content
          if (
            Array.isArray(content) &&
            content.every((item) => object(item).type === "tool_result")
          )
            return
          const key = `message:${rowId}`
          events.set(key, { ...event(key, at, "", ""), messages: 1 })
          setPromptTitle(
            record,
            Array.isArray(content)
              ? object(content.find((item) => object(item).type === "text"))
                  .text
              : content,
          )
          return
        }
        if (!msg.usage || typeof msg.usage !== "object") return
        const key = `turn:${text(msg.id) ?? text(row.requestId) ?? rowId}`
        const usage = object(msg.usage)
        const output = count(usage.output_tokens)
        const previous = events.get(key)
        if (
          previous &&
          (previous.outputTokens > output ||
            (previous.outputTokens === output && previous.at >= at))
        )
          return
        const read = count(usage.cache_read_input_tokens)
        const write = count(usage.cache_creation_input_tokens)
        events.set(key, {
          ...event(key, at, "anthropic", text(msg.model) ?? "unknown"),
          inputTokens: count(usage.input_tokens) + read + write,
          cacheReadInputTokens: read,
          cacheWriteInputTokens: write,
          outputTokens: output,
          turns: 1,
        })
      })
      return Array.from(records.values(), ({ record, events }) => ({
        ...record,
        events: [...events.values()],
      }))
    },
  }
}
