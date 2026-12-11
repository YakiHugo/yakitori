import { readFile } from "node:fs/promises"
import { basename, join } from "node:path"
import {
  count,
  directoryEntries,
  jsonObject,
  object,
  text,
  timestamp,
  UsageFileError,
} from "./files.ts"
import { event, observeTime, session, setPromptTitle } from "./record.ts"
import type { ExternalUsageAdapter, UsageFile } from "./types.ts"

export function geminiCliAdapter(homeDir: string): ExternalUsageAdapter {
  const root = join(homeDir, ".gemini", "tmp")
  return {
    id: "gemini-cli",
    label: "Gemini CLI",
    dataPaths: [root],
    async discover(signal) {
      const files: UsageFile[] = []
      for (const project of await directoryEntries(root, signal)) {
        if (!project.isDirectory()) continue
        const dir = join(root, project.name, "chats")
        for (const file of await directoryEntries(dir, signal)) {
          if (file.isFile() && /^session-.*\.json$/.test(file.name))
            files.push({ path: join(dir, file.name) })
        }
      }
      return files
    },
    async parse({ path }, signal) {
      const data = jsonObject(
        await readFile(path, { encoding: "utf8", signal }),
        "in session file",
      )
      if (!Array.isArray(data.messages))
        throw new UsageFileError("Missing session messages")
      const id = text(data.sessionId) ?? basename(path, ".json")
      const start =
        timestamp(data.startTime) ??
        data.messages
          .map((msg) => timestamp(object(msg).timestamp))
          .find((at) => at !== undefined) ??
        timestamp(data.lastUpdated)
      if (start === undefined)
        throw new UsageFileError("Missing session timestamp")
      const record = session("gemini-cli", id, start)
      const updated = timestamp(data.lastUpdated)
      if (updated !== undefined) observeTime(record, updated)
      const cwd = text(data.cwd)
      if (cwd) record.cwd = cwd
      record.title = text(data.summary) ?? id
      for (const [i, value] of data.messages.entries()) {
        const msg = object(value)
        const at = timestamp(msg.timestamp)
        if (at === undefined) continue
        observeTime(record, at)
        const key = text(msg.id) ?? `${at}:${i}`
        if (msg.type === "user") {
          record.events.push({
            ...event(`message:${key}`, at, "", ""),
            messages: 1,
          })
          const content = msg.content
          setPromptTitle(
            record,
            Array.isArray(content) ? object(content[0]).text : content,
          )
        }
        if (msg.type !== "gemini" || !msg.tokens) continue
        const tokens = object(msg.tokens)
        const input = count(tokens.input)
        const cached = count(tokens.cached)
        record.events.push({
          ...event(`turn:${key}`, at, "google", text(msg.model) ?? "unknown"),
          turns: 1,
          inputTokens: input >= cached ? input : input + cached,
          cacheReadInputTokens: cached,
          outputTokens: count(tokens.output) + count(tokens.thoughts),
        })
      }
      return [record]
    },
  }
}
