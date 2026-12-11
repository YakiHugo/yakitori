import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { UsageRecordSession } from "../records.ts"
import {
  count,
  directoryEntries,
  readJsonl,
  regularFile,
  text,
  timestamp,
} from "./files.ts"
import { event, observeTime, session, setPromptTitle } from "./record.ts"
import { readUsageDatabase } from "./sqlite.ts"
import type { ExternalUsageAdapter, UsageFile } from "./types.ts"

function workspacePath(value: unknown) {
  let uris: unknown = value
  if (typeof value === "string" && /^[["]/.test(value.trimStart())) {
    try {
      uris = JSON.parse(value)
    } catch (error) {
      if (error instanceof SyntaxError) return undefined
      throw error
    }
  }
  for (const uri of Array.isArray(uris) ? uris : [uris]) {
    if (typeof uri !== "string" || !uri.startsWith("file://")) continue
    try {
      return fileURLToPath(uri)
    } catch (error) {
      if (!(error instanceof TypeError) && !(error instanceof URIError))
        throw error
    }
  }
  return undefined
}

export function antigravityAdapter(homeDir: string): ExternalUsageAdapter {
  const dataPaths = ["antigravity-cli", "antigravity"].map((name) =>
    join(homeDir, ".gemini", name),
  )
  return {
    id: "antigravity",
    label: "Antigravity",
    dataPaths,
    async discover(signal) {
      const files: UsageFile[] = []
      for (const root of dataPaths) {
        const db = join(root, "conversation_summaries.db")
        if (await regularFile(db, signal))
          files.push({ path: db, sqlite: true, metadataOnly: true })
        const brain = join(root, "brain")
        for (const entry of await directoryEntries(brain, signal)) {
          if (!entry.isDirectory()) continue
          const path = join(
            brain,
            entry.name,
            ".system_generated",
            "logs",
            "transcript.jsonl",
          )
          if (await regularFile(path, signal)) files.push({ path })
        }
      }
      return files
    },
    async parse(file, signal, scratchDir) {
      if (file.metadataOnly) {
        return readUsageDatabase(file.path, scratchDir, signal, (db) =>
          db
            .prepare(
              "SELECT conversation_id, title, workspace_uris, last_modified_time FROM conversation_summaries",
            )
            .all()
            .flatMap((row) => {
              const id = text(row.conversation_id)
              if (!id) return []
              const record = session(
                "antigravity",
                id,
                timestamp(row.last_modified_time) ?? 0,
              )
              record.title = text(row.title) ?? id
              const cwd = workspacePath(row.workspace_uris)
              return [{ ...record, ...(cwd ? { cwd } : {}) }]
            }),
        )
      }
      const id = basename(dirname(dirname(dirname(file.path))))
      let record: UsageRecordSession | undefined
      await readJsonl(file.path, signal, (row, line) => {
        const at = timestamp(row.created_at)
        if (at === undefined) return
        record ??= session("antigravity", id, at)
        observeTime(record, at)
        const key = Number.isSafeInteger(row.step_index)
          ? row.step_index
          : `${at}:${line}`
        if (row.type === "USER_INPUT") {
          record.events.push({
            ...event(`message:${key}`, at, "", ""),
            messages: 1,
          })
          setPromptTitle(record, row.content)
        }
        if (row.type === "PLANNER_RESPONSE") {
          const read = count(row.cache_read_tokens)
          record.events.push({
            ...event(`turn:${key}`, at, "google", text(row.model) ?? "unknown"),
            turns: 1,
            inputTokens: count(row.input_tokens) + read,
            outputTokens: count(row.output_tokens),
            cacheReadInputTokens: read,
          })
        }
      })
      return record ? [record] : []
    },
  }
}
