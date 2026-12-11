import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import { codexAdapter } from "../../../src/server/usage/adapters/codex.ts"
import { ExternalUsageCache } from "../../../src/server/usage/external-usage-cache.ts"
import { fixtureHome, jsonl, writeFixture } from "./scanner-fixture.ts"

const inputText = (text: string) => ({ type: "input_text", text })

function responseMessage(
  timestamp: number,
  role: string,
  content: unknown[],
  metadata?: Record<string, unknown>,
) {
  return {
    timestamp,
    type: "response_item",
    payload: {
      type: "message",
      role,
      content,
      internal_chat_message_metadata_passthrough: metadata,
    },
  }
}

async function parseRollout(...rows: unknown[]) {
  const homeDir = await fixtureHome()
  const path = await writeFixture(
    homeDir,
    ".codex/sessions/example.jsonl",
    jsonl(
      { type: "session_meta", timestamp: 100, payload: { id: "example" } },
      ...rows,
    ),
  )
  return codexAdapter(homeDir).parse(
    { path },
    new AbortController().signal,
    homeDir,
  )
}

it("uses the canonical user events for the entire file when both message formats occur", async () => {
  const sessions = await parseRollout(
    responseMessage(110, "user", [inputText("Earlier model input")]),
    {
      type: "event_msg",
      timestamp: 120,
      payload: {
        type: "token_count",
        info: { total_token_usage: { input_tokens: 16, output_tokens: 9 } },
      },
    },
    responseMessage(130, "user", [inputText("First question")]),
    {
      type: "event_msg",
      timestamp: 140,
      payload: { type: "user_message", message: "First question\nMore detail" },
    },
    {
      type: "event_msg",
      timestamp: 150,
      payload: { type: "user_message", message: "First question\nMore detail" },
    },
    responseMessage(160, "user", [inputText("First question\nMore detail")]),
  )
  expect(sessions).toMatchObject([
    {
      title: "First question",
      startedAt: 100,
      updatedAt: 160,
      events: [
        { at: 120, turns: 1, messages: 0, inputTokens: 16, outputTokens: 9 },
        { at: 140, turns: 0, messages: 1 },
        { at: 150, turns: 0, messages: 1 },
      ],
    },
  ])
})

it("leaves a response-only file with no authored prompts untitled and uncounted", async () => {
  const sessions = await parseRollout(
    responseMessage(110, "user", [
      inputText(
        "# AGENTS.md instructions for /project\n\n<INSTRUCTIONS>\nContext\n</INSTRUCTIONS>",
      ),
      inputText(
        "<ENVIRONMENT_CONTEXT>\n<cwd>/project</cwd>\n</ENVIRONMENT_CONTEXT>",
      ),
    ]),
    responseMessage(120, "user", [
      inputText("<user_instructions>Context</user_instructions>"),
      inputText("<permissions>Runtime permissions</permissions>"),
    ]),
    responseMessage(130, "system", [inputText("System input")]),
    responseMessage(140, "developer", [inputText("Developer input")]),
    responseMessage(150, "assistant", [
      { type: "output_text", text: "Assistant output" },
    ]),
    responseMessage(160, "user", [
      { type: "output_text", text: "Output" },
      inputText(" \n"),
    ]),
    {
      timestamp: 170,
      type: "response_item",
      payload: { type: "function_call_output", output: "Tool result" },
    },
  )
  expect(sessions).toMatchObject([
    { title: "example", updatedAt: 170, events: [] },
  ])
})

it("counts response-only text and media at their own times and titles mixed content from authored text", async () => {
  const sessions = await parseRollout(
    responseMessage(110, "user", [
      inputText('<image name=[Image #1] path="/project/diagram.png">'),
      { type: "input_image", file_id: "diagram" },
      inputText("</image>"),
    ]),
    responseMessage(120, "user", [
      inputText(
        "# AGENTS.md instructions\n\n<INSTRUCTIONS>\nContext\n</INSTRUCTIONS>",
      ),
      inputText(
        "<permissions_instructions>Context</permissions_instructions>\n<environment_context>Context</environment_context>\n\nPlease explain ",
      ),
      inputText("<permissions>Runtime permissions</permissions>\n"),
      inputText("the diagram\nMore detail"),
      inputText("<skill>Context</skill>"),
    ]),
    responseMessage(130, "user", [inputText("Please explain the diagram")]),
  )
  expect(sessions).toMatchObject([
    {
      title: "Please explain the diagram",
      events: [
        { at: 110, messages: 1, turns: 0, inputTokens: 0, outputTokens: 0 },
        { at: 120, messages: 1, turns: 0 },
        { at: 130, messages: 1, turns: 0 },
      ],
    },
  ])
})

it("uses Codex part attribution to keep authored markup and exclude unmarked harness text", async () => {
  const sessions = await parseRollout(
    responseMessage(110, "user", [inputText("Injected setup")], {
      content_item_kinds: ["agents_md.instructions"],
    }),
    responseMessage(
      120,
      "user",
      [
        inputText("Setup from the harness"),
        inputText("<environment_context>Example</environment_context>"),
      ],
      {
        content_item_metadata: [
          { provenance: { type: "harness" } },
          { provenance: { type: "user" } },
        ],
      },
    ),
  )
  expect(sessions).toMatchObject([
    {
      title: "<environment_context>Example</environment_context>",
      events: [{ at: 120, messages: 1, turns: 0 }],
    },
  ])
})

it("uses monotonic deltas, ignores rate-limit heartbeats and uses the last sample on a cumulative reset", async () => {
  using db = new DatabaseSync(":memory:")
  const homeDir = await fixtureHome()
  const totals = (
    input_tokens: number,
    cached_input_tokens: number,
    output_tokens: number,
    reasoning_output_tokens: number,
  ) => ({
    input_tokens,
    cached_input_tokens,
    output_tokens,
    reasoning_output_tokens,
  })
  const tick = (
    timestamp: number,
    total: unknown,
    last: unknown,
    includesReasoning = true,
  ) => ({
    type: "event_msg",
    timestamp,
    payload: {
      type: "token_count",
      info: {
        total_token_usage: total,
        last_token_usage: last,
        last_usage_includes_reasoning: includesReasoning,
      },
    },
  })
  const first = totals(100, 30, 15, 3)
  const second = totals(140, 50, 25, 8)
  const reset = totals(12, 3, 4, 1)
  const rows = jsonl(
    {
      type: "session_meta",
      timestamp: 100,
      payload: {
        session_id: "codex-id",
        cwd: "/work/old",
        model_provider: "custom-provider",
      },
    },
    {
      type: "turn_context",
      timestamp: 110,
      payload: { model: "gpt", cwd: "/work/repo" },
    },
    {
      type: "event_msg",
      timestamp: 120,
      payload: { type: "user_message", message: "First question" },
    },
    tick(150, first, first),
    tick(160, first, first),
    tick(180, second, first, false),
    tick(200, reset, totals(9, 2, 3, 1)),
    tick(210, reset, first),
    tick(230, totals(16, 4, 6, 2), first),
  )
  await writeFixture(homeDir, ".codex/archived_sessions/old.jsonl", rows)
  await writeFixture(homeDir, ".codex/sessions/2026/12/11/active.jsonl", rows)
  const { sessions } = await new ExternalUsageCache(db, { homeDir }).scan()
  expect(sessions).toHaveLength(1)
  expect(sessions[0]).toMatchObject({
    sessionId: "codex-id",
    title: "First question",
    cwd: "/work/repo",
    events: [
      { at: 120, messages: 1, turns: 0 },
      {
        at: 150,
        provider: "custom-provider",
        model: "gpt",
        turns: 1,
        inputTokens: 100,
        cacheReadInputTokens: 30,
        outputTokens: 15,
      },
      { at: 180, inputTokens: 40, cacheReadInputTokens: 20, outputTokens: 15 },
      { at: 200, inputTokens: 9, cacheReadInputTokens: 2, outputTokens: 3 },
      { at: 230, inputTokens: 4, cacheReadInputTokens: 1, outputTokens: 2 },
    ],
  })
})
