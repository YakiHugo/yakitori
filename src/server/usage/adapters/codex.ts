import { join } from "node:path"
import type { UsageRecordSession } from "../records.ts"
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

const counters = [
  "input_tokens",
  "output_tokens",
  "cached_input_tokens",
  "cache_write_input_tokens",
  "reasoning_output_tokens",
] as const
function tokenCounts(value: unknown) {
  const obj = object(value)
  return counters.some((key) => typeof obj[key] === "number")
    ? counters.map((key) => count(obj[key]))
    : undefined
}

const agentsInstructions =
  /^# AGENTS\.md instructions(?: for [^\r\n]+)?\r?\n\s*<INSTRUCTIONS>.*?<\/INSTRUCTIONS>(?=[ \t]*(?:\r?\n|$))/is
const contextWrapper =
  /^<(user_instructions|environment_context|permissions(?:[ _]instructions)?|skill|user_shell_command|turn_aborted|subagent_notification)>.*?<\/\1>(?=[ \t]*(?:\r?\n|$))/is

function withoutContextPrefix(value: string) {
  while (true) {
    const start = value.trimStart()
    const block = agentsInstructions.exec(start) ?? contextWrapper.exec(start)
    if (!block) return value
    value = start.slice(block[0].length).trimStart()
  }
}

// Codex attaches source information by position in newer response items.
// Older items only distinguish harness input from user input by its wrappers.
function authoredPart(metadata: unknown, kind: unknown): boolean | undefined {
  const info = object(metadata)
  const source = object(info.provenance).type
  if (
    typeof source === "string" &&
    source !== "unknown" &&
    source !== "user_configured"
  )
    return source === "user"
  if (
    info.harness_injected === true ||
    typeof info.source_tool_namespace === "string"
  )
    return false
  if (typeof kind === "string" && kind && kind !== "unknown")
    return kind.startsWith("user.")
  return undefined
}

function responsePrompt(payload: Record<string, unknown>): string | undefined {
  const { content } = payload
  if (
    payload.type !== "message" ||
    payload.role !== "user" ||
    !Array.isArray(content)
  )
    return undefined
  const { content_item_kinds: kinds, content_item_metadata: metadata } = object(
    payload.internal_chat_message_metadata_passthrough,
  )
  const parts: string[] = []
  let hasMedia = false
  for (const [index, item] of content.entries()) {
    const authored = authoredPart(
      Array.isArray(metadata) ? metadata[index] : undefined,
      Array.isArray(kinds) ? kinds[index] : undefined,
    )
    if (authored === false) continue
    const part = object(item)
    if (part.type === "input_image" || part.type === "input_audio") {
      hasMedia = true
    } else if (part.type === "input_text" && typeof part.text === "string") {
      // Codex brackets media with separate text parts, sometimes including a local path.
      const label = /^<(\/?)(image|audio)(?: name=[^\r\n]*)?>$/.exec(part.text)
      if (
        label &&
        object(content[index + (label[1] ? -1 : 1)]).type ===
          `input_${label[2]}`
      )
        continue
      parts.push(authored ? part.text : withoutContextPrefix(part.text))
    }
  }
  const prompt = parts.join("")
  return prompt.trim() || hasMedia ? prompt : undefined
}

export function codexAdapter(homeDir: string): ExternalUsageAdapter {
  const dataPaths = ["sessions", "archived_sessions"].map((dir) =>
    join(homeDir, ".codex", dir),
  )
  return {
    id: "codex",
    label: "Codex",
    parserVersion: 2,
    dataPaths,
    async discover(signal) {
      return (
        await Promise.all(dataPaths.map((path) => discoverJsonl(path, signal)))
      ).flat()
    },
    async parse({ path }, signal) {
      let record: UsageRecordSession | undefined
      let hasUserEvents = false
      let model = "unknown"
      let provider = "openai"
      let previous = counters.map(() => 0)
      await readJsonl(path, signal, (row, line) => {
        const payload = object(row.payload)
        const at = timestamp(row.timestamp) ?? timestamp(payload.timestamp)
        if (at === undefined) return
        if (row.type === "session_meta") {
          const id = text(payload.id) ?? text(payload.session_id)
          if (!id) return
          record ??= session("codex", id, at)
          provider = text(payload.model_provider) ?? provider
        }
        if (!record) return
        observeTime(record, at)
        if (row.type === "turn_context" || row.type === "session_meta") {
          model = text(payload.model) ?? model
          const cwd = text(payload.cwd)
          if (cwd) record.cwd = cwd
          return
        }
        const key = `${at}:${typeof row.ordinal === "number" ? row.ordinal : line}`
        const isUserEvent =
          row.type === "event_msg" && payload.type === "user_message"
        const fallback =
          !hasUserEvents && row.type === "response_item"
            ? responsePrompt(payload)
            : undefined
        if (isUserEvent || fallback !== undefined) {
          if (isUserEvent && !hasUserEvents) {
            // A single canonical event selects the source for the whole file,
            // including model-input copies seen earlier in the stream.
            hasUserEvents = true
            record.events = record.events.filter((item) => !item.messages)
            record.title = record.sessionId
          }
          record.events.push({
            ...event(`message:${key}`, at, "", ""),
            messages: 1,
          })
          setPromptTitle(record, isUserEvent ? payload.message : fallback)
          return
        }
        if (row.type !== "event_msg" || payload.type !== "token_count") return
        const info = object(payload.info)
        const total = tokenCounts(info.total_token_usage)
        const last = tokenCounts(info.last_token_usage)
        // Heartbeats repeat both the total and last counters. Only a reset or
        // missing total permits falling back to the per-response counters.
        const delta = total?.every((value, i) => value >= (previous[i] ?? 0))
          ? total.map((value, i) => value - (previous[i] ?? 0))
          : last
        if (total) previous = total
        else if (last)
          previous = previous.map((value, i) => value + (last[i] ?? 0))
        if (!delta) return
        const [input = 0, rawOutput = 0, read = 0, write = 0, reasoning = 0] =
          delta
        const output =
          rawOutput +
          (info.last_usage_includes_reasoning === false ? reasoning : 0)
        if (input === 0 && output === 0 && read === 0 && write === 0) return
        record.events.push({
          ...event(`turn:${key}`, at, provider, model),
          turns: 1,
          inputTokens: input,
          outputTokens: output,
          cacheReadInputTokens: read,
          cacheWriteInputTokens: write,
        })
      })
      return record ? [record] : []
    },
  }
}
