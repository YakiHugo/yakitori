import { appendFile, unlink } from "node:fs/promises"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import { ExternalUsageCache } from "../../../src/server/usage/external-usage-cache.ts"
import { fixtureHome, jsonl, writeFixture } from "./scanner-fixture.ts"

it("imports the complete prefix of a live log, then accounts for its finished final frame once", async () => {
  const homeDir = await fixtureHome()
  using db = new DatabaseSync(":memory:")
  const cache = new ExternalUsageCache(db, { homeDir })
  const prompt = {
    type: "user",
    sessionId: "live",
    timestamp: 1000,
    uuid: "q",
    message: { content: "Question" },
  }
  const reply = JSON.stringify({
    type: "assistant",
    sessionId: "live",
    timestamp: 2000,
    message: { id: "a", model: "sonnet", usage: { output_tokens: 12 } },
  })
  const path = await writeFixture(
    homeDir,
    ".claude/projects/work/live.jsonl",
    jsonl(prompt) + reply.slice(0, -2),
  )
  expect((await cache.scan()).sessions[0]?.events).toMatchObject([
    { messages: 1 },
  ])
  await appendFile(path, reply.slice(-2))
  expect((await cache.scan()).sessions[0]?.events).toMatchObject([
    { messages: 1 },
    { turns: 1, outputTokens: 12 },
  ])
})

it("merges subagent fragments, counts prompts at their own times and keeps the richest streaming chunk", async () => {
  const homeDir = await fixtureHome()
  using db = new DatabaseSync(":memory:")
  const cache = new ExternalUsageCache(db, { homeDir })
  const common = { cwd: "/work/main", sessionId: "chat" }
  const response = (
    timestamp: number,
    output_tokens: number,
    id: string | null = "resp",
  ) => ({
    ...common,
    type: "assistant",
    timestamp,
    requestId: "req",
    uuid: "row",
    message: {
      id,
      model: "claude-sonnet",
      usage: {
        input_tokens: 4,
        cache_read_input_tokens: 30,
        cache_creation_input_tokens: 6,
        output_tokens,
      },
    },
  })
  const main = await writeFixture(
    homeDir,
    ".claude/projects/work/chat.jsonl",
    jsonl(
      {
        ...common,
        type: "user",
        uuid: "prompt",
        timestamp: 1000,
        message: { content: [{ type: "text", text: "Readable title" }] },
      },
      response(2000, 2),
      response(3000, 8),
      response(4000, 8),
      response(5000, 3),
      {
        ...common,
        type: "user",
        uuid: "tool",
        timestamp: 6000,
        message: { content: [{ type: "tool_result" }] },
      },
      response(7000, 11, null),
      response(7100, 7, null),
    ),
  )
  await writeFixture(
    homeDir,
    ".claude/projects/work/chat/subagents/agent-1.jsonl",
    jsonl(response(3000, 5), response(8000, 10, "subagent-response")),
  )
  let { sessions } = await cache.scan()
  expect(sessions).toHaveLength(1)
  expect(sessions[0]).toMatchObject({
    source: "claude-code",
    sessionId: "chat",
    title: "Readable title",
    cwd: "/work/main",
    startedAt: 1000,
    updatedAt: 8000,
    events: [
      { key: "message:prompt", at: 1000, turns: 0, messages: 1 },
      {
        key: "turn:resp",
        at: 4000,
        turns: 1,
        messages: 0,
        provider: "anthropic",
        model: "claude-sonnet",
        inputTokens: 40,
        cacheReadInputTokens: 30,
        cacheWriteInputTokens: 6,
        outputTokens: 8,
      },
      { key: "turn:req", at: 7000, outputTokens: 11 },
      { key: "turn:subagent-response", at: 8000, outputTokens: 10 },
    ],
  })
  await unlink(main)
  ;({ sessions } = await cache.scan())
  expect(sessions[0]?.events.map((e) => [e.at, e.outputTokens])).toEqual([
    [3000, 5],
    [8000, 10],
  ])
})
